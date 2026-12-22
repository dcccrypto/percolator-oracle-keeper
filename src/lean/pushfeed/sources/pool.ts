/**
 * Own-RPC pool price: a pinned Raydium CPMM or Orca Whirlpool account, read with getMultipleAccountsInfo (READ ONLY: this class has no way to send).
 * Price = quote per base from reserves (CPMM: vault balances minus protocol/fund fees) or sqrtPrice (Whirlpool). An optional `quote` leg converts the
 * quote token to USD through a second pool (e.g. SOL/USDC); without it the pool's quote token is taken as 1 USD (USDC/USDT).
 * Every read is kept as a sample; the value is a TWAP over the last `twapSec` (15-30 s, never longer) of reads, and a window less than half covered
 * (start-up, RPC outage) is refused so a single spot read can never become the price. Layouts verified against mainnet accounts (__fixtures__/pools.json).
 */
import { PublicKey, type AccountInfo, type Commitment } from "@solana/web3.js";
import type { PoolLeg } from "../policy.ts";
import type { Fetcher, RawQuote } from "./types.ts";

export const CPMM_PROGRAM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export const WHIRLPOOL_PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const CPMM_DISC = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]), CPMM_LEN = 637;
const WP_DISC = Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]), WP_LEN = 653;

const pk = (b: Buffer, o: number) => new PublicKey(b.subarray(o, o + 32)).toBase58();

export interface CpmmPool { vault0: string; vault1: string; mint0: string; mint1: string; dec0: number; dec1: number; status: number; fee0: bigint; fee1: bigint }
export function decodeCpmm(data: Buffer): CpmmPool {
  if (data.length !== CPMM_LEN || !data.subarray(0, 8).equals(CPMM_DISC)) throw new Error("not a Raydium CPMM pool account");
  // Anchor discriminator 8, then amm_config, pool_creator, vault0, vault1, lp_mint, mint0, mint1, program0, program1, observation (32 each); packed
  return {
    vault0: pk(data, 72), vault1: pk(data, 104), mint0: pk(data, 168), mint1: pk(data, 200),
    status: data[329]!, dec0: data[331]!, dec1: data[332]!,
    fee0: data.readBigUInt64LE(341) + data.readBigUInt64LE(357), fee1: data.readBigUInt64LE(349) + data.readBigUInt64LE(365),
  };
}
export interface WhirlpoolPool { mintA: string; mintB: string; sqrtPrice: bigint; liquidity: bigint }
export function decodeWhirlpool(data: Buffer): WhirlpoolPool {
  if (data.length !== WP_LEN || !data.subarray(0, 8).equals(WP_DISC)) throw new Error("not an Orca Whirlpool account");
  const u128 = (o: number) => data.readBigUInt64LE(o) | (data.readBigUInt64LE(o + 8) << 64n);
  return { liquidity: u128(49), sqrtPrice: u128(65), mintA: pk(data, 101), mintB: pk(data, 181) };
}
/** token account: mint at 0, amount at 64 */
export function decodeTokenAccount(data: Buffer): { mint: string; amount: bigint } {
  if (data.length < 72) throw new Error("not a token account");
  return { mint: pk(data, 0), amount: data.readBigUInt64LE(64) };
}

/** quote-per-base from the two oriented amounts. */
const orient = (pBperA: number, aIsBase: boolean) => (aIsBase ? pBperA : 1 / pBperA);

