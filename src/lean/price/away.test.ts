/** How often a provider that refuses every call is asked. Settings as they run (README 6): places 1 and 3 without a limit, place 2 at 0.3 calls a second. */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one } from "./corpus/sim.ts";
import { Node } from "./nodes.ts";

const scene = async () => { const s = await Sim.make({ markets: Array.from({ length: 10 }, (_, i) => one(`T${i}`)), seed: 3 }); s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false; return s; };
/** calls a second at each place over five minutes, with these places refusing from second 5 on */
async function calls(away: number[], how: "http" | "rpc" | "429" | "reject"): Promise<number[]> {
  const s = await scene(), P = s.world.providers; let was: number[] = [], rate: number[] = [];
  try { s.start(); s.at(5, () => { for (const i of away) P[i]!.fault = { refuse: how }; }); await s.run(60); was = P.map((p) => p.calls); await s.run(360); rate = P.map((p, i) => (p.calls - was[i]!) / 300); } finally { s.close(); }
  console.log(`places ${away.map((i) => i + 1).join(" and ") || "none"} refuse (${how}): ${rate.map((r) => r.toFixed(2)).join(", ")} calls a second at places 1, 2, 3`); return rate;
}
for (const how of ["http", "rpc", "429", "reject"] as const) test(`two places refuse (${how}): each is asked about as often as when all is well`, { timeout: 200_000 }, async () => {
  const got = await calls([0, 2], how); for (const i of [0, 2]) assert.ok(got[i]! < 0.7, `place ${i + 1}: ${got[i]!.toFixed(2)} calls a second`);
});
test("one place refuses: it is not asked more either", { timeout: 200_000 }, async () => { const got = await calls([2], "http"); assert.ok(got[2]! < 0.7, `${got[2]!.toFixed(2)} calls a second`); });
test("control: when they answer again there is a price as soon as for a new token", { timeout: 200_000 }, async () => {
  const s = await scene(), P = s.world.providers; let at = 0;
  try { s.start(); s.at(5, () => { for (const i of [0, 2]) P[i]!.fault = { refuse: "http" }; }); s.at(600, () => { for (const i of [0, 2]) P[i]!.fault = {}; }); s.every(1, () => { if (!at) void s.impl.robot("T0", null).then((r) => { if (r) at ||= s.s; }); }, 601); await s.run(660); } finally { s.close(); }
  console.log(`price again after ${(at - 600).toFixed(0)} s`); assert.ok(at > 0 && at - 600 <= 20);
});
test("control: a call that fails now and then rests nobody", { timeout: 200_000 }, async () => {
  const s = await scene(), P = s.world.providers; let n = 0, got = 0, all = 0;
  try { s.start(); s.every(4, () => { P[0]!.fault = { refuse: "http" }; s.at(s.s + 0.5, () => { P[0]!.fault = {}; }); n++; }, 30); for (let t = 40; t < 300; t += 7) s.at(t, () => { all++; void s.impl.order("T1", "long").then((r) => { if (r) got++; }); }); await s.run(320); } finally { s.close(); }
  console.log(`${n} short failures, ${got} of ${all} orders with a price`); assert.equal(got, all);
});
test("a place rests after three failures in a row, and not after one or two", async () => {
  let t = 0, ok = false; const env = { now: () => t, sleep: () => new Promise<void>(() => {}), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async () => (ok ? new Response(JSON.stringify({ result: 5 })) : new Response("", { status: 503 }))) as unknown as typeof fetch };
  const n = new Node("n", env, { url: "http://x" }), ask = async (good: boolean) => { ok = good; await n.slot().catch(() => 0); return n.may(); }, rest = () => { let ms = 0; while (!n.may()) { t += 100; ms += 100; } return ms; };
  assert.deepEqual([await ask(false), await ask(false), await ask(true), await ask(false), await ask(false)], [true, true, true, true, true]);
  const rests: number[] = []; for (let i = 0; i < 5; i++) { assert.equal(await ask(false), false); rests.push(rest()); } assert.deepEqual(rests, [700, 1_400, 2_800, 3_000, 3_000]);
  assert.equal(await ask(true), true); assert.equal(await ask(false), true);
});
