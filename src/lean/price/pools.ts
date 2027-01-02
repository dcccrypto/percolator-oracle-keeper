/**
 * What a picture (nodes.ts) says about a token: its price, what lies at that price and the lowest fee. Raydium AMM v4 / CPMM / CLMM, PumpSwap, Orca Whirlpool, Meteora DAMM v2. No memory and no guess: an account that
 * is not in the picture or does not read as it should means that the picture says nothing. Layouts verified against mainnet accounts (__fixtures__).
 */
import { PublicKey } from "@solana/web3.js";
import type { PoolLeg } from "../pushfeed/policy.ts";
import type { Account } from "./nodes.ts";

export interface MarketCfg { id: string; pools: PoolLeg[]; /** SOL in USD, for pools against SOL */ quote?: PoolLeg; maxSpreadBps: number; dexVol24hUsd: number }

export const PROGRAMS: Record<string, string> = {
  "raydium-amm-v4": "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", "raydium-cpmm": "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "raydium-clmm": "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  pumpswap: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "orca-whirlpool": "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", "meteora-damm-v2": "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
};
const key = (s: string) => new PublicKey(s);
/** the chain's clock: slot at 0, unix seconds at 32 */
const CLOCK = "SysvarC1ock11111111111111111111111111111111", SYSVAR = "Sysvar1111111111111111111111111111111111111";
/** PumpSwap's one switch for all its pools */
const PUMP_GLOBAL = PublicKey.findProgramAddressSync([Buffer.from("global_config")], key(PROGRAMS.pumpswap!))[0].toBase58();
const SOL = "So11111111111111111111111111111111111111112";
const disc = (...b: number[]) => Buffer.from(b), STATE = disc(247, 237, 227, 245, 215, 195, 222, 70), POOL = disc(241, 154, 109, 4, 17, 177, 109, 188), WHIRL = disc(63, 149, 209, 12, 225, 128, 99, 9), GLOBAL = disc(149, 8, 156, 202, 160, 252, 176, 217), ORACLE = disc(139, 194, 131, 179, 140, 179, 229, 244);
const pk = (b: Buffer, o: number) => new PublicKey(b.subarray(o, o + 32)).toBase58(), u64 = (b: Buffer, o: number) => b.readBigUInt64LE(o), u128 = (b: Buffer, o: number) => u64(b, o) | (u64(b, o + 8) << 64n), q64 = (b: Buffer, o: number) => Number(u128(b, o)) / 2 ** 64;

/** the picture lacks an account that nobody could know of before (a vault, a step, a fee): ask again, with it */
export class More extends Error {}
class No extends Error {}
const no = (why: string): never => { throw new No(why); };

/** a pool's account, whatever its kind. A = its first token */
interface View {
  a: string; b: string; va: string; vb: string; decA?: number; decB?: number; off: boolean;
  /** in the vaults, but not the pool's */ takeA: bigint; takeB: bigint; /** priced, but not in the vault (PumpSwap, signed) */ virtualB: bigint;
  /** the kinds that state a price */ curve?: Curve;
  /** hundredths of a basis point; or the account that states it, and where */ fee: number | { at: string; read: (d: Buffer) => number };
  /** the pool's program lets a swap through from this slot or this time of the chain's clock on */ from?: Start;
  /** Orca with an adaptive fee: `from` is stated by the pool's oracle account */ oracle?: boolean;
}
type Start = { slot: bigint } | { time: bigint };
/** `after`: swaps from the second after this one. 0 = from the start */
const timed = (t: bigint, after = 0n): { from?: Start } => (t === 0n ? {} : { from: { time: t + after } });
/** `root` = root of B atoms per A atom; `every` = the steps lie this far apart, in accounts of their own; `from`, `to`: all of the liquidity is between these two roots */
export interface Curve { liquidity: number; root: number; now: number; every?: number; from?: number; to?: number }