export function whirlpoolSpot(p: WhirlpoolPool, leg: PoolLeg): number {
  const aIsBase = p.mintA === leg.baseMint && p.mintB === leg.quoteMint;
  if (!aIsBase && !(p.mintB === leg.baseMint && p.mintA === leg.quoteMint)) throw new Error("whirlpool mints do not match the pinned base/quote");
  if (p.sqrtPrice === 0n) throw new Error("whirlpool has no price");
  const decA = aIsBase ? leg.baseDecimals : leg.quoteDecimals, decB = aIsBase ? leg.quoteDecimals : leg.baseDecimals;
  const s = Number(p.sqrtPrice) / 2 ** 64;
  return orient(s * s * 10 ** (decA - decB), aIsBase);
}
export function cpmmSpot(p: CpmmPool, v0: bigint, v1: bigint, leg: PoolLeg): number {
  const aIsBase = p.mint0 === leg.baseMint && p.mint1 === leg.quoteMint;
  if (!aIsBase && !(p.mint1 === leg.baseMint && p.mint0 === leg.quoteMint)) throw new Error("cpmm mints do not match the pinned base/quote");
  const d0 = aIsBase ? leg.baseDecimals : leg.quoteDecimals, d1 = aIsBase ? leg.quoteDecimals : leg.baseDecimals;
  if (p.dec0 !== (p.mint0 === leg.baseMint ? leg.baseDecimals : leg.quoteDecimals) || p.dec1 !== (p.mint1 === leg.baseMint ? leg.baseDecimals : leg.quoteDecimals)) throw new Error("cpmm decimals differ from the pinned decimals");
  if (p.status & 4) throw new Error("cpmm swaps are disabled");
  const r0 = v0 - p.fee0, r1 = v1 - p.fee1;
  if (r0 <= 0n || r1 <= 0n) throw new Error("cpmm pool has no reserves");
  return orient((Number(r1) / 10 ** d1) / (Number(r0) / 10 ** d0), aIsBase);
}

export interface PoolConn { getMultipleAccountsInfo(keys: PublicKey[], commitment?: Commitment): Promise<(AccountInfo<Buffer> | null)[]> }
export const legKey = (l: PoolLeg) => `${l.dex}:${l.pool}:${l.baseMint}/${l.quoteMint}`;
interface Sample { tMs: number; price: number }

export class PoolReader {
  private samples = new Map<string, Sample[]>();
  private vaults = new Map<string, [string, string]>();
  /** longest window any leg needs (ms); samples older than this (plus the one that covers the window start) are pruned */
  constructor(private conn: PoolConn, private nowMs: () => number = Date.now, private keepMs = 60_000) {}

  /** One round of reads for `legs` (deduplicated by pool); records a sample per leg. Per-leg failures are returned, not thrown; a failed RPC throws. */
  async sample(legs: PoolLeg[]): Promise<Map<string, Error | null>> {
    const uniq = new Map(legs.map((l) => [legKey(l), l]));
    const poolKeys = [...new Set([...uniq.values()].map((l) => l.pool))];
    const vaultKeys = [...uniq.values()].filter((l) => l.dex === "raydium-cpmm" && this.vaults.has(l.pool)).flatMap((l) => this.vaults.get(l.pool)!);
    const keys = [...new Set([...poolKeys, ...vaultKeys])];
    let infos = await this.conn.getMultipleAccountsInfo(keys.map((k) => new PublicKey(k)), "confirmed");
    let at = new Map(keys.map((k, i) => [k, infos[i] ?? null]));
    // first sight of a CPMM pool: learn its (immutable) vault addresses, then read the vaults in the same round
    const learn = [...uniq.values()].filter((l) => l.dex === "raydium-cpmm" && !this.vaults.has(l.pool));
    for (const l of learn) { const a = at.get(l.pool); if (a && a.owner.toBase58() === CPMM_PROGRAM) try { const c = decodeCpmm(a.data); this.vaults.set(l.pool, [c.vault0, c.vault1]); } catch { /* reported below */ } }
    const need = [...new Set(learn.flatMap((l) => this.vaults.get(l.pool) ?? []))].filter((k) => !at.has(k));
    if (need.length) { infos = await this.conn.getMultipleAccountsInfo(need.map((k) => new PublicKey(k)), "confirmed"); need.forEach((k, i) => at.set(k, infos[i] ?? null)); }
    const tMs = this.nowMs();
    const res = new Map<string, Error | null>();
    for (const [key, l] of uniq) {
      try {
        const a = at.get(l.pool);
        if (!a) throw new Error("pool account not found");
        let price: number;
        if (l.dex === "orca-whirlpool") {
          if (a.owner.toBase58() !== WHIRLPOOL_PROGRAM) throw new Error("pool is not owned by the Whirlpool program");
          price = whirlpoolSpot(decodeWhirlpool(a.data), l);
        } else {
          if (a.owner.toBase58() !== CPMM_PROGRAM) throw new Error("pool is not owned by the Raydium CPMM program");
          const c = decodeCpmm(a.data), [va, vb] = this.vaults.get(l.pool) ?? [c.vault0, c.vault1];
          if (va !== c.vault0 || vb !== c.vault1) throw new Error("pool vaults changed");
          const t0 = at.get(va), t1 = at.get(vb);
          if (!t0 || !t1) throw new Error("vault account not found");
          const x0 = decodeTokenAccount(t0.data), x1 = decodeTokenAccount(t1.data);
          if (x0.mint !== c.mint0 || x1.mint !== c.mint1) throw new Error("vault mint mismatch");
          price = cpmmSpot(c, x0.amount, x1.amount, l);
        }
        if (!(price > 0) || !Number.isFinite(price)) throw new Error("pool price is not positive");
        const arr = this.samples.get(key) ?? [];
        arr.push({ tMs, price });
        while (arr.length > 2 && arr[1]!.tMs < tMs - this.keepMs) arr.shift();
        this.samples.set(key, arr);
        res.set(key, null);
      } catch (e) { res.set(key, e as Error); }
    }
    return res;
  }

