/**
 * rewrite/outbox.ts — our own takeovers: the only transactions of this keeper that must never happen twice, because each puts a position into our portfolio.
 *
 * Rules (as in the keeper of today, council keeper-stack r1 to r3): a takeover is signed ONCE and only its identical bytes are ever sent again; it is in the journal file BEFORE the first send, or not
 * sent at all; whether it landed is decided by the chain, never by the text of a send error; an error counts only when finalized or when the blockhash is provably dead; it is given up without a
 * landing only on proof: a confirmed bank past its last block height, and after that a bank at least as new that does not know the signature. Until then its victim is left alone.
 * Restarted, the keeper first settles what the journal names.
 */
import * as fs from "node:fs";
import bs58 from "bs58";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Chain } from "./chain.js";
import { errText } from "./core.js";

export interface Rec {
  sig: string; raw: string; lastValid: number; plan: string; /** portfolios */ victim: string; taker: string; market: string; side: number; units: bigint; fee: bigint;
  /** the taker had no position in this market before: until a read shows it, its list of markets is not known */ newLeg: boolean;
  /** contracts that it can bring at most (a user's market): what counts against the limit until a read shows what it brought */ most?: bigint;
  /** its instructions in a transaction that it shares with others, from and to (not in it) */ part?: [number, number];
  signedSlot: number; signedMs: number; sentMs: number; /** the slot it landed in */ slot: number | null; /** landed with this error, not final yet */ err: string | null;
}
type Plan = Pick<Rec, "plan" | "victim" | "taker" | "market" | "side" | "units" | "fee" | "newLeg" | "most" | "part">;
type Status = { err?: unknown; confirmationStatus?: string | null; slot?: number } | null;
/** after its last valid block height a transaction cannot land; a node may be a few blocks behind */
const MARGIN = 5, RESEND_MS = 2_000, KEEP_SLOTS = 512, /** a blockhash lives 60 to 90 s */ BLIND_MS = 180_000, /** before this it can not be dead: the height is not asked for */ YOUNG_SLOTS = 100, YOUNG_MS = 40_000;

export class Outbox {
  recs: Rec[] = [];
  readonly stats = { sent: 0, landed: 0, failed: 0, expired: 0 }; journalError: string | null = null;
  /** landing slot of the newest record dropped: a read from before it would show less than we know */
  dropped = 0;
  /** no takeover before this (an unreadable journal) */
  blockedUntilMs = 0;
  constructor(private readonly o: { chain: Chain; payer: PublicKey; percolator: PublicKey; file: string | null; now: () => number; log: (l: string) => void }) { this.restore(); }
  open(): Rec[] { return this.recs.filter((r) => r.slot === null || r.err !== null); }

  private write(): boolean {
    if (!this.o.file) return true;
    const body = JSON.stringify({ v: 2, payer: this.o.payer.toBase58(), percolator: this.o.percolator.toBase58(), recs: this.recs.map((r) => ({ ...r, units: r.units.toString(), fee: r.fee.toString(), ...(r.most === undefined ? {} : { most: r.most.toString() }) })) });
    try { fs.writeFileSync(`${this.o.file}.tmp`, body, { mode: 0o600 }); fs.renameSync(`${this.o.file}.tmp`, this.o.file); this.journalError = null; return true; }
    catch (e) { this.journalError = errText(e).slice(0, 160); this.o.log(`ALARM the journal ${this.o.file} cannot be written: ${this.journalError}: no takeover is sent until it can`); return false; }
  }
  private restore(): void {
    if (!this.o.file || !fs.existsSync(this.o.file)) return; let j: any;
    try { j = JSON.parse(fs.readFileSync(this.o.file, "utf8")); } catch (e) {
      // it may name a takeover that can still land: none is signed until every blockhash of that time is dead. Everything else goes on
      this.blockedUntilMs = this.o.now() + BLIND_MS; try { fs.renameSync(this.o.file, `${this.o.file}.unreadable`); } catch { /* it is written over */ }
      this.o.log(`ALARM the journal ${this.o.file} cannot be read (${errText(e).slice(0, 80)}): no takeover for ${BLIND_MS / 1000} s`); return;
    }
    if (j?.v !== 2 || j.payer !== this.o.payer.toBase58() || j.percolator !== this.o.percolator.toBase58() || !Array.isArray(j.recs)) { this.o.log(`the journal ${this.o.file} is of another key, program or version: ignored`); return; }
    this.recs = j.recs.map((r: any): Rec => ({ ...r, units: BigInt(r.units), fee: BigInt(r.fee), ...(r.most === undefined ? {} : { most: BigInt(r.most) }), sentMs: 0, signedMs: Number(r.signedMs) })); if (this.recs.length) this.o.log(`restored ${this.recs.length} takeover(s) from the journal, ${this.open().length} with unknown fate`);
  }