const is = (d: Buffer, len: number | number[], what?: Buffer) => { if (!([] as number[]).concat(len).includes(d.length) || (what && !d.subarray(0, 8).equals(what))) no("not such a pool"); };
const plain = { takeA: 0n, takeB: 0n, virtualB: 0n, off: false };
/**
 * DAMM v2: the least that the pool can ever take. Its fee may begin high and fall with time or with the price (kinds 0 and 3: by the same amount each step, 1 and 4: by the same part); the last step is known from the start, and
 * what comes on top when the price moves fast does not count. Kind 2 takes the first fee always (MeteoraAg/damm-v2-sdk 38d953af, src/math/poolFees/baseFee: getMinFeeNumerator). A kind that is not known counts as none.
 */
export function leastFee(d: Buffer): number {
  const first = Number(u64(d, 8)) / 1e3, kind = d[16]!, steps = d.readUInt16LE(22), cut = Number(u64(d, 32));
  return kind === 2 ? first : kind === 0 || kind === 3 ? Math.max(0, first - (steps * cut) / 1e3) : kind === 1 || kind === 4 ? first * Math.max(0, 1 - cut / 1e4) ** steps : 0;
}
const VIEWS: Record<string, (d: Buffer) => View> = {
  // status 6 (swaps only): in the others a part of the money lies in an order book
  "raydium-amm-v4": (d) => { is(d, 752); return { ...plain, off: u64(d, 0) !== 6n, decA: Number(u64(d, 32)), decB: Number(u64(d, 40)), takeA: u64(d, 192), takeB: u64(d, 200), va: pk(d, 336), vb: pk(d, 368), a: pk(d, 400), b: pk(d, 432), fee: (1e6 * Number(u64(d, 176))) / Number(u64(d, 184)) }; },
  "raydium-cpmm": (d) => { is(d, 637, STATE); return { ...plain, va: pk(d, 72), vb: pk(d, 104), a: pk(d, 168), b: pk(d, 200), off: !!(d[329]! & 4), decA: d[331]!, decB: d[332]!, takeA: u64(d, 341) + u64(d, 357) + u64(d, 397), takeB: u64(d, 349) + u64(d, 365) + u64(d, 405), fee: { at: pk(d, 8), read: (c) => Number(u64(c, 12)) }, ...timed(u64(d, 373)) }; },
  "raydium-clmm": (d) => { is(d, 1544, STATE); return { ...plain, a: pk(d, 73), b: pk(d, 105), va: pk(d, 137), vb: pk(d, 169), decA: d[233]!, decB: d[234]!, off: !!(d[389]! & 16), curve: { liquidity: Number(u128(d, 237)), root: q64(d, 253), now: d.readInt32LE(269), every: d.readUInt16LE(235) }, fee: { at: pk(d, 9), read: (c) => c.readUInt32LE(47) }, ...timed(u64(d, 1080), 1n) }; },
  "orca-whirlpool": (d) => { is(d, 653, WHIRL); return { ...plain, a: pk(d, 101), va: pk(d, 133), b: pk(d, 181), vb: pk(d, 213), curve: { liquidity: Number(u128(d, 49)), root: q64(d, 65), now: d.readInt32LE(81), every: d.readUInt16LE(41) }, fee: d.readUInt16LE(45), oracle: d.readUInt16LE(43) !== d.readUInt16LE(41) }; },
  pumpswap: (d) => { is(d, [211, 243, 300, 301], POOL); return { ...plain, a: pk(d, 43), b: pk(d, 75), va: pk(d, 139), vb: pk(d, 171), virtualB: d.length >= 261 ? BigInt.asIntN(128, u128(d, 245)) : 0n, fee: 2_500 }; },
  "meteora-damm-v2": (d) => { is(d, 1112, POOL); if (d[484]! > 1) no("a kind whose price is not known"); const point = u64(d, 472); if (point !== 0n && d[480]! > 1) no("a kind of start that is not known"); return { ...plain, a: pk(d, 168), b: pk(d, 200), va: pk(d, 232), vb: pk(d, 264), off: d[481] !== 0, curve: { liquidity: Number(u128(d, 360) >> 64n), root: q64(d, 456), now: 0, from: q64(d, 424), to: q64(d, 440) || Infinity }, fee: leastFee(d), ...(d[480] === 0 && point !== 0n ? { from: { slot: point } } : timed(point)) }; },
};

