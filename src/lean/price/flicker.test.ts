/** Two pools that stand apart now and then, or are pushed apart on a beat: a robot keeps its price (council rw-keeper671-1230-r1, F1) */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one, two } from "./corpus/sim.ts";

/** pool 1 is pushed 5 % away from s 60 to 72, then for `slots` of every 3 s, from s 72 + `phase` on. Share of the seconds from s 100 to 368 in which a robot has no price, % */
async function pulsed(slots: number, phase: number, sweep = false, sol = false): Promise<number> {
  const s = await Sim.make({ markets: [sol ? { ...one("A"), sol: true } : two("A")], seed: 3 }); s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false;
  // the push: the constant-product pool 5 % away, or the concentrated one past its last step
  const push = (on: boolean) => (sol ? s.solPool.set(s.slot + 1, { depth: on ? 0 : 100_000 }) : sweep ? s.m("A").pools[1]!.set(s.slot + 1, { depth: on ? 0 : 100_000 }) : s.m("A").pools[0]!.set(s.slot + 1, { price: on ? 1.05 : 1 })); let none = 0, all = 0;
  try {
    s.start(); s.at(60, () => push(true)); s.every(3, () => { push(true); s.at(s.s + slots * 0.4, () => push(false)); }, 72 + phase, 368);
    s.every(1, () => { all++; void s.impl.robot("A", null).then((r) => { if (!r) none++; }); }, 100, 368); await s.run(370);
  } finally { s.close(); }
  return Math.round((100 * none) / all);
}
test("a push timed against the looks does not take the robots' price away", { timeout: 170_000 }, async () => {
  for (const [slots, phase] of [[4, 1.6], [5, 1.2], [5, 1.6]] as const) { const none = await pulsed(slots, phase); console.log(`apart ${slots} of 7.5 slots from ${phase} s: ${none} % of the time without a price`); assert.ok(none < 5, `${none} %`); }
});
test("a swap that empties a concentrated pool at its price, timed against the looks, does not take it away either", { timeout: 170_000 }, async () => {
  for (const [slots, phase] of [[4, 1.6], [5, 1.2], [5, 1.6]] as const) { const none = await pulsed(slots, phase, true); console.log(`swept ${slots} of 7.5 slots from ${phase} s: ${none} % of the time without a price`); assert.ok(none < 5, `${none} %`); }
});
test("the SOL/USDC pool swept and filled again, timed against the looks, does not take away a SOL token's price either", { timeout: 170_000 }, async () => {
  for (const [slots, phase] of [[4, 1.6], [5, 1.2], [5, 1.6]] as const) { const none = await pulsed(slots, phase, false, true); console.log(`SOL pool swept ${slots} of 7.5 slots from ${phase} s: ${none} % of the time without a price`); assert.ok(none < 5, `${none} %`); }
});
