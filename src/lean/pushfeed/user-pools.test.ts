/** The pool layouts user-token feeds add, against real mainnet account bytes (__fixtures__/pools-user.json, one moment, with Jupiter's price then), and the liquidity floor. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { jcs, loadPolicy, policyHashOf, validatePolicy, type PoolLeg } from "./policy.ts";
import { expandUserPolicy, memoText, SOL_USD_LEG, USDC_MINT, type FeedEvent } from "./user-policy.ts";
import { SourceHub, LIQUIDITY_FLOOR_USD } from "./sources/index.ts";
import { PoolReader, poolSpot, legKey, DEXES, PUMPSWAP_GLOBAL, PUMPSWAP_PROGRAM, WHIRLPOOL_PROGRAM, decodeTokenAccount, type PoolConn } from "./sources/pool.ts";

type Raw = { address: string; owner: string; data: string };
interface Fx { leg: PoolLeg; account: Raw; vaultA: Raw; vaultB: Raw; jupiterUsd: number }
const FIX = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools-user.json"), "utf8"));
const NAMES = Object.keys(FIX).filter((k) => FIX[k].leg), fx = (n: string): Fx => FIX[n];
const info = (r: Raw, over: Partial<{ data: Buffer; owner: string }> = {}): AccountInfo<Buffer> => ({ data: over.data ?? Buffer.from(r.data, "base64"), owner: new PublicKey(over.owner ?? r.owner), lamports: 1, executable: false });
const chain = () => {
  const m = new Map<string, AccountInfo<Buffer>>();
  for (const n of NAMES) for (const r of [fx(n).account, fx(n).vaultA, fx(n).vaultB]) m.set(r.address, info(r));
  for (const r of [FIX.solUsdPool, FIX.pumpswapGlobal] as Raw[]) m.set(r.address, info(r));
  return m;
};
const connOf = (m: Map<string, AccountInfo<Buffer>>, calls: number[] = []): PoolConn => ({ async getMultipleAccountsInfo(keys) { calls.push(keys.length); return keys.map((k) => m.get(k.toBase58()) ?? null); } });
const patched = (r: Raw, f: (b: Buffer) => void) => { const d = Buffer.from(r.data, "base64"); f(d); return info(r, { data: d }); };
const sampleOne = async (m: Map<string, AccountInfo<Buffer>>, leg: PoolLeg, floor = false) => (await new PoolReader(connOf(m)).sample([leg], new Set(floor ? [legKey(leg)] : []))).get(legKey(leg));

/** where each layout keeps its two mints, and how it is switched off */
const MINT_AT: Record<string, [number, number]> = { "raydium-amm-v4": [400, 432], "raydium-clmm": [73, 105], pumpswap: [43, 75], "meteora-dlmm": [88, 120], "meteora-damm-v2": [168, 200] };
const DISABLE: Record<string, (b: Buffer) => void> = { "raydium-amm-v4": (b) => { b.writeBigUInt64LE(2n, 0); }, "raydium-clmm": (b) => { b[389] = 16; }, "meteora-dlmm": (b) => { b[82] = 1; }, "meteora-damm-v2": (b) => { b[481] = 1; } };

for (const name of NAMES) test(`${name}: real account priced within 2% of Jupiter; wrong owner, size, mints and swapped mint fields are refused`, async () => {
  const { leg, account, jupiterUsd } = fx(name), m = chain();
  const reader = new PoolReader(connOf(m), () => 0);
  const quoteLeg = leg.quoteMint === USDC_MINT ? undefined : SOL_USD_LEG as unknown as PoolLeg;
  const res = await reader.sample([leg, ...(quoteLeg ? [quoteLeg] : [])], new Set([legKey(leg)]));
  assert.equal(res.get(legKey(leg)), null);
  const view = DEXES[leg.dex].view(Buffer.from(account.data, "base64"));
  const amounts = [fx(name).vaultA, fx(name).vaultB].map((v) => decodeTokenAccount(Buffer.from(v.data, "base64")).amount) as [bigint, bigint];
  const usd = poolSpot(view, leg, amounts) * (quoteLeg ? FIX.solUsd : 1);
  assert.ok(Math.abs(usd / jupiterUsd - 1) < 0.02, `${name} ${usd} vs ${jupiterUsd}`);
  assert.ok(reader.quoteReserve(leg)! > 0, "the quote-side vault was read");

  const err = async (acct: AccountInfo<Buffer>, floor = false) => { const c = chain(); c.set(account.address, acct); return (await sampleOne(c, leg, floor))?.message ?? "accepted"; };
  assert.match(await err(info(account, { owner: WHIRLPOOL_PROGRAM })), /not owned by the/);
  assert.match(await err(info(account, { data: Buffer.from(account.data, "base64").subarray(0, 200) })), /not an? /);
  assert.match((await sampleOne(chain(), { ...leg, baseMint: Keypair.generate().publicKey.toBase58() }))!.message, /do not match/);
  const [a, b] = MINT_AT[leg.dex]!;
  assert.match(await err(patched(account, (d) => { const x = Buffer.from(d.subarray(a, a + 32)); d.copy(d, a, b, b + 32); x.copy(d, b); }), true), /vault mint mismatch/);
  if (DISABLE[leg.dex]) assert.match(await err(patched(account, DISABLE[leg.dex]!)), /disabled/);
});

