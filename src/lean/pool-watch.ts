/**
 * pool-watch.ts — the price of a token from its DEX pool, by subscription (accountSubscribe). Free RPC websocket now, Helius LaserStream's websocket later: the same calls, another URL.
 * We SEE every swap within a slot or two. What the pushers SIGN is the average over `windowMs`, because a pool can be pushed about by one trade (docs/one-tx-price.md: 15 s).
 */
import { PublicKey, type Connection } from "@solana/web3.js";
import type { Quote } from "./one-tx.ts";

export type PoolDef = { name: string; /** the pool's other token: a dollar coin, or SOL (then `solUsd` prices it) */ quote: "USD" | "SOL"; baseDecimals: number; quoteDecimals: number } & (
  /** constant product (PumpSwap, Raydium CPMM and AMM v4): the two vaults */ | { kind: "vaults"; baseVault: string; quoteVault: string }
  /** concentrated liquidity: a Q64.64 square root in the pool account (Whirlpool at byte 65, Raydium CLMM at byte 253) */ | { kind: "sqrt"; pool: string; owner: string; offset: number; /** token A (0) is the quote */ inverted: boolean });
const E6 = 1_000_000n, ten = (n: number) => 10n ** BigInt(n);
/** quote tokens for one base token, in 1e-6 */
export function vaultPrice(base: bigint, quote: bigint, bd: number, qd: number): bigint { return base > 0n ? (quote * ten(bd) * E6) / (base * ten(qd)) : 0n; }
export function sqrtPrice(s: bigint, bd: number, qd: number, inverted: boolean): bigint { if (s <= 0n) return 0n; const n = s * s, one = 1n << 128n; return inverted ? (one * ten(bd) * E6) / (n * ten(qd)) : (n * ten(bd) * E6) / (one * ten(qd)); }
export const tokenAmount = (d: Buffer): bigint => { if (d.length < 165 || d[108] !== 1) throw new Error("not a token account"); return d.readBigUInt64LE(64); };
export const sqrtAt = (d: Buffer, o: number): bigint => { if (d.length < o + 16) throw new Error("pool account too short"); return d.readBigUInt64LE(o) + (d.readBigUInt64LE(o + 8) << 64n); };

/** Time-weighted average of a price that stays until the next one. */
export class TimeAverage {
  private readonly pts: { t: number; p: bigint }[] = []; constructor(readonly windowMs: number) {}
  add(t: number, p: bigint) { const l = this.pts[this.pts.length - 1]; if (l && l.p === p) return; if (l && t <= l.t) { l.p = p; return; } this.pts.push({ t, p }); while (this.pts.length > 1 && this.pts[1]!.t <= t - this.windowMs) this.pts.shift(); }
  clear() { this.pts.length = 0; }
  get last() { return this.pts[this.pts.length - 1] ?? null; }
  /** null until a whole window has been seen: a young average would be the spot price */
  at(t: number): bigint | null { const from = t - this.windowMs; if (!this.pts.length || this.pts[0]!.t > from) return null; let sum = 0n; for (let i = 0; i < this.pts.length; i++) { const a = Math.max(from, this.pts[i]!.t), b = Math.min(t, this.pts[i + 1]?.t ?? t); if (b > a) sum += this.pts[i]!.p * BigInt(Math.round(b - a)); } return this.windowMs > 0 ? sum / BigInt(this.windowMs) : this.last!.p; }
}