  /** was it this one that made the program refuse the transaction? (one that shares it with others may be in it for nothing) */
  static blames(r: Rec): boolean { if (r.err === null) return false; if (!r.part) return true; const at = /"InstructionError":\s*\[\s*(\d+)/.exec(r.err), n = at ? Number(at[1]) - 1 : -1; return n >= r.part[0] && n < r.part[1]; } // (the first instruction is the compute limit)

  /** One transaction with one or more takeovers (of different victims into one portfolio). false = not signed */
  async send(ixs: readonly TransactionInstruction[], about: Plan | readonly Plan[]): Promise<boolean> {
    const list = [about].flat() as Plan[]; if (!list.length) return false; const r = list[0];
    if (this.o.now() < this.blockedUntilMs) return false;
    const { tx, lastValid } = await this.o.chain.build(ixs, r.most === undefined); tx.sign(this.o.chain.o.payer);
    const recs = list.map((x): Rec => ({ ...x, sig: bs58.encode(tx.signature!), raw: tx.serialize().toString("base64"), lastValid, signedSlot: this.o.chain.slot, signedMs: this.o.now(), sentMs: 0, slot: null, err: null }));
    this.recs.push(...recs); if (!this.write()) { this.recs = this.recs.filter((x) => !recs.includes(x)); return false; }
    this.stats.sent += recs.length; for (const x of recs) this.o.log(`TAKEOVER ${x.plan} | ${x.sig}`); await this.push(recs[0]); return true;
  }
  private async push(r: Rec): Promise<void> {
    const all = this.recs.filter((x) => x.sig === r.sig), at = (ms: number) => { for (const x of all) x.sentMs = ms; }; at(this.o.now());
    try { await this.o.chain.call("sendTransaction", (c) => c.sendRawTransaction(Buffer.from(r.raw, "base64"), { skipPreflight: true, maxRetries: 0 }), 3_000); } catch (e) { at(this.o.now() - RESEND_MS / 2); this.o.log(`not taken by the node, sent again: ${r.sig}: ${errText(e).slice(0, 120)}`); }
  }

  private readonly settling = new Set<boolean>();
  /** ask for the fate of everything open on our own markets, or on those of users (`theirs`), send again what still may land. Never throws, and never runs twice at once for one of the two */
  async settle(theirs = false): Promise<void> { if (this.settling.has(theirs)) return; this.settling.add(theirs); try { await this.ask(theirs); } finally { this.settling.delete(theirs); } }
  private async ask(theirs: boolean): Promise<void> {
    const mine = () => this.open().filter((r) => (r.most !== undefined) === theirs), open = mine(); if (!open.length) return; const sigs = [...new Set(open.map((x) => x.sig))].slice(0, 256), of = (a: Status[], r: Rec) => a[sigs.indexOf(r.sig)] ?? null; const before = JSON.stringify(this.recs.map((r) => [r.sig, r.slot, r.err]));
    const ask = <T>(method: string, f: Parameters<Chain["call"]>[1]): Promise<T> => { if (theirs) this.o.chain.theirs(1); return this.o.chain.call(method, f) as Promise<T>; }; // (`most`: a takeover on a user's market. The questions about those are not paid from the requests of ours)
    const look = async (): Promise<{ slot: number; value: Status[] } | null> => { try { const r = await ask<any>("getSignatureStatuses", (c) => c.getSignatureStatuses(sigs, { searchTransactionHistory: true })); if (!Array.isArray(r?.value)) return null; this.o.chain.see(r.context?.slot); return { slot: r.context?.slot ?? -1, value: r.value as Status[] }; } catch { return null; } };
    const take = (r: Rec, st: Status, dead: boolean): boolean => {
      if (st?.err) { r.err = JSON.stringify(st.err); r.slot = st.confirmationStatus === "processed" ? null : st.slot ?? null; /* one fork says so: it may still land in another, and its victim is not free yet */ if (st.confirmationStatus !== "finalized" && !dead) return false; this.recs = this.recs.filter((x) => x !== r); this.stats.failed++; this.o.log(`FAILED on chain ${r.plan} | ${r.sig}: ${r.err}`); return true; }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) { r.slot = st.slot ?? this.o.chain.slot; r.err = null; r.raw = ""; this.stats.landed++; this.o.log(`TAKEN OVER ${r.plan} | ${r.sig} (slot ${r.slot})`); return true; }
      r.slot = null; r.err = null; return false;
    };
    // the height first, and only when one of them may be dead: then the one question about their fate comes from a bank at least as new, and proves it
    let h: { blockHeight?: number; absoluteSlot: number } | null = null; if (open.some((r) => this.o.chain.slot - r.signedSlot >= YOUNG_SLOTS || this.o.now() - r.signedMs >= YOUNG_MS)) try { h = await ask("getEpochInfo", (c) => c.getEpochInfo("confirmed")); } catch { /* unknown: they stay open */ }
    const height = typeof h?.blockHeight === "number" ? h.blockHeight : null, a = await look();
    if (a) for (const r of open) { if (!sigs.includes(r.sig)) continue; const st = of(a.value, r), dead = height !== null && height > r.lastValid + MARGIN && a.slot >= h!.absoluteSlot; if (take(r, st, dead) || st || !dead) continue; this.recs = this.recs.filter((x) => x !== r); this.stats.expired++; this.o.log(`EXPIRED ${r.plan} | ${r.sig}: it never landed and cannot any more`); }
    const left = mine().filter((r) => this.o.now() - r.sentMs >= RESEND_MS);
    // without a height they are sent all the same: the same bytes land once or never
    if (left.length) await Promise.all(left.filter((r, i) => left.findIndex((x) => x.sig === r.sig) === i && this.recs.includes(r) && r.err === null && r.slot === null && r.raw && (height === null || height <= r.lastValid)).map((r) => { if (theirs) this.o.chain.theirs(1); return this.push(r); }));
    if (JSON.stringify(this.recs.map((r) => [r.sig, r.slot, r.err])) !== before) this.write();
  }
  /** what every read has passed is forgotten */
  forget(slot: number): void { const old = this.recs.filter((r) => r.slot !== null && r.err === null && r.slot + KEEP_SLOTS <= slot); if (!old.length) return; this.dropped = Math.max(this.dropped, ...old.map((r) => r.slot!)); this.recs = this.recs.filter((r) => !old.includes(r)); this.write(); }
}