test("discriminator (AMM v4 has none) and stored decimals are checked", async () => {
  for (const name of NAMES.filter((n) => fx(n).leg.dex !== "raydium-amm-v4")) {
    const c = chain(); c.set(fx(name).account.address, patched(fx(name).account, (d) => { d[0]! ^= 1; }));
    assert.match((await sampleOne(c, fx(name).leg))!.message, /not an? /, name);
  }
  for (const name of ["v4_wif_sol", "clmm_ray_sol"]) assert.match((await sampleOne(chain(), { ...fx(name).leg, baseDecimals: fx(name).leg.baseDecimals + 1 }))!.message, /decimals/);
});

test("PumpSwap: halted globally = refused; the signed virtual quote reserve is part of the price", async () => {
  const f = fx("pumpswap_virtual_sol"), amounts = [f.vaultA, f.vaultB].map((v) => decodeTokenAccount(Buffer.from(v.data, "base64")).amount) as [bigint, bigint];
  const view = DEXES.pumpswap.view(Buffer.from(f.account.data, "base64"));
  assert.ok(view.virtualB > 0n);
  assert.ok(poolSpot(view, f.leg, amounts) > poolSpot({ ...view, virtualB: 0n }, f.leg, amounts) * 1.05, "without it the price would be far off");
  assert.ok(DEXES.pumpswap.view(Buffer.from(fx("pumpswap_neet_sol").account.data, "base64")).virtualB < 0n, "negative reads as negative");
  for (const flags of [8, 16]) {
    const c = chain(); c.set(PUMPSWAP_GLOBAL, patched(FIX.pumpswapGlobal, (d) => { d[56] = flags; }));
    assert.match((await sampleOne(c, f.leg))!.message, /disabled/);
  }
  const gone = chain(); gone.delete(PUMPSWAP_GLOBAL);
  assert.match((await sampleOne(gone, f.leg))!.message, /global config/);
  assert.equal(FIX.pumpswapGlobal.owner, PUMPSWAP_PROGRAM);
});

test("reads are split at 100 keys", async () => {
  const f = fx("clmm_trump_usdc"), m = chain(), calls: number[] = [];
  const legs = Array.from({ length: 230 }, () => { const pool = Keypair.generate().publicKey.toBase58(); m.set(pool, info(f.account)); return { ...f.leg, pool }; });
  const res = await new PoolReader(connOf(m, calls)).sample(legs);
  assert.ok([...res.values()].every((e) => e === null));
  assert.deepEqual(calls, [100, 100, 30]);
});

/** quote side of the SOL-quoted WIF pool set to `sol` SOL, the base side scaled along so the price stays */
function wifWith(sol: number) {
  const f = fx("v4_wif_sol"), m = chain();
  const view = DEXES[f.leg.dex].view(Buffer.from(f.account.data, "base64"));
  const [a, b] = [f.vaultA, f.vaultB].map((v) => decodeTokenAccount(Buffer.from(v.data, "base64")).amount);
  const quoteIsB = view.mintB === f.leg.quoteMint, net = quoteIsB ? b! - view.takeB : a! - view.takeA;
  const k = BigInt(Math.round(sol * 1e9));
  for (const [v, amt, take] of [[f.vaultA, a!, view.takeA], [f.vaultB, b!, view.takeB]] as const) m.set(v.address, patched(v, (d) => { d.writeBigUInt64LE(((amt - take) * k) / net + take, 64); }));
  return { f, m };
}
const userEvent = (f: Fx): FeedEvent => ({ pf: 1, op: "feed", f: Keypair.generate().publicKey.toBase58(), m: f.leg.baseMint, s: "WIF", d: f.leg.baseDecimals, u: -6, p: [["r4", f.leg.pool, "SOL"]], t: "thin", g: [] });

