// Dec-17 paper bot: ride launches whose first slots already drew a
// crowd, exit on fixed rules, and keep enough round trips banked
// for the guardrail.
//
// Each batch runs the same pipeline: fold events into per-mint
// books, settle fills, exit held mints, top up held mints that hold
// their price, open gated launches deepest-first, then spend spare
// slots on small probes. Only the hello caps and batches already
// seen feed a decision — no lookahead, no clock, no randomness —
// and mint text breaks every tie so the two graded executions emit
// identical orders.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';
import { DEMAND, EXITS, PROBES, SIZING, WINDOW } from './params.ts';

interface Book {
  mint: string;
  creator: string;
  born: number;
  seed: bigint; // creator buys in the create slot
  creatorGone: boolean; // creator sold at least once
  buyers: Set<string>; // distinct buyers besides the creator
  inflow: bigint; // buy lamports, everyone
  outflow: bigint; // sell lamports, everyone except the creator
  spots: number[]; // recent spot prices, oldest first
  clips: number; // filled buys
  opened: number; // first filled buy slot, -1 while flat
  lastFill: number;
  lastPrice: number; // SOL per raw token unit on the last buy fill
  lastAsk: number; // last slot a buy order went out
  probe: boolean;
  counted: boolean; // round trip already banked
}

function newBook(mint: string, creator: string, born: number): Book {
  return {
    mint,
    creator,
    born,
    seed: 0n,
    creatorGone: false,
    buyers: new Set<string>(),
    inflow: 0n,
    outflow: 0n,
    spots: [],
    clips: 0,
    opened: -1,
    lastFill: -1,
    lastPrice: 0,
    lastAsk: -1000,
    probe: false,
    counted: false,
  };
}

// Spot from virtual reserves, SOL per raw token unit.
function spot(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const tokens = Number(curve.virtual_token_reserves);
  if (!(tokens > 0)) return 0;
  return Number(curve.virtual_quote_reserves) / tokens;
}

