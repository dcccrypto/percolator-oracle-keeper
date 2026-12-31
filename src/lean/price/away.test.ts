/** What is asked while something is wrong. Settings as they run (README 6): places 1 and 3 without a limit, place 2 at 0.3 calls a second. */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one } from "./corpus/sim.ts";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Node, type Env } from "./nodes.ts";
import { DEVNET_ROOM, type createPrices } from "./index.ts";
type PriceCfg = Parameters<typeof createPrices>[1];

const scene = async () => { const s = await Sim.make({ markets: Array.from({ length: 10 }, (_, i) => one(`T${i}`)), seed: 3 }); s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false; return s; };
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

for (const seed of [5, 9]) test(`places 1 and 3 refuse 70 % of their calls: orders still get a price (seed ${seed})`, { timeout: 200_000 }, async () => {
  const s = await Sim.make({ markets: [one("A"), one("B")], seed }); s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false;
  const P = s.world.providers; let n = 0, got = 0, x = seed * 7919; const rand = () => (x = (x * 48271) % 2147483647) / 2147483647;
  try { s.start(); s.every(0.1, () => { for (const i of [0, 2]) P[i]!.fault = rand() < 0.7 ? { refuse: "http" } : {}; }, 60); for (let t = 61; t < 440; t += 5.3) s.at(t, () => { n++; void s.impl.order("A", "long").then((r) => { if (r) got++; }); }); await s.run(460); } finally { s.close(); }
  console.log(`70 % refused, seed ${seed}: ${got} of ${n} orders with a price`); assert.ok(got >= n - 6, `${got} of ${n}`);
});

test("a place that was not asked for a minute and then refuses is asked as ever: the third place may be the one that is needed next", async () => {
  let t = 0; const env = { now: () => t, sleep: () => new Promise<void>(() => {}), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async () => new Response("", { status: 503 })) as unknown as typeof fetch };
  const n = new Node("n", env, { url: "http://x" }); t = 60_000;
  for (let i = 0; i < 10; i++) { await n.slot().catch(() => 0); assert.equal(n.may(), true, `after ${i + 1} refusals`); t += 200; }
});

test("nine tenths of the depth go after one place was twice away for 20 s: the room follows within a minute or so", { timeout: 100_000 }, async () => {
  const s = await Sim.make({ markets: [one("A")], seed: 21, devnet: true }); s.cfg.providers[1]!.callsPerSecond = 0.6; (s.cfg as { limits?: unknown }).limits = DEVNET_ROOM; let was = 0, at = 0;
  try {
    s.start(); for (const [a, b] of [[290, 310], [410, 430]] as const) { s.at(a, () => { s.world.providers[1]!.fault = { refuse: "http" }; }); s.at(b, () => { s.world.providers[1]!.fault = {}; }); }
    s.at(370, () => { was = s.impl.room("A"); s.m("A").pools[0]!.set(s.slot + 1, { depth: 10_000 }); }); s.every(0.5, () => { if (s.s > 370.1 && !at && s.impl.room("A") < was / 2) at = s.s; }, 0.3); await s.run(520);
  } finally { s.close(); }
  console.log(`room $${was.toFixed(0)}, halved after ${at ? (at - 370).toFixed(0) : "more than 150"} s`); assert.ok(was > 0 && at > 0 && at - 370 <= 65, `${at - 370} s`);
});
