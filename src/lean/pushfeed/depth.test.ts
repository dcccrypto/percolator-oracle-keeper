/** What really lies at the price of a concentrated pool (sources/depth.ts), on real accounts of 26 Dec 2026 (__fixtures__/pools-depth.json) and on made ones. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync } from "node:zlib";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { BAND, evenLiquidity, shapeOf, sidesOf, tickAccounts, Ticks, TICKS_AGAIN_MS, TICKS_MOST_MS, TICKS_SOON_MS, ticksOf, type Shape, type Tick } from "./sources/depth.ts";
import { DEXES, legKey, PoolReader, WHIRLPOOL_PROGRAM } from "./sources/pool.ts";
import type { PoolLeg } from "./policy.ts";

type Real = { dex: string; pool: string; account: string; vaults: [string, string]; ticks: Record<string, string | null>; steps: number };
const REAL = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools-depth.json"), "utf8")) as Record<string, Real>, un = (s: string) => inflateSync(Buffer.from(s, "base64"));
const real = (n: string) => { const r = REAL[n]!, d = un(r.account), s = shapeOf(r.dex, d)!, ticks = Object.values(r.ticks).flatMap((x) => (x ? ticksOf(un(x), s.every!) : [])); return { r, d, s, ticks }; };
const near = (a: number, b: number, by = 1e-9) => assert.ok(Math.abs(a / b - 1) <= by, `${a} is not ${b}`);

test("real pools: the accounts with the steps are the ones that the pool's program made, and every step in them is read", () => {
  for (const n of Object.keys(REAL)) { const { r, s, ticks } = real(n); assert.deepEqual(tickAccounts(r.dex, r.pool, s), Object.keys(r.ticks), n); assert.equal(ticks.length, r.steps, n); if (ticks.length) assert.ok(ticks.every(([t]) => t % s.every! === 0), n); }
  // going up from the lowest step all the liquidity that comes in goes out again: what is left at the price is what the pool states
  const { s, ticks } = real("cashcat"); assert.ok(ticks.length === 6 && ticks.filter(([t]) => t <= s.now!).reduce((a, [, x]) => a + x, 0) <= s.liquidity);
});
test("CASHCAT: $21,450 of USDC and $3,809 of the token: it counts as $3,809, under the floor of $5,000", () => {
  const { r, s, ticks } = real("cashcat"), usdc = Number(r.vaults[1]) / 1e6, token = (Number(r.vaults[0]) * s.root ** 2) / 1e6, near25 = sidesOf(s, ticks)[1] / 1e6; assert.ok(usdc > 21_000 && token < 3_900 && Math.min(usdc, token, near25) < 5_000, `${usdc} ${token} ${near25}`);
});
const at = (price: number, liquidity: number, now = Math.floor(Math.log(price) / Math.log(1.0001)), every = 1): Shape => ({ liquidity, root: Math.sqrt(price), now, every });
/** the quote to pay to move an ordinary pool of `l` from root a to root b, and the token bought (up), or the other way round */
const cost = (s: Shape, ticks: Tick[], to: number) => { let l = s.liquidity, r = s.root, q = 0, b = 0; const up = to > r, rs = ticks.filter(([t]) => (up ? t > s.now! : t <= s.now!)).sort((x, y) => (up ? x[0] - y[0] : y[0] - x[0])); for (const [t, net] of [...rs, [Math.log(to ** 2) / Math.log(1.0001), 0] as Tick]) { const n = 1.0001 ** (t / 2), e = up ? Math.min(n, to) : Math.max(n, to); q += l * Math.abs(e - r); b += l * Math.abs(1 / r - 1 / e); r = e; if (e === to) break; l += up ? net : -net; } return { q, b }; };
test("no steps, and a position over all prices: the pool counts for what it states", () => { const s = at(1, 5e9); near(evenLiquidity(s), 5e9); near(sidesOf(s, [[-400_000, 5e9], [400_000, -5e9]])[1], 5e9); });
test("$20 in one step of 0.5 % beside a full vault: it counted as $4,000 a side, it counts for what lies within a quarter of the price", () => {
  const s = at(1.0001 ** 25.5, 4_000e6, 25), t: Tick[] = [[0, 4_000e6], [50, -4_000e6]], [, q] = sidesOf(s, t); assert.ok(q < 60e6, `$${q / 1e6}`); assert.ok(q > 20e6);
});
test("whatever the steps: to move the price by any distance up to a quarter costs at least as much as in the ordinary pool it counts as, both ways, and for one distance no more (400 random pools)", () => {
  let x = 7; const rnd = () => ((x = (x * 48_271) % 2_147_483_647) / 2_147_483_647);
  for (let i = 0; i < 400; i++) {
    const p = Math.exp(rnd() * 20 - 10), now = Math.floor(Math.log(p) / Math.log(1.0001)), pos = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => ({ lo: now - Math.floor(rnd() ** 3 * 6_000), hi: now + 1 + Math.floor(rnd() ** 3 * 6_000), l: 1e6 + rnd() * 1e9 })), s = at(p, pos.reduce((a, y) => a + y.l, 0), now), t: Tick[] = pos.flatMap((y): Tick[] => [[y.lo, y.l], [y.hi, -y.l]]), l = evenLiquidity(s, t); let tight = Infinity;
    for (let k = 1; k <= 60; k++) for (const way of [1, -1]) { const to = s.root * BAND ** ((way * k) / 120), c = cost(s, t, to), paid = way > 0 ? c.b / (1 / s.root - 1 / to) : c.q / (s.root - to); assert.ok(paid >= l * (1 - 1e-9), `pool ${i}, ${way * k}: ${paid} < ${l}`); tight = Math.min(tight, paid / l); }
    if (l > 0) assert.ok(tight < 1.3, `pool ${i}: ${tight}`);
    // the page of the app takes the LEAST liquidity anywhere from 0.75 to 1.25 of the price (upside down for a token that is the second one): never more than this, so what it accepts is accepted here
    const least = Math.min(s.liquidity, ...[...t].filter(([a]) => a > now && a < now + 2_232).map(([a]) => s.liquidity + t.filter(([b]) => b > now && b <= a).reduce((n, [, y]) => n + y, 0)), ...[...t].filter(([a]) => a <= now && a > now - 2_877).map(([a]) => s.liquidity - t.filter(([b]) => b <= now && b >= a).reduce((n, [, y]) => n + y, 0))); assert.ok(least <= l * (1 + 1e-6), `pool ${i}: the page ${least}, here ${l}`);
  }
});
test("DAMM v2 states one range: a range narrower than a quarter counts for less, one that ends at the price for nothing", () => {
  const { s, d } = real("met"); near(evenLiquidity(s), s.liquidity); const w: Shape = { liquidity: 1e9, root: 1, from: 1 / 1.0025, to: 1.0025 }, l = evenLiquidity(w); assert.ok(l > 0 && l < 0.03 * 1e9, `${l}`); assert.equal(evenLiquidity({ liquidity: 1e9, root: 1, from: 1, to: 2 }), 0); assert.ok(d.length === 1112);
});
test("steps are read once, again after half a minute, soon when money came or went, at once when the price leaves what was read; new money does not count before its steps are known, money that went at once", () => {
  const { r, d, s } = real("pyth"), k = new Ticks(), keys = Object.keys(r.ticks), data = Object.values(r.ticks).map((x) => (x ? un(x) : null)); void d;
  assert.deepEqual(k.wants(r.dex, r.pool, s, 0), { keys, must: true }); assert.equal(k.sides(r.dex, r.pool, s, 0), undefined);
  k.put(r.dex, r.pool, s, keys, data.map((x, i) => (i ? x : undefined)), 0); assert.equal(k.sides(r.dex, r.pool, s, 0), undefined, "one did not answer");
  k.put(r.dex, r.pool, s, keys, data, 0); const all = k.sides(r.dex, r.pool, s, 1)!; near(all[1], sidesOf(s, real("pyth").ticks)[1]); assert.equal(k.wants(r.dex, r.pool, s, TICKS_AGAIN_MS - 1).keys.length, 0); assert.deepEqual(k.wants(r.dex, r.pool, s, TICKS_AGAIN_MS + 1), { keys, must: false });
  const more = { ...s, liquidity: s.liquidity * 5 }, less = { ...s, liquidity: s.liquidity / 5 }; near(k.sides(r.dex, r.pool, more, 1)![1], all[1]); assert.ok(k.sides(r.dex, r.pool, less, 1)![1] <= all[1] / 5 + 1); assert.equal(k.wants(r.dex, r.pool, more, TICKS_SOON_MS - 1).keys.length, 0); assert.equal(k.wants(r.dex, r.pool, more, TICKS_SOON_MS + 1).keys.length, keys.length);
  assert.equal(k.wants(r.dex, r.pool, { ...s, root: s.root * 2 }, 1).must, true); assert.equal(k.sides(r.dex, r.pool, { ...s, root: s.root * 2 }, 1), undefined); assert.equal(k.sides(r.dex, r.pool, s, TICKS_MOST_MS + 1), undefined);
  k.forget(new Set()); assert.equal(k.sides(r.dex, r.pool, s, 1), undefined);
});

