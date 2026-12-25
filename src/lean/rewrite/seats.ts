/**
 * rewrite/seats.ts — the seats of the pools (RiskController, orders.ts of its client): which portfolio sits in which seat, and the instruction that closes several of them against the pool.
 *
 * `closeUnder`, op 22, anybody may send it. The program judges each seat by itself: enough margin -> left alone, broke -> Core Op 12, else closed whole against the pool at the worse of (mark less the liquidation
 * fee) and the price of the feed. So nobody can spoil it for the others by putting money into his seat, and a list that is out of date does no harm.
 */
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Acct } from "./chain.js";
import { seatFields } from "./vendor/companions/orders.js";
import { deriveRcPda, deriveTakerRec } from "./vendor/companions/risk.js";

export interface SeatOf { seat: PublicKey; cfg: string }
/** who has no seat is asked again after this time */
const AGAIN_MS = 60_000;

/** The owner of a seat's portfolio is the seat, so nothing has to be searched: the owners of those who may need it are part of a read, once. A seat never gets another portfolio or pool */
export class Seats {
  /** portfolio -> its seat, or since when it is known to have none */ readonly of = new Map<string, SeatOf | number>(); private asked = new Map<string, PublicKey>();
  constructor(private readonly program: PublicKey | null, private readonly now: () => number) {}
  get(portfolio: string): SeatOf | null { const x = this.of.get(portfolio); return typeof x === "object" ? x : null; }
  /** owners to read, for the first of `list` that are not known */
  wants(list: readonly { key: string; owner: PublicKey }[], most: number): PublicKey[] {
    this.asked = new Map(); if (!this.program) return []; const t = this.now(); for (const p of list) { if (this.asked.size >= most) break; const x = this.of.get(p.key); if (x === undefined || (typeof x === "number" && t - x >= AGAIN_MS)) this.asked.set(p.key, p.owner); } return [...this.asked.values()];
  }
  use(read: ReadonlyMap<string, Acct | null>): void {
    for (const [k, owner] of this.asked) { const a = read.get(owner.toBase58()); if (a === undefined) continue; let s: SeatOf | number = this.now(); if (a) try { const x = seatFields(this.program!, a); if (x.portfolio.toBase58() === k) s = { seat: owner, cfg: x.rcfg.toBase58() }; } catch { /* a wallet */ } this.of.set(k, s); }
  }
  keep(rows: ReadonlyMap<string, unknown>): void { for (const k of this.of.keys()) if (!rows.has(k)) this.of.delete(k); }
}

export interface UnderPool { cfg: PublicKey; percolator: PublicKey; dex: PublicKey; market: PublicKey; lp: PublicKey; relayCfg: PublicKey; /** the price account that the relay reads */ source: PublicKey }
export function closeUnder(program: PublicKey, p: UnderPool, seats: readonly { portfolio: PublicKey; seat: PublicKey }[]): TransactionInstruction {
  const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false }), w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  return new TransactionInstruction({ programId: program, data: Buffer.from([22]), keys: [w(p.cfg), r(p.percolator), r(p.dex), w(p.market), w(p.lp), r(deriveRcPda(program, p.cfg)[0]), r(p.relayCfg), r(p.source), ...seats.flatMap((s) => [w(s.portfolio), w(s.seat), w(deriveTakerRec(program, p.cfg, s.portfolio)[0])])] });
}
