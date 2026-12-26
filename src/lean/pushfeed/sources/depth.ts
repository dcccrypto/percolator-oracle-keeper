/**
 * What really lies at the price of a concentrated pool (Orca Whirlpool, Raydium CLMM, Meteora DAMM v2). One rule for the price robots, the orders feed and the create page of the app
 * (app/lib/feeds: the same function): what one takes, the others must not refuse.
 *
 * A pool states the liquidity of the one price step it stands in. $20 in a step of 0.08 % states as much as $20,000 over all prices, and its vaults also hold what lies far away. So the steps are read
 * (`tick arrays`, accounts of their own), and the pool counts as the largest ordinary pool (x * y = k) that is nowhere harder to push, up or down, as far as BAND: liquidity = the least mean over
 * every distance up to there. And never for more than what the vaults hold, on either side: a pool without the token is swept for what little of it there is.
 */
import { PublicKey } from "@solana/web3.js";

/** a quarter up, and as many steps down */
export const BAND = 1.25;
const STEP = 1.0001, BAND_STEPS = Math.ceil(Math.log(BAND) / Math.log(STEP));
const WP_FIXED = Buffer.from([69, 97, 189, 190, 110, 7, 66, 187]), WP_DYNAMIC = Buffer.from([17, 216, 246, 142, 225, 199, 218, 56]), RAY_ARRAY = Buffer.from([192, 155, 85, 205, 49, 249, 129, 42]);
const WP_TICKS = 88, RAY_TICKS = 60;

/** where the liquidity of a pool changes: the step and by how much, going up */
export type Tick = readonly [at: number, net: number];
/** what of a pool's account says where its liquidity lies. `every` = its steps lie this far apart, in accounts of their own; `from`, `to` (roots of the raw price): all of it lies between these two */
export interface Shape { liquidity: number; /** root of the raw price */ root: number; now?: number; every?: number; from?: number; to?: number }