  /** Time-weighted average over [last - twapSec, last] where `last` is the newest sample: each read holds until the next. Needs >= half the window covered. */
  twap(l: PoolLeg, twapSec: number): { price: number; timeSec: number; coverageSec: number } | Error {
    const arr = this.samples.get(legKey(l));
    if (!arr?.length) return new Error("no pool samples");
    const last = arr[arr.length - 1]!.tMs, from = last - twapSec * 1000;
    let acc = 0, w = 0;
    for (let i = 0; i < arr.length - 1; i++) {
      const a = Math.max(arr[i]!.tMs, from), b = arr[i + 1]!.tMs;
      if (b <= from) continue;
      acc += arr[i]!.price * (b - a); w += b - a;
    }
    if (w < (twapSec * 1000) / 2) return new Error(`pool TWAP window ${(w / 1000).toFixed(1)}s of ${twapSec}s (warming up or reads failing)`);
    return { price: acc / w, timeSec: Math.floor(last / 1000), coverageSec: w / 1000 };
  }
}

export const poolSource: Fetcher<"pool"> = async (reqs, ctx) => {
  const out = new Map<string, RawQuote | Error>();
  if (!reqs.length) return out;
  if (!ctx.pool) throw new Error("pool sources need PFP_POOL_RPC_URL");
  const legs: PoolLeg[] = reqs.flatMap((r) => (r.spec.quote ? [r.spec, r.spec.quote] : [r.spec]));
  const sampled = await ctx.pool.sample(legs);
  for (const r of reqs) {
    const main = ctx.pool.twap(r.spec, r.spec.twapSec);
    if (main instanceof Error) { out.set(r.id, sampled.get(legKey(r.spec)) ?? main); continue; }
    if (sampled.get(legKey(r.spec))) { out.set(r.id, sampled.get(legKey(r.spec))!); continue; }
    if (!r.spec.quote) { out.set(r.id, { price: main.price, time: main.timeSec }); continue; }
    const q = ctx.pool.twap(r.spec.quote, r.spec.twapSec);
    if (q instanceof Error) { out.set(r.id, q); continue; }
    out.set(r.id, { price: main.price * q.price, time: Math.min(main.timeSec, q.timeSec) });
  }
  return out;
};