/** Which accounts to ask one node for: learnt from what that node itself said last. A wrong word costs only its own next picture */
export class Plan {
  /** `now`: our own clock, only to leave out the chain's for a start that is long past */
  constructor(private now: () => number = Date.now) {}
  /** Orca pools whose oracle this node showed a start long past, and when: the program writes it once, so it is asked for again only now and then */
  private seen = new Map<string, number>();
  longPast(s: Start): boolean { return "time" in s && s.time < BigInt(Math.floor(this.now() / 1000) - LONG_PAST_S); }
  /** `from`: what this node's picture says of the oracle's start */
  oracleSaid(pool: string, from: Start): void { if (this.longPast(from)) this.seen.set(pool, this.now()); else this.seen.delete(pool); }
  /** what has to be read to know whether the pool takes swaps yet; nothing for a pool without such a start, and for one that began more than a day ago */
  gate(pool: string, v: View): string[] {
    if (v.oracle) { const t = this.seen.get(pool); return t !== undefined && this.now() - t < ASK_AGAIN_MS ? [] : [oracleOf(pool), CLOCK]; }
    return v.from && !this.longPast(v.from) ? [CLOCK] : [];
  }
  private of = new Map<string, { vaults: [string, string]; fee?: string; steps: string[]; gate: string[]; fine: boolean }>();
  /** the pools that had no price in what this node said last, and why (in our own words): for the alarm, no price depends on it */
  readonly mute = new Map<string, string>();
  learn(pool: string, v: View): boolean {
    const old = this.of.get(pool), fee = typeof v.fee === "object" ? v.fee.at : undefined, steps = v.curve?.every ? stepAccounts(pool, v) : [], gate = this.gate(pool, v);
    if (old && old.vaults[0] === v.va && old.vaults[1] === v.vb && old.fee === fee && old.gate.join() === gate.join() && steps.every((k) => old.steps.includes(k))) return false;
    this.of.set(pool, { vaults: [v.va, v.vb], ...(fee ? { fee } : {}), steps, gate, fine: !!v.oracle || (!!v.curve?.every && (2 * BAND_STEPS) / spanOf(v) > FINE) }); return true;
  }
  /** does it take more than a pool of its kind: steps so fine that its depth takes many accounts, or an oracle account beside it? undefined = not seen yet */
  fine(pool: string): boolean | undefined { return this.of.get(pool)?.fine; }
  /** `deep`: with all that says how much lies there */
  keys(m: MarketCfg, deep = false): string[] {
    const out = new Set<string>(); for (const l of legs(m)) { out.add(l.pool); const p = this.of.get(l.pool); if (l.dex === "pumpswap") out.add(PUMP_GLOBAL); p?.gate.forEach((k) => out.add(k)); if (p && (deep || !curved(l.dex))) p.vaults.forEach((k) => out.add(k)); if (p && deep && l !== m.quote) { if (p.fee) out.add(p.fee); p.steps.forEach((k) => out.add(k)); } }
    return [...out];
  }
}
const curved = (dex: string) => dex === "raydium-clmm" || dex === "orca-whirlpool" || dex === "meteora-damm-v2";
/** (a step never changes, so this does not either) */
const FINE = 12;
/** the accounts that a look at this token needs at most (and three for a pool with fine steps: its depth, read once a minute, takes 14 to 80; three too for an Orca pool with an adaptive fee), without the three that all tokens share (SHARED: what SOL costs, PumpSwap's switch, the chain's clock); a feed names three pools at most, so none needs more than DEAREST */
export const accountsOf = (m: Pick<MarketCfg, "pools">, fine: (pool: string) => boolean = () => false): number => m.pools.reduce((n, l) => n + (curved(l.dex) && !fine(l.pool) ? 1 : 3), 0);
export const SHARED = 3, DEAREST = 9;
/** all that a price of this market is read from: its pools, and what SOL costs when one of them is in SOL */
export const legs = (m: MarketCfg): PoolLeg[] => [...m.pools, ...(m.quote && m.pools.some((p) => p.quoteMint === SOL) ? [m.quote] : [])];