const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) | (b.readBigUInt64LE(o + 8) << 64n), i128 = (b: Buffer, o: number) => BigInt.asIntN(128, u128(b, o)), q64 = (b: Buffer, o: number) => Number(u128(b, o)) / 2 ** 64;
/** undefined = its vaults are all at its price (or it is of a kind that is not read, see pool.ts) */
export function shapeOf(dex: string, d: Buffer): Shape | undefined {
  if (dex === "orca-whirlpool") return { liquidity: Number(u128(d, 49)), root: q64(d, 65), now: d.readInt32LE(81), every: d.readUInt16LE(41) };
  if (dex === "raydium-clmm") return { liquidity: Number(u128(d, 237)), root: q64(d, 253), now: d.readInt32LE(269), every: d.readUInt16LE(235) };
  if (dex === "meteora-damm-v2") return { liquidity: Number(u128(d, 360) >> 64n), root: q64(d, 456), from: q64(d, 424), to: q64(d, 440) || Infinity };
  return undefined;
}
/** the numbers of the first and the last account that hold steps within BAND of the price, counted in accounts from step 0 */
function rangeOf(dex: string, s: Shape): [number, number] | undefined {
  const at = Math.round((2 * Math.log(s.root)) / Math.log(STEP)), span = (s.every ?? 0) * (dex === "orca-whirlpool" ? WP_TICKS : RAY_TICKS);
  return span && Number.isFinite(at) ? [Math.floor((at - BAND_STEPS) / span), Math.floor((at + BAND_STEPS) / span)] : undefined;
}
/** the accounts that hold the steps within BAND of the price */
export function tickAccounts(dex: string, pool: string, s: Shape): string[] {
  const r = rangeOf(dex, s), wp = dex === "orca-whirlpool"; if (!r) return [];
  const span = s.every! * (wp ? WP_TICKS : RAY_TICKS), out: string[] = [], key = new PublicKey(pool).toBuffer(), program = new PublicKey(wp ? "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc" : "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
  for (let i = r[0]; i <= r[1]; i++) { const n = Buffer.alloc(4); n.writeInt32BE(i * span); out.push(PublicKey.findProgramAddressSync([Buffer.from("tick_array"), key, wp ? Buffer.from(String(i * span)) : n], program)[0].toBase58()); }
  return out;
}
/** the steps in one such account; an account that is not there holds none */
export function ticksOf(d: Buffer, every: number): Tick[] {
  const kind = d.subarray(0, 8), out: Tick[] = [];
  if (kind.equals(WP_FIXED) && d.length === 9_988) { const from = d.readInt32LE(8); for (let i = 0; i < WP_TICKS; i++) { const o = 12 + 113 * i; if (d[o]) out.push([from + i * every, Number(i128(d, o + 1))]); } return out; }
  if (kind.equals(WP_DYNAMIC) && d.length >= 148) { const from = d.readInt32LE(8); let o = 60; for (let i = 0; i < WP_TICKS; i++) { if (d[o] === 0) { o++; continue; } if (d[o] !== 1) throw new Error("a tick array that cannot be read"); out.push([from + i * every, Number(i128(d, o + 1))]); o += 113; } return out; }
  if (kind.equals(RAY_ARRAY) && d.length === 10_240) { for (let i = 0; i < RAY_TICKS; i++) { const o = 44 + 168 * i; if (u128(d, o + 20) !== 0n) out.push([d.readInt32LE(o), Number(i128(d, o + 4))]); } return out; }
  throw new Error("a tick array of an unknown kind");
}
/** the liquidity of the ordinary pool that this one is as good as (see above) */
export function evenLiquidity(s: Shape, ticks: readonly Tick[] = []): number {
  if (!(s.liquidity > 0 && s.root > 0)) return 0;
  const rootAt = (t: number) => STEP ** (t / 2), here = s.now ?? 0, far = Math.sqrt(BAND); let least = s.liquidity;
  const walk = (steps: Tick[], end: number, way: 1 | -1, width: (a: number, b: number) => number, stop?: number) => {
    let l = s.liquidity, at = s.root, sum = 0; const mean = (to: number) => { sum += l * width(at, to); at = to; const w = width(s.root, to); if (w > 0) least = Math.min(least, sum / w); };
    for (const [t, net] of steps) { const r = rootAt(t); if (way * (end - r) <= 0) break; if (way * (r - at) > 0) mean(r); l = Math.max(0, l + way * net); }
    if (stop !== undefined && way * (end - stop) > 0) { if (way * (stop - at) > 0) mean(stop); l = 0; }
    mean(end);
  };
  // what is paid for the way down is the quote of the step, what is bought on the way up is the token: each is even in its own measure
  walk(ticks.filter(([t]) => t <= here).sort((a, b) => b[0] - a[0]), s.root / far, -1, (a, b) => a - b, s.from);
  walk(ticks.filter(([t]) => t > here).sort((a, b) => a[0] - b[0]), s.root * far, 1, (a, b) => 1 / a - 1 / b, s.to);
  return least;
}
/** of each token as many atoms as count, [A, B]; the vaults' own balances are the most */
export function sidesOf(s: Shape, ticks: readonly Tick[] = []): [number, number] { const l = evenLiquidity(s, ticks); return s.root > 0 ? [l / s.root, l * s.root] : [0, 0]; }

/** steps are read again after this; known steps are used for so long at most; and when the liquidity changed though no known step was passed, somebody put money in or took it out: again after a moment */
export const TICKS_AGAIN_MS = 30_000, TICKS_MOST_MS = 300_000, TICKS_SOON_MS = 5_000;
interface Known { t: number; range: [number, number]; keys: string[]; ticks: Tick[]; liquidity: number; now: number }
/** The steps of each pool, as read last: an account of them has up to 10 KB, and they change far less often than the price. Readers of the same pools can share one */
export class Ticks {
  private m = new Map<string, Known>();
  /** `must`: without these the depth is not known. Else they are only due. No keys: nothing to read */
  wants(dex: string, pool: string, s: Shape, t: number): { keys: string[]; must: boolean } {
    const r = rangeOf(dex, s); if (!r) return { keys: [], must: false };
    const k = this.m.get(pool), same = k && k.range[0] <= r[0] && k.range[1] >= r[1], must = !same || t - k.t > TICKS_MOST_MS, moved = same && Math.abs(this.expected(k, s) - s.liquidity) > 1e-6 * s.liquidity;
    return must || t - k!.t > (moved ? TICKS_SOON_MS : TICKS_AGAIN_MS) ? { keys: same && k.range[0] === r[0] && k.range[1] === r[1] ? k.keys : tickAccounts(dex, pool, s), must } : { keys: [], must: false };
  }
  /** what was read of them, null = no such account; undefined = no answer: then nothing is known anew */
  put(dex: string, pool: string, s: Shape, keys: string[], got: (Buffer | null | undefined)[], t: number): void {
    const range = rangeOf(dex, s); if (!range || got.length !== keys.length || got.some((d) => d === undefined)) return;
    this.m.set(pool, { t, range, keys, ticks: got.flatMap((d) => (d ? ticksOf(d, s.every!) : [])), liquidity: s.liquidity, now: s.now! });
  }
  /** the liquidity that there would be now, had nobody put any in or taken any out since */
  private expected(k: Known, s: Shape): number { let l = k.liquidity; const up = s.now! > k.now, [a, b] = up ? [k.now, s.now!] : [s.now!, k.now]; for (const [t, net] of k.ticks) if (t > a && t <= b) l += up ? net : -net; return Math.max(0, l); }
  /** as `sidesOf`; undefined = the steps are not known. Money that came since the steps were read does not count until its steps are read; money that went counts at once */
  sides(dex: string, pool: string, s: Shape, t: number): [number, number] | undefined {
    if (!s.every) return sidesOf(s);
    const k = this.m.get(pool), r = rangeOf(dex, s); if (!k || !r || k.range[0] > r[0] || k.range[1] < r[1] || t - k.t > TICKS_MOST_MS) return undefined;
    return sidesOf({ ...s, liquidity: Math.min(s.liquidity, this.expected(k, s)) }, k.ticks);
  }
  forget(pools: ReadonlySet<string>): void { for (const p of [...this.m.keys()]) if (!pools.has(p)) this.m.delete(p); }
}
