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
const AGAIN_MS = 60_000, SOON_MS = 4_000;

/** state 2 (the pool closes this seat, op 21) as state 1: a client from before op 21 takes it for no seat at all */
const plain = (a: Acct): Acct => { if (a.data[6] !== 2) return a; const data = Buffer.from(a.data); data[6] = 1; return { ...a, data }; };

type Who = { key: string; owner: PublicKey };
/** The owner of a seat's portfolio is the seat, so nothing has to be searched: the owners of those who may need it are part of a read, once for each owner (a portfolio that is closed can come back at the same address in another seat) */
export class Seats {
  /** portfolio -> its owner when he was asked, and the seat, or since when he is known to be none */ readonly of = new Map<string, { owner: string; is: SeatOf | number; /** still used, but to be read once more */ old?: boolean }>(); private asked = new Map<string, PublicKey>();
  constructor(private readonly program: PublicKey | null, private readonly now: () => number) {}
  private known(p: Who): SeatOf | number | undefined { const x = this.of.get(p.key); return x && x.owner === p.owner.toBase58() ? x.is : undefined; }
  get(p: Who): SeatOf | null { const x = this.known(p); return typeof x === "object" ? x : null; }
  /** is his seat to be read? */ due(p: Who): boolean { return this.get(p) === null || this.of.get(p.key)!.old === true; }
  /** somebody may have marked it (op 21) */ again(portfolio: string): void { const x = this.of.get(portfolio); if (x) x.old = true; }
  /** the newest slot was wrong: a mark (op 21) may have been taken for one that is over, so all seats are read once more */ reset(): void { for (const x of this.of.values()) x.old = true; }
  /** owners to read: the first of `list` that nobody asked for yet, then those who had no seat a minute ago (so wallets with positions do not keep a new seat waiting) */
  wants(list: readonly Who[], most: number): PublicKey[] {
    this.asked = new Map(); if (!this.program) return []; const t = this.now(), old: Who[] = []; for (const p of list) { if (this.asked.size >= most) break; const x = this.known(p); if (x === undefined || this.of.get(p.key)!.old) this.asked.set(p.key, p.owner); else if (typeof x === "number" && t - x >= AGAIN_MS) old.push(p); } for (const p of old) { if (this.asked.size >= most) break; this.asked.set(p.key, p.owner); } return [...this.asked.values()];
  }
  /** `sure` = the answer that shows no such account is not older than what we know of the portfolio */
  use(read: ReadonlyMap<string, Acct | null>, sure: (portfolio: string, owner: string) => boolean = () => true, /** he has to sit in a seat (a closed dex, and he is no pool): an answer without one is wrong, he is asked again soon */ seated: (portfolio: string) => boolean = () => false, /** the pool closes this seat (op 21), since when */ forced: (portfolio: string, seat: SeatOf, since: bigint, bank: number) => void = () => undefined): void {
    for (const [k, owner] of this.asked) { const a = read.get(owner.toBase58()); if (a === undefined || (a === null && !sure(k, owner.toBase58()))) continue; let s: SeatOf | number = a || !seated(k) ? this.now() : this.now() - AGAIN_MS + SOON_MS; if (a) try { const x = seatFields(this.program!, plain(a)); if (x.portfolio.toBase58() === k) { s = { seat: owner, cfg: x.rcfg.toBase58() }; if (a.data[6] === 2) forced(k, s, a.data.readBigUInt64LE(128), a.slot); } } catch { /* a wallet */ } this.of.set(k, { owner: owner.toBase58(), is: s }); }
  }
  keep(rows: ReadonlyMap<string, unknown>): void { for (const k of this.of.keys()) if (!rows.has(k)) this.of.delete(k); }
}

/** seats in one transaction (1,232 bytes; checked in seats.test.ts) */
export const UNDER_MOST = 7;
export interface UnderPool { cfg: PublicKey; percolator: PublicKey; dex: PublicKey; market: PublicKey; lp: PublicKey; relayCfg: PublicKey; /** the price account that the relay reads */ source: PublicKey }
export function closeUnder(program: PublicKey, p: UnderPool, seats: readonly { portfolio: PublicKey; seat: PublicKey }[]): TransactionInstruction {
  const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false }), w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
  return new TransactionInstruction({ programId: program, data: Buffer.from([22]), keys: [w(p.cfg), r(p.percolator), r(p.dex), w(p.market), w(p.lp), r(deriveRcPda(program, p.cfg)[0]), r(p.relayCfg), r(p.source), ...seats.flatMap((s) => [w(s.portfolio), w(s.seat), w(deriveTakerRec(program, p.cfg, s.portfolio)[0])])] });
}