export type At = ReadonlyMap<string, Account | null>;
/** `dead`: the picture is whole, and shows that nobody can trade in this pool now: it is closed, not open yet, empty, frozen or without liquidity at its price. That is no fault of the picture (`No`) */
/** a concentrated pool with nothing at its price: a swap can do that, and the next one can undo it */
export const SWEPT = "nothing at its price";
interface Pool { px: number; base: number; quote: number; fee: number; dead?: string }
/** (the chain's clock and ours are seconds apart; a start in slots cannot be compared with ours) */
const LONG_PAST_S = 86_400, ASK_AGAIN_MS = 600_000;
const oracles = new Map<string, string>();
function oracleOf(pool: string): string { let a = oracles.get(pool); if (!a) { if (oracles.size > 20_000) oracles.clear(); oracles.set(pool, (a = PublicKey.findProgramAddressSync([Buffer.from("oracle"), key(pool).toBuffer()], key(PROGRAMS["orca-whirlpool"]!))[0].toBase58())); } return a; }
/** one pool: quote per base, and with `deep` how many whole quote and base tokens lie within a quarter of it, and its fee */
function readPool(l: PoolLeg, at: At, plan: Plan, deep: boolean): Pool {
  const get = (k: string, owner?: string): Buffer => { const a = at.get(k); if (a === undefined) throw new More(); if (!a || (owner && a.owner !== owner)) return no("not there"); return a.data; };
  const program = PROGRAMS[l.dex] ?? no("unknown kind"), v = VIEWS[l.dex]!(get(l.pool, program)), fresh = plan.learn(l.pool, v), first = v.a === l.baseMint && v.b === l.quoteMint;
  if (!first && !(v.b === l.baseMint && v.a === l.quoteMint)) no("other tokens");
  const decA = first ? l.baseDecimals : l.quoteDecimals, decB = first ? l.quoteDecimals : l.baseDecimals; if ((v.decA ?? decA) !== decA || (v.decB ?? decB) !== decB) no("other decimals");
  const fee = () => (!deep ? 0 : typeof v.fee === "number" ? v.fee : v.fee.read(get(v.fee.at, program))), dead = (why: string): Pool => ({ px: 0, base: 0, quote: 0, fee: fee(), dead: why }); if (v.off) return dead("closed");
  if (l.dex === "pumpswap") { const g = get(PUMP_GLOBAL, program); if (g.length < 57 || !g.subarray(0, 8).equals(GLOBAL)) no("no switch"); if (g[56]! & 0b11000) return dead("closed"); }
  // by the chain's own clock, in the same picture: that is what the pool's program asks
  if (plan.gate(l.pool, v).length) {
    let from = v.from;
    if (v.oracle) { const o = get(oracleOf(l.pool), program); if (o.length < 48 || !o.subarray(0, 8).equals(ORACLE) || pk(o, 8) !== l.pool) no("not its oracle"); from = { time: u64(o, 40) }; plan.oracleSaid(l.pool, from); }
    const c = get(CLOCK, SYSVAR); if (c.length < 40) no("no clock");
    if (from && ("slot" in from ? u64(c, 0) < from.slot : c.readBigInt64LE(32) < from.time)) return dead("not open yet");
  }
  let frozen = false;
  const vault = (k: string, mint: string, take: bigint) => { const d = get(k); if (d.length < 72 || pk(d, 0) !== mint) no("not its vault"); if (d[108] === 2) frozen = true; return Number(u64(d, 64) - take); };
  let a = 0, b = 0, raw: number; const c = v.curve;
  if (!c || deep) { a = vault(v.va, v.a, v.takeA); b = vault(v.vb, v.b, v.takeB); if (frozen) return dead("frozen"); }
  if (c) { if (!(c.root > 0)) no("no price"); if (!(c.liquidity > 0)) return dead(SWEPT); raw = c.root ** 2; } else { if (a < 0 || b < 0) no("not its sums"); if (!(a > 0 && b + Number(v.virtualB) > 0)) return dead("empty"); raw = (b + Number(v.virtualB)) / a; }
  if (deep && fresh && c?.every) throw new More();
  if (deep && c) { const ticks = c.every ? stepAccounts(l.pool, v).flatMap((k) => { const s = at.get(k); if (s === undefined) throw new More(); return s && s.owner === program ? ticksOf(s.data, c.every!) : []; }) : [], even = evenLiquidity(c, ticks); a = Math.min(a, even / c.root); b = Math.min(b, even * c.root); }
  const bPerA = raw * 10 ** (decA - decB), px = first ? bPerA : 1 / bPerA; if (!(px > 0 && Number.isFinite(px))) no("no price");
  return { px, base: (first ? a : b) / 10 ** l.baseDecimals, quote: (first ? b : a) / 10 ** l.quoteDecimals, fee: fee() };
}

