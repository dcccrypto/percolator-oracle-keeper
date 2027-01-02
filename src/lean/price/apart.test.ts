/** Two pools that have stood apart for a long time (#630). What it costs, that a push timed against a beat does not keep the price away, and that it is back as soon as for a new token */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, two } from "./corpus/sim.ts";

/** pool 1 of token T is 5 % away, or back */
const apart = (s: Sim, id: string, on = true) => s.m(id).pools[0]!.set(s.slot + 1, { price: on ? 1.05 : 1 });

/** one scene; `limit`: place 2 as it runs (0.3 calls a second), else all three without a limit. What is drawn by lot is drawn from the scene's seed */
async function scene<T>(tokens: number, limit: boolean, run: (s: Sim) => Promise<T>): Promise<T> {
  const s = await Sim.make({ markets: Array.from({ length: tokens }, (_, i) => two(`T${i}`)), seed: 3 }), real = Math.random;
  if (limit) s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false; Math.random = () => s.random();
  try { s.start(); return await run(s); } finally { Math.random = real; s.close(); }
}

/** calls a second at places 1 and 3 together (the paid account), in the 7th and 8th minute */
const calls = async (tokens: number, without: number) => { const rate = await scene(tokens, true, async (s) => {
  const P = s.world.providers, paid = () => P[0]!.calls + P[2]!.calls; s.at(5, () => { for (let i = 0; i < without; i++) apart(s, `T${i}`); });
  await s.run(360); const was = paid(); await s.run(480); return (paid() - was) / 120;
}); console.log(`${tokens} tokens, ${without} with two pools apart for more than 5 minutes: ${rate.toFixed(2)} calls a second at places 1 and 3`); return rate; };

// once a round at each of the two paid places is 0.67 calls a second; with it the third place is asked somewhat more often for the other tokens
test("two pools that have stood apart for 5 minutes cost under one call a second more at the paid account", { timeout: 100_000 }, async () => {
  const well = await calls(10, 0), got = await calls(10, 1); assert.ok(got < well + 1, `${got.toFixed(2)} calls a second, ${well.toFixed(2)} without it`);
});
test("many of them share that call", { timeout: 100_000 }, async () => {
  const well = await calls(20, 0), got = await calls(20, 8); assert.ok(got < well + 1.5, `${got.toFixed(2)} calls a second, ${well.toFixed(2)} without them`);
});
// pushes of 2 s of every 3 s, begun at each quarter of the beat: one of the four covers whatever moment of the beat the looks have
for (const limit of [true, false]) test(`after 6 minutes apart, a push timed against any moment of the beat does not keep the price away (place 2 ${limit ? "as it runs" : "without a limit"})`, { timeout: 100_000 }, async () => {
  for (const phase of [0, 0.75, 1.5, 2.25]) await scene(1, limit, async (s) => {
    let none = 0, all = 0; s.at(5, () => apart(s, "T0")); s.every(3, () => { apart(s, "T0"); s.at(s.s + 2, () => apart(s, "T0", false)); }, 360 + phase, 668);
    s.every(1, () => { all++; void s.impl.robot("T0", null).then((r) => { if (!r) none++; }); }, 420, 668); await s.run(670);
    return Math.round((100 * none) / all);
  }).then((share) => { console.log(`apart 2 s of 3 from ${phase} s on: ${share} % of the time without a price`); assert.ok(share < 5, `${share} %`); });
});
test("pools that are together again after 10 minutes give a price as soon as a new token does", { timeout: 100_000 }, async () => {
  const after = await scene(2, true, async (s) => {
    let at = 0; s.at(5, () => apart(s, "T0")); s.at(600, () => apart(s, "T0", false)); s.every(1, () => { if (!at) void s.impl.robot("T0", null).then((r) => { if (r) at ||= s.s; }); }, 601); await s.run(660);
    return at - 600;
  });
  console.log(`price again after ${after.toFixed(0)} s`); assert.ok(after > 0 && after <= 20);
});
