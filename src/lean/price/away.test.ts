/** A token whose picture is never whole. Settings as they run (README 6): places 1 and 3 without a limit, place 2 at 0.3 calls a second. */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one } from "./corpus/sim.ts";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Env } from "./nodes.ts";
import type { createPrices } from "./index.ts";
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