test("liquidity floor: under 5,000 USD of quote the pool source of a user feed is an error, not a price; a file policy on the same pool is unaffected", async () => {
  for (const [sol, dropped] of [[(LIQUIDITY_FLOOR_USD * 0.5) / FIX.solUsd, true], [(LIQUIDITY_FLOOR_USD * 2) / FIX.solUsd, false]] as const) {
    const { f, m } = wifWith(sol);
    let now = 1_800_000_000_000;
    const hub = new SourceHub({ fetchFn: (async () => new Response("{}")) as typeof fetch, nowMs: () => now, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: true, pool: new PoolReader(connOf(m), () => now) });
    const user = loadPolicy(expandUserPolicy(userEvent(f))).policy;
    const file = { ...user, market: "FILE", token: undefined };
    let r = await hub.fetch([user, file]);
    for (let i = 0; i < 4; i++) { now += 5_000; r = await hub.fetch([user, file]); }
    const u = r.obs.get(user.market)![0]!, w = r.obs.get("FILE")![0]!;
    assert.ok(w.price! > 0, `file policy keeps its price (${w.err})`);
    if (dropped) { assert.equal(u.price, undefined); assert.match(u.err!, /liquidity floor/); }
    else assert.equal(u.price, w.price);
  }
});

test("liquidity floor reads the vaults of concentrated pools", async () => {
  const f = fx("dlmm_trump_usdc"), m = chain(), reader = new PoolReader(connOf(m));
  await reader.sample([f.leg]);
  assert.equal(reader.quoteReserve(f.leg), undefined);
  await reader.sample([f.leg], new Set([legKey(f.leg)]));
  const vq = DEXES[f.leg.dex].view(Buffer.from(f.account.data, "base64")).mintA === f.leg.quoteMint ? f.vaultA : f.vaultB;
  assert.equal(reader.quoteReserve(f.leg), Number(decodeTokenAccount(Buffer.from(vq.data, "base64")).amount) / 1e6);
});

test("shared golden: event -> memo -> jcs -> sha256, and each expansion is a valid policy with a token", () => {
  const golden = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "user-policy.golden.json"), "utf8"));
  assert.ok(golden.length >= 2);
  for (const g of golden) {
    const policy = expandUserPolicy(g.event);
    assert.equal(memoText(g.event), g.memo); assert.equal(jcs(policy), g.jcs); assert.equal(policyHashOf(policy).toString("hex"), g.sha256);
    assert.equal(loadPolicy(policy).hashHex, g.sha256);
  }
});
test("policy.token is validated: fields, flags order, and it must name the mint that is priced", () => {
  const good = () => structuredClone(expandUserPolicy(userEvent(fx("v4_wif_sol")))) as any;
  assert.doesNotThrow(() => validatePolicy(good()));
  const f = (m: (p: any) => void, re: RegExp) => { const p = good(); m(p); assert.throws(() => validatePolicy(p), re); };
  f((p) => { p.token.extra = 1; }, /unknown field/);
  f((p) => { p.token.tier = "gold"; }, /tier/);
  f((p) => { p.token.symbol = "a b"; }, /symbol/);
  f((p) => { p.token.flags = ["new", "copycat"]; }, /flags/);
  f((p) => { p.token.mint = USDC_MINT; }, /differs/);
  f((p) => { p.sources[0].dex = "lifinity"; }, /dex must be one of/);
});

test("liquidity floor fails closed: a user pool quote with no known liquidity is not a price", async () => {
  const f = fx("v4_wif_sol"), user = loadPolicy(expandUserPolicy(userEvent(f))).policy, time = 1_800_000_000;
  const pool = { async sample() { return new Map(); }, twap: () => ({ price: 2, timeSec: time, coverageSec: 20 }), quoteReserve: () => undefined } as unknown as PoolReader;
  const hub = new SourceHub({ fetchFn: (async () => new Response("{}")) as typeof fetch, nowMs: () => time * 1000, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: true, pool });
  const o = (await hub.fetch([user])).obs.get(user.market)![0]!;
  assert.equal(o.price, undefined); assert.match(o.err!, /liquidity floor/);
});
test("policy.token.mint must also be the mint the Jupiter source prices", () => {
  const p = structuredClone(expandUserPolicy(userEvent(fx("v4_wif_sol")))) as any;
  p.sources.find((s: any) => s.kind === "jupiter-v3").mint = USDC_MINT;
  assert.throws(() => validatePolicy(p), /differs from a source's mint/);
});
