/**
 * Room (how much may be open): from the least confirmed depth of the last hour, falls at once, rises at most 10 % of its target an hour, starts small after
 * forgetting; counted depth is what lies within a quarter of the price. The formula is the design's; the checks take everything in the pools as the most that
 * can be counted.
 */
import assert from "node:assert/strict";
import { has, kase } from "./kase.ts";
import { one, two, type Sim, type SimOpts } from "./sim.ts";

const m = (spec = two(), more: SimOpts = {}): SimOpts => ({ ...more, markets: [{ dexVol: 0, ...spec }] });
const cl = (depth = 200_000): SimOpts => m({ id: "A", pools: [{ kind: "cl", depth }] });
const extra = (sim: Sim, x: { lo: number; hi: number; depth: number }[]) => sim.m().pools[0]!.set(sim.slot + 1, { extra: x });
const room = (name: string, opts: SimOpts, scene: (sim: Sim) => void, until: number, after: (sim: Sim) => void = (sim) => sim.checkRoom()) =>
  kase(name, "room", opts, async (sim) => {
    scene(sim); sim.rooms();
    // the old orders feed reads a market only for orders or now and then
    sim.orders("A", 8, 10); await sim.run(until); after(sim);
  });

room("the room starts small, rises at most 10 % an hour, and does rise", m(), () => {}, 900, (sim) => { sim.checkRoom(); assert.ok(sim.roomAt("A", 900) > 0, "still no room after 15 minutes of deep pools"); });
room("the room falls at once when the money leaves", m(), (sim) => sim.at(600, () => { for (const p of sim.m().pools) p.set(sim.slot + 1, { depth: 100 }); }), 900);
room("F1-5 one narrow position of a few thousand dollars does not count as millions", cl(5_000), (sim) => sim.at(1, () => extra(sim, [{ lo: 0.999, hi: 1.001, depth: 1_000_000 }])), 600);
room("F2-2 money a long way from the price does not count", cl(10_000), (sim) => sim.at(1, () => extra(sim, [{ lo: 3, hi: 4, depth: 5_000_000 }])), 600, (sim) => sim.checkRoom("A", { core: true }));
kase("F2-1a a small position leaves the pool once: orders are priced on, the room does not collapse", "order", cl(20_000), async (sim) => {
  sim.at(1, () => extra(sim, [{ lo: 0.98, hi: 1.02, depth: 3_000 }])); sim.at(200, () => extra(sim, []));
  sim.orders("A", 0.4); sim.rooms(); await sim.run(330);
  sim.checkOrders();
  if (has("room")) assert.ok(sim.roomAt("A", 330) >= 0.9 * sim.roomAt("A", 195) && sim.roomAt("A", 330) > 0, `${sim.roomAt("A", 195)} to ${sim.roomAt("A", 330)}`);
});
room("F2-1c somebody puts $32 in and takes it out again for a minute: a stranger's room stays", cl(20_000), (sim) => {
  let inside = false;
  sim.every(3, () => { inside = !inside; extra(sim, inside ? [{ lo: 0.99, hi: 1.01, depth: 3_000 }] : []); }, 300, 360);
}, 500, (sim) => { sim.checkRoom(); assert.ok(sim.roomAt("A", 500) >= 0.9 * sim.roomAt("A", 295), `${sim.roomAt("A", 295)} to ${sim.roomAt("A", 500)}`); assert.ok(sim.roomAt("A", 500) > 0); });
room("F1-7 forgetting (a restart with an empty disk) starts small again: no jump up", m(), (sim) => sim.at(600, () => sim.restart(true)), 900, (sim) => {
  sim.checkRoom();
  const after = sim.roomRecs.filter((r) => r.t > 600), most = sim.roomBound("A") * 0.1;
  for (const r of after) assert.ok(r.usd <= most * ((r.t - 600) / 3_600) * 1.05 + 0.01, `${r.usd.toFixed(2)} at ${(r.t - 600).toFixed(0)} s after it forgot`);
});
room("a restart that keeps the disk: no jump up", m(), (sim) => sim.at(600, () => sim.restart()), 900);
room("prices-07 all providers refuse for 10 s: a read that failed cuts no room", m(), (sim) => {
  sim.at(600, () => { for (const p of sim.world.providers) p.fault.refuse = "429"; }); sim.at(610, () => { for (const p of sim.world.providers) p.fault = {}; });
}, 800, (sim) => { sim.checkRoom(); assert.ok(sim.roomAt("A", 800) >= 0.9 * sim.roomAt("A", 595) && sim.roomAt("A", 800) > 0, `${sim.roomAt("A", 595)} to ${sim.roomAt("A", 800)}`); });
for (let i = 0; i < 3; i++) for (const [how, f] of [["1,000 times more", 1_000], ["1,000 times less", 0.001]] as const)
  room(`one liar: provider ${i + 1} says the pools hold ${how}: the room is as it was`, m(), (sim) => sim.at(100, () => { sim.world.providers[i]!.fault.lie = (s) => ({ ...s, depth: s.depth * f }); }), 700,
    (sim) => { sim.checkRoom(); assert.ok(sim.roomAt("A", 700) > 0.8 * sim.roomAt("A", 100) && sim.roomAt("A", 700) > 0, `${sim.roomAt("A", 100)} at 100 s, ${sim.roomAt("A", 700)} at 700 s`); });
room("on devnet a thin market has the floor of $200", m(one("A", 2_000), { devnet: true }), () => {}, 600, (sim) => { sim.checkRoom(); assert.equal(Math.round(sim.roomAt("A", 600)), 200); });
room("on mainnet a thin market has what its depth gives, no floor", m(one("A", 2_000)), () => {}, 600);