export interface Says { /** USD of one token; undefined = there is none now (two pools that do not agree) */ px?: number; /** both sides, USD, of the pools that have to be moved to move the price: the smallest ones, one more than half of them (one of one, both of two, two of three) */ depth: number; /** the part that this is of what lies in all of them; 0 with three pools (no volume counts for them), and when one of them is dead */ share: number; /** the lowest fee, bp */ feeBp: number }
/** what one picture says of a market; undefined = nothing. Throws More when it has to be asked again */
export function says(m: MarketCfg, at: At, plan: Plan, deep = false): Says | undefined {
  try {
    let more: More | undefined, bad = false;
    // every one is looked at, also when one before it gives no price: else what was said of the others stays as it was
    const read = (l: PoolLeg, steps: boolean): Pool | undefined => { try { const p = readPool(l, at, plan, steps); if (p.dead) plan.mute.set(l.pool, p.dead); else plan.mute.delete(l.pool); return p; } catch (e) { if (e instanceof More) more = e; else if (e instanceof No) { bad = true; plan.mute.set(l.pool, e.message); } else throw e; return undefined; } };
    const needsSol = legs(m).includes(m.quote!), sol = needsSol ? read(m.quote!, false) : undefined, usd = sol ? sol.px : 1;
    const all = m.pools.flatMap((l) => { const p = read(l, deep), q = l.quoteMint === SOL ? usd : 1; return p ? [{ ...p, px: p.px * q, usd: q }] : []; }); if (more) throw more; if (bad || sol?.dead) return undefined;
    // a dead pool has no vote. But one pool never speaks for a feed of two or three: whoever empties the deep one, or pushes it past its last step, would set the price with a small one, against positions that both let be opened
    const live = all.filter((p) => !p.dead), alive = live.length === all.length; if (!alive && live.length < 2) return undefined;
    const px = one(live.map((p) => p.px), m.maxSpreadBps);
    // the smaller side twice: a pool without one of the two is swept for what little of it there is
    const deeps = all.map((p) => 2 * Math.max(0, Math.min(p.base * p.px, p.quote * p.usd))).sort((x, y) => x - y), sum = (l: number[]) => l.reduce((n, x) => n + x, 0), depth = sum(deeps.slice(0, Math.floor(deeps.length / 2) + 1)), whole = sum(deeps);
    // no room grows because a pool died: it counts as $0 with the fee that it had, and what was traded in it today cannot be told from the rest, so no volume counts. Nor with three pools: the room is what the two smaller give, and the deepest may be emptied
    return { ...(px === undefined ? {} : { px }), depth, share: whole > 0 && alive && all.length < 3 ? depth / whole : 0, feeBp: Math.min(...all.map((p) => p.fee)) / 100 };
  } catch (e) { if (e instanceof More) throw e; return undefined; }
}
/** one pool: its price; two: their mean, when they agree; three or more: the middle one */
export function one(px: number[], spreadBps: number): number | undefined {
  const s = [...px].sort((a, b) => a - b), n = s.length; if (n === 0) return undefined; if (n % 2) return s[(n - 1) / 2];
  const lo = s[n / 2 - 1]!, hi = s[n / 2]!, mid = (lo + hi) / 2; return (hi - lo) * 10_000 <= spreadBps * mid ? mid : undefined;
}

/**
 * How much really lies at the price of a pool with steps. It states the liquidity of the one step it stands in: $20 there state as much as $20,000 over all prices. So the steps are read, and the pool counts as the
 * largest ordinary pool (x * y = k) that is nowhere harder to push, up or down, as far as BAND.
 */
