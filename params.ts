// Constants for the Dec-17 launch bot. The replay runs twice and
// both action logs must agree byte for byte, so every value here is
// a fixed literal: no clock, no randomness, no environment reads.
// Money is lamports (1 SOL = 1_000_000_000); ratios are bps.

export const WINDOW = {
  // Slots after the CreateEvent slot where entries may open.
  firstSlot: 1,
  lastSlot: 10,
  // Slots of spot-price history kept per mint.
  trailKeep: 8,
  // Untouched mints older than this drop out of the watch book.
  forgetAfter: 320,
} as const;

export const DEMAND = {
  // Distinct buyers besides the creator needed for a main entry.
  buyersMin: 6,
  // Buyer count that reads as strong demand with light selling.
  buyersStrong: 9,
  // External sell flow ceiling as a share of buy flow.
  sellShareBps: 3000,
  sellShareStrongBps: 1600,
  // Creator buys in the create slot must land in this band.
  seedLowLamports: 150_000_000n,
  seedHighLamports: 1_500_000_000n,
  // Real reserves required before a main entry.
  depthLamports: 3_000_000_000n,
} as const;

export const SIZING = {
  // Spend aimed per buy before the harness reserve cap trims it.
  clipLamports: 400_000_000n,
  strongClipLamports: 560_000_000n,
  // Skip buys the cap squeezes under this floor.
  clipFloorLamports: 15_000_000n,
  // Cash held back so later batches can pay their fees.
  cashCushionLamports: 250_000_000n,
  // Buys per mint at most, opening clip included.
  clipsMax: 3,
  // Slots between two buys on the same mint.
  clipSpacing: 3,
  // Adds need spot at this share of the last fill price or better.
  addHoldBps: 8500,
  // Drift floor for adds, effectively disabled: filtering adds on
  // short drift scored below price-hold alone on this dev window.
  addDriftBps: -100000,
} as const;

export const EXITS = {
  // Mark-versus-cost exits; marks skip curve impact, so the
  // thresholds carry slack versus true fill prices.
  profitBps: 1300,
  lossBps: 1200,
  // Time exits from the first filled buy.
  holdSlots: 45,
  probeHoldSlots: 14,
  // Refuse buy fills worse than this versus decision reserves.
  buySlipBps: 1500,
  // Wide sell bound: certainty over price on the way out.
  sellSlipBps: 6000,
} as const;

export const PROBES = {
  // Just over the 0.01 SOL round-trip line in the guardrails.
  clipLamports: 12_000_000n,
  depthLamports: 1_200_000_000n,
  // Probes open only on mints at most this old.
  ageCapSlots: 40,
  // Banked round trips to pace toward; the guardrail asks for 20.
  tripTarget: 28,
  // Probes in flight at once.
  maxTogether: 2,
} as const;
