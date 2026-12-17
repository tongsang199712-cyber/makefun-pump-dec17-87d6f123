// Entrypoint for the Dec-17 pump.fun paper sprint bot.
//
// The vendored shim speaks the hello/batch/done protocol on stdin
// and stdout. This file wires the sprint strategy into the shim's
// batch callback: every batch (one slot of events, marks, and
// fills) goes to the strategy, which returns that slot's orders.
// Replies own stdout; diagnostics go to stderr.

import { runBot } from './vendor/makefun-bot.ts';
import { makeSprintBot } from './strategy.ts';

const bot = makeSprintBot();

// Hello hook: one stderr line naming the caps this run sizes
// against, so local grades show their limits at a glance. The
// harness never reads stderr, so orders are unaffected.
function onHello(state: { hello: { caps: { max_open_positions: number; max_orders_per_batch: number }; latency_slots: number } }): void {
  const caps = state.hello.caps;
  console.error(
    `dec17 sprint bot: open_cap=${caps.max_open_positions} ` +
      `batch_cap=${caps.max_orders_per_batch} latency=${state.hello.latency_slots}`,
  );
}

await runBot({
  onHello,
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