export const BAND = 1.25;
const STEP = 1.0001, BAND_STEPS = Math.ceil(Math.log(BAND) / Math.log(STEP)), WHIRL_TICKS = 88, RAY_TICKS = 60;
const WHIRL_FIXED = disc(69, 97, 189, 190, 110, 7, 66, 187), WHIRL_DYNAMIC = disc(17, 216, 246, 142, 225, 199, 218, 56), RAY_STEPS = disc(192, 155, 85, 205, 49, 249, 129, 42);
export type Tick = readonly [at: number, net: number];
/** so many ticks lie in one account */
const spanOf = (v: View): number => v.curve!.every! * (typeof v.fee === "object" ? RAY_TICKS : WHIRL_TICKS);
function stepAccounts(pool: string, v: View): string[] {
  const c = v.curve!, ray = typeof v.fee === "object", span = spanOf(v), at = Math.round((2 * Math.log(c.root)) / Math.log(STEP)), out: string[] = [], program = key(PROGRAMS[ray ? "raydium-clmm" : "orca-whirlpool"]!); if (!span || !Number.isFinite(at)) return no("no steps");
  for (let i = Math.floor((at - BAND_STEPS) / span); i <= Math.floor((at + BAND_STEPS) / span); i++) { const n = Buffer.alloc(4); n.writeInt32BE(i * span); out.push(address(pool, ray ? n : Buffer.from(String(i * span)), program)); }
  return out;
}
const known = new Map<string, string>();
/** (an address takes 0.1 ms to work out and never changes) */
function address(pool: string, n: Buffer, program: PublicKey): string { const id = `${pool}${n.toString("hex")}`; let a = known.get(id); if (!a) { if (known.size > 20_000) known.clear(); known.set(id, (a = PublicKey.findProgramAddressSync([Buffer.from("tick_array"), key(pool).toBuffer(), n], program)[0].toBase58())); } return a; }
function ticksOf(d: Buffer, every: number): Tick[] {
  const kind = d.subarray(0, 8), out: Tick[] = [], net = (o: number) => Number(BigInt.asIntN(128, u128(d, o)));
  if (kind.equals(WHIRL_FIXED) && d.length === 9_988) { const from = d.readInt32LE(8); for (let i = 0; i < WHIRL_TICKS; i++) { const o = 12 + 113 * i; if (d[o]) out.push([from + i * every, net(o + 1)]); } return out; }
  if (kind.equals(WHIRL_DYNAMIC) && d.length >= 148) { const from = d.readInt32LE(8); let o = 60; for (let i = 0; i < WHIRL_TICKS; i++) { if (d[o] === 0) { o++; continue; } if (d[o] !== 1) no("steps that cannot be read"); out.push([from + i * every, net(o + 1)]); o += 113; } return out; }
  if (kind.equals(RAY_STEPS) && d.length === 10_240) { for (let i = 0; i < RAY_TICKS; i++) { const o = 44 + 168 * i; if (u128(d, o + 20) !== 0n) out.push([d.readInt32LE(o), net(o + 4)]); } return out; }
  return no("steps of an unknown kind");
}
export function evenLiquidity(c: Curve, ticks: readonly Tick[]): number {
  const rootAt = (t: number) => STEP ** (t / 2), far = Math.sqrt(BAND); let least = c.liquidity;
  const walk = (steps: Tick[], end: number, way: 1 | -1, width: (a: number, b: number) => number, stop?: number) => {
    let l = c.liquidity, at = c.root, sum = 0; const mean = (to: number) => { sum += l * width(at, to); at = to; const w = width(c.root, to); if (w > 0) least = Math.min(least, sum / w); };
    for (const [t, net] of steps) { const r = rootAt(t); if (way * (end - r) <= 0) break; if (way * (r - at) > 0) mean(r); l = Math.max(0, l + way * net); }
    if (stop !== undefined && way * (end - stop) > 0) { if (way * (stop - at) > 0) mean(stop); l = 0; }
    mean(end);
  };
  // down, the quote of a step is paid out; up, its token is: each is even in its own measure
  walk(ticks.filter(([t]) => t <= c.now).sort((a, b) => b[0] - a[0]), c.root / far, -1, (a, b) => a - b, c.from);
  walk(ticks.filter(([t]) => t > c.now).sort((a, b) => a[0] - b[0]), c.root * far, 1, (a, b) => 1 / a - 1 / b, c.to);
  return least;
}