// Position value at spot, lamports; exit marks carry slack for the
// curve impact this ignores.
function marked(state: BotState, mint: string): number {
  const held = state.positions.get(mint);
  if (!held) return 0;
  return Number(held.token_amount) * spot(state, mint);
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// Drift over the kept spot history, basis points; 0 when too thin.
function drift(book: Book): number {
  const n = book.spots.length;
  if (n < 2) return 0;
  const first = book.spots[0];
  const last = book.spots[n - 1];
  if (!(first > 0)) return 0;
  return ((last - first) / first) * 10_000;
}

// True when external sells stay within capBps of buy flow.
function sellsLight(book: Book, capBps: number): boolean {
  if (book.inflow <= 0n) return false;
  return book.outflow * 10_000n <= book.inflow * BigInt(capBps);
}

export function makeSprintBot() {
  const books = new Map<string, Book>();
  let tripsDone = 0;

  function bookFor(mint: string, creator: string, born: number): Book {
    let book = books.get(mint);
    if (!book) {
      book = newBook(mint, creator, born);
      books.set(mint, book);
    }
    return book;
  }

  // Fold events into books. State reserves are already current when
  // onBatch runs; this adds flow accounting plus one spot per mint.
  function absorb(state: BotState, batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        bookFor(ev.mint, ev.creator || ev.user, ev.slot);
      } else if (ev.event === 'TradeEvent') {
        const book = bookFor(ev.mint, ev.creator, ev.slot);
        const amount = BigInt(ev.quote_amount || ev.sol_amount);
        if (ev.is_buy) {
          book.inflow += amount;
          if (ev.user === book.creator) {
            if (ev.slot === book.born) book.seed += amount;
          } else {
            book.buyers.add(ev.user);
          }
        } else if (ev.user === book.creator) {
          book.creatorGone = true;
        } else {
          book.outflow += amount;
        }
      }
    }
    for (const book of books.values()) {
      if (!state.curves.has(book.mint)) continue;
      const price = spot(state, book.mint);
      if (!(price > 0)) continue;
      book.spots.push(price);
      if (book.spots.length > WINDOW.trailKeep) book.spots.shift();
    }
  }

  // Settle fills: clip prices for adds, banked trips for probes.
  function settle(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      const book = books.get(fill.mint);
      if (!book || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const tokens = Number(fill.token_amount);
        book.clips += 1;
        if (book.opened < 0) book.opened = fill.slot;
        book.lastFill = fill.slot;
        if (tokens > 0) book.lastPrice = Number(fill.quote_lamports) / tokens;
      } else if (!state.positions.has(fill.mint) && book.clips > 0 && !book.counted) {
        book.counted = true;
        tripsDone += 1;
      }
    }
  }

  // Demand gate: young, crowded, sane seed, deep, light selling,
  // creator still holding.
  function gateOpen(state: BotState, book: Book, slot: number): boolean {
    const age = slot - book.born;
    if (age < WINDOW.firstSlot || age > WINDOW.lastSlot) return false;
    if (book.creatorGone) return false;
    if (book.buyers.size < DEMAND.buyersMin) return false;
    if (book.seed < DEMAND.seedLowLamports || book.seed > DEMAND.seedHighLamports) return false;
    const curve = state.curves.get(book.mint);
    if (!curve || curve.complete) return false;
    if (curve.real_quote_reserves < DEMAND.depthLamports) return false;
    return sellsLight(book, DEMAND.sellShareBps);
  }

  function strong(book: Book): boolean {
    return book.buyers.size >= DEMAND.buyersStrong && sellsLight(book, DEMAND.sellShareStrongBps);
  }

  function flying(state: BotState): { buys: Set<string>; sells: Set<string> } {
    const buys = new Set<string>();
    const sells = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') buys.add(pending.order.mint);
      else sells.add(pending.order.mint);
    }
    return { buys, sells };
  }

  function exitDue(state: BotState, book: Book, slot: number): boolean {
    if (book.creatorGone) return true;
    const held = state.positions.get(book.mint);
    if (!held || book.opened < 0) return false;
    const cap = book.probe ? EXITS.probeHoldSlots : EXITS.holdSlots;
    if (slot - book.opened >= cap) return true;
    const cost = Number(held.cost_lamports);
    if (!(cost > 0)) return false;
    const gain = ((marked(state, book.mint) - cost) / cost) * 10_000;
    return gain >= EXITS.profitBps || gain <= -EXITS.lossBps;
  }

  function sellOut(state: BotState, mint: string): OrderInput | null {
    const held = state.positions.get(mint);
    if (!held || held.token_amount <= 0n) return null;
    const curve = state.curves.get(mint);
    if (curve && curve.complete) return null; // harness closes these
    return { side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: EXITS.sellSlipBps };
  }

  function buyIn(state: BotState, mint: string, aim: bigint, room: bigint): OrderInput | null {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return null;
    const spend = minBig(minBig(aim, cap), room);
    if (spend <= 0n) return null;
    return { side: 'buy', mint, quote_lamports: spend, max_slippage_bps: EXITS.buySlipBps };
  }

  // Deepest qualifying young curve the bot has not touched yet.
  function pickProbe(state: BotState, slot: number, busy: Set<string>): Book | null {
    let best: Book | null = null;
    let bestDepth = -1n;
    for (const book of books.values()) {
      if (book.clips > 0 || book.creatorGone || busy.has(book.mint)) continue;
      const age = slot - book.born;
      if (age < WINDOW.firstSlot || age > PROBES.ageCapSlots) continue;
      const curve = state.curves.get(book.mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < PROBES.depthLamports) continue;
      if (state.maxBuyLamports(book.mint) < PROBES.clipLamports) continue;
      const depth = curve.real_quote_reserves;
      if (depth > bestDepth || (depth === bestDepth && best !== null && book.mint < best.mint)) {
        best = book;
        bestDepth = depth;
      }
    }
    return best;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    absorb(state, batch);
    settle(state, batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const maxOpen = state.hello.caps.max_open_positions;
    const flight = flying(state);
    let room = state.freeCashLamports() - SIZING.cashCushionLamports;
    let committed = state.committedPositionCount();

    // Exits before everything: freed slots fund later orders.
    for (const mint of state.positions.keys()) {
      if (orders.length >= orderCap) break;
      if (flight.sells.has(mint)) continue;
      const book = books.get(mint);
      if (!book) continue;
      if (exitDue(state, book, slot)) {
        const order = sellOut(state, mint);
        if (order) orders.push(order);
      }
    }

    // Top-ups: creator in, spacing kept, price holding, drift sane.
    for (const mint of state.positions.keys()) {
      if (orders.length >= orderCap || room <= 0n) break;
      if (flight.buys.has(mint) || flight.sells.has(mint)) continue;
      const book = books.get(mint);
      if (!book || book.probe || book.creatorGone) continue;
      if (book.clips >= SIZING.clipsMax) continue;
      if (slot - book.lastAsk < SIZING.clipSpacing) continue;
      if (slot - book.lastFill < SIZING.clipSpacing) continue;
      if (book.lastPrice <= 0) continue;
      if (spot(state, mint) * 10_000 < book.lastPrice * SIZING.addHoldBps) continue;
      if (drift(book) < SIZING.addDriftBps) continue;
      const order = buyIn(state, mint, SIZING.clipLamports, room);
      if (!order || order.side !== 'buy') continue;
      if (BigInt(order.quote_lamports) < SIZING.clipFloorLamports) continue;
      orders.push(order);
      room -= BigInt(order.quote_lamports);
      book.lastAsk = slot;
    }

    // Gated launches, deepest reserves first, crowd next, mint last.
    const hopefuls: Book[] = [];
    for (const book of books.values()) {
      if (book.clips > 0 || flight.buys.has(book.mint)) continue;
      if (state.positions.has(book.mint)) continue;
      if (gateOpen(state, book, slot)) hopefuls.push(book);
    }
    hopefuls.sort((a, b) => {
      const da = state.curves.get(a.mint)?.real_quote_reserves ?? 0n;
      const db = state.curves.get(b.mint)?.real_quote_reserves ?? 0n;
      if (da !== db) return da > db ? -1 : 1;
      if (a.buyers.size !== b.buyers.size) return b.buyers.size - a.buyers.size;
      return a.mint < b.mint ? -1 : 1;
    });
    for (const book of hopefuls) {
      if (orders.length >= orderCap || room <= 0n) break;
      if (committed >= maxOpen) break;
      const aim = strong(book) ? SIZING.strongClipLamports : SIZING.clipLamports;
      const order = buyIn(state, book.mint, aim, room);
      if (!order || order.side !== 'buy') continue;
      if (BigInt(order.quote_lamports) < SIZING.clipFloorLamports) continue;
      orders.push(order);
      room -= BigInt(order.quote_lamports);
      committed += 1;
      book.lastAsk = slot;
    }

    // Probes until banked trips plus commitments cover the target.
    let liveProbes = 0;
    for (const book of books.values()) {
      if (book.probe && !book.counted && (state.positions.has(book.mint) || flight.buys.has(book.mint))) {
        liveProbes += 1;
      }
    }
    const busy = new Set<string>([...flight.buys, ...state.positions.keys()]);
    while (
      orders.length < orderCap &&
      room > 0n &&
      committed < maxOpen &&
      liveProbes < PROBES.maxTogether &&
      tripsDone + committed < PROBES.tripTarget
    ) {
      const pick = pickProbe(state, slot, busy);
      if (!pick) break;
      const order = buyIn(state, pick.mint, PROBES.clipLamports, room);
      if (!order || order.side !== 'buy') break;
      orders.push(order);
      room -= BigInt(order.quote_lamports);
      committed += 1;
      liveProbes += 1;
      pick.probe = true;
      pick.lastAsk = slot;
      busy.add(pick.mint);
    }

    // Forget stale books with nothing at stake.
    for (const [mint, book] of books) {
      if (slot - book.born <= WINDOW.forgetAfter) continue;
      if (state.positions.has(mint) || flight.buys.has(mint) || flight.sells.has(mint)) continue;
      books.delete(mint);
    }

    return orders;
  }

  return { onBatch };
}
