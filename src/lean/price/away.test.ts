/** How often a provider that refuses every call is asked. Settings as they run (README 6): places 1 and 3 without a limit, place 2 at 0.3 calls a second. */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one } from "./corpus/sim.ts";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Node, QUIET_MS, type Env } from "./nodes.ts";
import type { createPrices } from "./index.ts";
type PriceCfg = Parameters<typeof createPrices>[1];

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
  t += QUIET_MS; // it has to have been quiet for so long
  const rests: number[] = []; for (let i = 0; i < 5; i++) { assert.equal(await ask(false), false); rests.push(rest()); } assert.deepEqual(rests, [700, 1_400, 2_800, 3_000, 3_000]);
  assert.equal(await ask(true), true); assert.equal(await ask(false), true);
});
/** a place that answers with `say()`, at a time that stands, QUIET_MS after it started: it has been quiet long enough to be rested */
const place = (say: () => Response) => { const c = { t: 0, calls: 0 }; const made = Object.assign(c, { node: new Node("n", { now: () => c.t, sleep: () => new Promise<void>(() => {}), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async () => { c.calls++; return say(); }) as unknown as typeof fetch }, { url: "http://x" }) }); c.t = QUIET_MS; return made; };
const said = (result: unknown) => () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result })), KEY = "11111111111111111111111111111111", acc = { owner: KEY, data: ["", "base64"] };
for (const [name, result] of [["nothing", null], ["no slot", { context: {}, value: [acc] }], ["too few accounts", { context: { slot: 5 }, value: [] }], ["too many accounts", { context: { slot: 5 }, value: [acc, acc] }], ["an account without data", { context: { slot: 5 }, value: [{ owner: KEY }] }]] as const) test(`an answer with ${name} is no answer: it is counted as failed, and the place rests as for a refusal`, async () => {
  const p = place(said(result)); for (let i = 0; i < 3; i++) { assert.equal(p.node.may(), true); await assert.rejects(p.node.picture([KEY])); }
  assert.equal(p.node.may(), false); assert.deepEqual([p.node.ok, p.node.failed, p.node.code], [0, 3, 2]); p.t += 700; assert.equal(p.node.may(), true);
});
test("a slot that is none: the same", async () => { const p = place(said("5")); for (let i = 0; i < 3; i++) await assert.rejects(p.node.slot()); assert.equal(p.node.may(), false); assert.deepEqual([p.node.ok, p.node.failed], [0, 3]); });
test("calls that go out together and fail together are one failure; the third such round rests it", async () => {
  const p = place(() => new Response("", { status: 503 })), round = () => Promise.allSettled([p.node.slot(), p.node.slot(), p.node.slot(), p.node.slot()]);
  await round(); assert.equal(p.node.may(), true); await round(); assert.equal(p.node.may(), true); await round(); assert.equal(p.node.may(), false); assert.equal(p.node.failed, 12);
});
test("a pool that names new accounts every time is asked for with the others, every 3 s, not 3 times a second", { timeout: 60_000 }, async () => {
  const s = await scene(), P = s.world.providers; let was: number[] = [], all: number[] = [];
  const market = { id: "ODD", pools: [{ dex: "raydium-cpmm", pool: Keypair.generate().publicKey.toBase58(), baseMint: Keypair.generate().publicKey.toBase58(), quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", baseDecimals: 6, quoteDecimals: 6 }], maxSpreadBps: 200, dexVol24hUsd: 0 } as unknown as PriceCfg["markets"][number], at = market.pools[0]!.pool;
  const odd = () => { const d = Buffer.alloc(637), to = (k: string | undefined, o: number) => (k ? new PublicKey(k) : Keypair.generate().publicKey).toBuffer().copy(d, o); Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]).copy(d); to(undefined, 8); to(undefined, 72); to(undefined, 104); to(market.pools[0]!.baseMint, 168); to(market.pools[0]!.quoteMint, 200); d[331] = 6; d[332] = 6; return d.toString("base64"); };
  const make = (s as unknown as { make: (env: Env, cfg: PriceCfg) => unknown }).make;
  (s as unknown as { make: unknown }).make = (env: Env, cfg: PriceCfg) => make({ ...env, fetch: (async (u: string, i: { body: string }) => {
    const r = await env.fetch(u, i as RequestInit), { method, params } = JSON.parse(i.body) as { method: string; params: [string[]] }, k = method === "getMultipleAccounts" ? params[0].indexOf(at) : -1; if (k < 0 || !r.ok) return r;
    const j = (await r.json()) as { result: { value: unknown[] } }; j.result.value[k] = { owner: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", data: [odd(), "base64"], lamports: 1, executable: false }; return new Response(JSON.stringify(j));
  }) as unknown as typeof fetch }, { ...cfg, markets: [...cfg.markets, market] });
  try { s.start(); await s.run(60); was = P.map((p) => p.calls); await s.run(180); all = P.map((p, i) => (p.calls - was[i]!) / 120); } finally { s.close(); }
  console.log(`one odd pool among ten good ones: ${all.map((r) => r.toFixed(2)).join(", ")} calls a second`); for (const i of [0, 2]) assert.ok(all[i]! < 1.4, `place ${i + 1}: ${all[i]!.toFixed(2)} calls a second`);
});

test("a place that answers now and then is never rested, however many of its calls fail: its answers are prices", async () => {
  let t = 0, ok = false; const env = { now: () => t, sleep: () => new Promise<void>(() => {}), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async () => (ok ? new Response(JSON.stringify({ result: 5 })) : new Response("", { status: 503 }))) as unknown as typeof fetch } as Env;
  const n = new Node("n", env, { url: "http://x" });
  for (let i = 0; i < 200; i++) { t += 500; ok = i % 40 === 39; await n.slot().catch(() => 0); assert.equal(n.may(), true, `call ${i}`); } // one answer in 20 s
});
for (const seed of [5, 9]) test(`places 1 and 3 refuse 70 % of their calls: orders still get a price (seed ${seed})`, { timeout: 200_000 }, async () => {
  const s = await Sim.make({ markets: [one("A"), one("B")], seed }); s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false;
  const P = s.world.providers; let n = 0, got = 0, x = seed * 7919; const rand = () => (x = (x * 48271) % 2147483647) / 2147483647;
  try { s.start(); s.every(0.1, () => { for (const i of [0, 2]) P[i]!.fault = rand() < 0.7 ? { refuse: "http" } : {}; }, 60); for (let t = 61; t < 440; t += 5.3) s.at(t, () => { n++; void s.impl.order("A", "long").then((r) => { if (r) got++; }); }); await s.run(460); } finally { s.close(); }
  console.log(`70 % refused, seed ${seed}: ${got} of ${n} orders with a price`); assert.ok(got >= n - 6, `${got} of ${n}`);
});