/** a mainnet of one real pool, and a reader that asks for it as a user's token does */
function reader(n: string, change: (m: Map<string, AccountInfo<Buffer> | null>) => void = () => {}, fail: (keys: string[]) => boolean = () => false) {
  const { r, d } = real(n), v = DEXES[r.dex as never as "orca-whirlpool"].view(d), info = (data: Buffer, owner: string) => ({ data, owner: new PublicKey(owner), lamports: 1, executable: false }), program = DEXES[r.dex as "orca-whirlpool"].program;
  const vault = (mint: string, amount: string) => { const b = Buffer.alloc(165); new PublicKey(mint).toBuffer().copy(b); b.writeBigUInt64LE(BigInt(amount), 64); return info(b, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"); };
  const m = new Map<string, AccountInfo<Buffer> | null>([[r.pool, info(d, program)], [v.vaultA, vault(v.mintA, r.vaults[0])], [v.vaultB, vault(v.mintB, r.vaults[1])], ...Object.entries(r.ticks).map(([k, x]): [string, AccountInfo<Buffer> | null] => [k, x ? info(un(x), program) : null])]); change(m);
  const asked: string[][] = [], c = { getMultipleAccountsInfo: async (ks: PublicKey[]) => { const k = ks.map((y) => y.toBase58()); asked.push(k); if (fail(k)) throw new Error("no"); return k.map((y) => m.get(y) ?? null); } };
  const quoteB = v.mintB === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" || v.mintB.startsWith("So111"), leg = { dex: r.dex, pool: r.pool, baseMint: quoteB ? v.mintA : v.mintB, quoteMint: quoteB ? v.mintB : v.mintA, baseDecimals: (quoteB ? v.decA : v.decB) ?? 6, quoteDecimals: (quoteB ? v.decB : v.decA) ?? 6 } as PoolLeg;
  let t = 0; const p = new PoolReader(c, () => t); return { p, leg, asked, round: async (at: number) => { t = at; return (await p.sample([leg], new Set([legKey(leg)]))).get(legKey(leg)); }, r };
}
test("the reader of the robots and of the orders feed: CASHCAT's quote side is $3,809 and not $21,450; the steps cost one call in half a minute", async () => {
  const x = reader("cashcat"); assert.equal(await x.round(0), null); near(x.p.quoteReserve(x.leg)!, 3_809.185, 1e-4);
  const n = x.asked.length; for (let t = 1; t <= 9; t++) assert.equal(await x.round(t * 3_000), null); assert.equal(x.asked.length, n + 9, "none of them for the steps"); await x.round(31_000); assert.equal(x.asked.length, n + 11);
});
test("the steps cannot be read: the pool is unread, not empty and not full; someone who sends a coin to the address of an account that is not there yet stops nothing", async () => {
  const keys = new Set(Object.keys(real("cashcat").r.ticks)); let bad = true; const x = reader("cashcat", undefined, (k) => bad && k.some((y) => keys.has(y)));
  assert.match(String(await x.round(0)), /not read this round/); assert.equal(x.p.quoteReserve(x.leg), undefined); bad = false; assert.equal(await x.round(3_000), null); bad = true; assert.equal(await x.round(40_000), null, "known steps stand for some minutes"); assert.match(String(await x.round(400_000)), /not read/);
  const gone = Object.entries(real("nopal").r.ticks).find(([, v]) => v === null)![0], y = reader("nopal", (m) => m.set(gone, { data: Buffer.alloc(0), owner: PublicKey.default, lamports: 1, executable: false })); assert.equal(await y.round(0), null); assert.ok(y.p.quoteReserve(y.leg)! > 20_000);
});
void WHIRLPOOL_PROGRAM; void Keypair;