export type PoolConn = Pick<Connection, "onAccountChange" | "onSlotChange" | "getMultipleAccountsInfo">;
interface Half { v: bigint; slot: number }
export class PoolWatch {
  private readonly avg = new Map<string, TimeAverage>(); private readonly half = new Map<string, { b: Half | null; q: Half | null; since: number }>(); private slotAt = 0; private slot = 0; private readonly subs: ((name: string) => void)[] = []; private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly o: { conn: PoolConn; pools: PoolDef[]; windowMs: number; solUsd: () => bigint | null; now?: () => number; /** no slot for this long: the stream is dead, no price */ silentMs?: number; /** one vault moved and the other did not: wait this long for it */ settleMs?: number; resyncMs?: number; log?: (l: string) => void }) { for (const p of o.pools) this.avg.set(p.name, new TimeAverage(o.windowMs)); }
  private now() { return (this.o.now ?? Date.now)(); }
  onChange(f: (name: string) => void) { this.subs.push(f); }
  private put(p: PoolDef, inQuote: bigint) { const usd = p.quote === "USD" ? E6 : this.o.solUsd(); if (usd === null || inQuote <= 0n) return; const price = (inQuote * usd) / E6; if (price > 0n) { this.avg.get(p.name)!.add(this.now(), price); for (const f of this.subs) f(p.name); } }
  private vault(p: PoolDef & { kind: "vaults" }, side: "b" | "q", v: bigint, slot: number) {
    const h = this.half.get(p.name) ?? { b: null, q: null, since: 0 }; if ((h[side]?.slot ?? -1) > slot) return; h[side] = { v, slot }; this.half.set(p.name, h); if (!h.b || !h.q) return;
    if (h.b.slot === h.q.slot) { h.since = 0; this.put(p, vaultPrice(h.b.v, h.q.v, p.baseDecimals, p.quoteDecimals)); } else h.since = this.now(); // a swap moves both: never mix two moments
  }
  /** called by a timer: a change of one vault alone (a gift, a fee) counts after `settleMs`; and a silent stream loses its history */
  settle() { const t = this.now(); if (this.slotAt && t - this.slotAt > (this.o.silentMs ?? 3_000)) { for (const a of this.avg.values()) a.clear(); this.half.clear(); return; } for (const p of this.o.pools) { const h = this.half.get(p.name); if (p.kind === "vaults" && h?.b && h.q && h.since && t - h.since >= (this.o.settleMs ?? 600)) { h.since = 0; this.put(p, vaultPrice(h.b.v, h.q.v, p.baseDecimals, p.quoteDecimals)); } } }
  private keys(p: PoolDef) { return p.kind === "vaults" ? [p.baseVault, p.quoteVault] : [p.pool]; }
  private take(p: PoolDef, i: number, d: Buffer, owner: PublicKey, slot: number) { try { if (p.kind === "vaults") this.vault(p, i ? "q" : "b", tokenAmount(d), slot); else { if (owner.toBase58() !== p.owner) throw new Error("pool has another owner"); this.put(p, sqrtPrice(sqrtAt(d, p.offset), p.baseDecimals, p.quoteDecimals, p.inverted)); } } catch (e) { this.o.log?.(`${p.name}: ${(e as Error).message}`); } }
  /** one read of all accounts at one slot; also every `resyncMs`, for a subscription that stopped without a word */
  async read() { const ks = this.o.pools.flatMap((p) => this.keys(p).map((k, i) => ({ p, k, i }))), a = await this.o.conn.getMultipleAccountsInfo(ks.map((x) => new PublicKey(x.k)), "processed"), s = this.slot; ks.forEach((x, j) => { const v = a[j]; if (v) this.take(x.p, x.i, v.data, v.owner, s); }); }
  async start() {
    this.o.conn.onSlotChange((s) => { this.slot = Math.max(this.slot, s.slot); this.slotAt = this.now(); });
    for (const p of this.o.pools) this.keys(p).forEach((k, i) => this.o.conn.onAccountChange(new PublicKey(k), (a, c) => this.take(p, i, a.data, a.owner, c.slot), "processed" as any));
    await this.read(); let last = this.now(); this.timer = setInterval(() => { this.settle(); if (this.now() - last > (this.o.resyncMs ?? 30_000)) { last = this.now(); this.read().catch((e) => this.o.log?.(`pool read failed: ${String(e?.message ?? e).slice(0, 80)}`)); } }, 200);
  }
  stop() { clearInterval(this.timer); }
  /** what the pushers sign */
  quote(name: string): Quote | null { const t = this.now(), a = this.avg.get(name); if (!a || !this.slotAt || t - this.slotAt > (this.o.silentMs ?? 3_000)) return null; const p = a.at(t); return p && p > 0n ? { price: p, seenMs: t } : null; }
  /** the newest price in the pool, for people to look at */
  spot(name: string): bigint | null { return this.avg.get(name)?.last?.p ?? null; }
}
