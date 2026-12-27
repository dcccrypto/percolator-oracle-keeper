/** A pool that nobody can trade in (closed, empty, frozen, no liquidity at its price): the health names it. (oracle-keeper#618. The chain is that of corpus/.) */
import test from "node:test";
import assert from "node:assert/strict";
import type { PoolState } from "./corpus/chain.ts";
import { one as onePool, Sim, three, two, type MarketSpec } from "./corpus/sim.ts";

// --- in time, with three providers
const pool = (s: Sim, i: number) => s.m().pools[i]!, depth = (s: Sim, t: number, i: number, usd: number) => s.at(t, () => pool(s, i).set(s.slot + 1, { depth: usd }));
async function scene(spec: MarketSpec, to: number, make: (s: Sim) => void, look: (s: Sim) => void, seed = 1) { const s = await Sim.make({ markets: [spec], seed, devnet: true }); try { s.start(); make(s); s.robot("A", 2); s.orders("A", 5, 30); await s.run(to); look(s); } finally { s.close(); } }
const health = (s: Sim) => (JSON.parse(s.impl.health()) as { markets: Record<string, { dead?: Record<string, string> }> }).markets.A!.dead;

test("two pools and one is dead, one pool and it is dead, three and one or two are dead: no price, the health names them, and all go on within 25 s when they live again", async () => {
  for (const [spec, gone] of [[two(), [1]], [two(), [0]], [onePool(), [0]], [three(), [1]], [three(), [1, 2]]] as [MarketSpec, number[]][]) await scene(spec, 330, (s) => { for (const i of gone) { depth(s, 100, i, 0); depth(s, 200, i, 100_000); } s.at(190, () => assert.deepEqual(Object.keys(health(s) ?? {}).sort(), gone.map((i) => pool(s, i).address).sort())); }, (s) => {
    s.checkRobot("A", { from: 30, to: 98 }); s.checkRobot("A", { from: 120, to: 198, none: "all" }); s.checkOrders("A", { from: 105, to: 185, none: "all" }); s.checkRobot("A", { from: 226 }); s.checkOrders("A", { from: 205 }); assert.equal(health(s), undefined);
  });
});

test("what is not there or cannot be read is no dead pool: no price while it is so", async () => {
  for (const x of [{ gone: true }, { broken: true }] as Partial<PoolState>[]) await scene(three(), 200, (s) => s.at(100, () => pool(s, 1).set(s.slot + 1, x)), (s) => { s.checkRobot("A", { from: 125, none: "all" }); s.checkOrders("A", { from: 105, none: "all" }); });
});
