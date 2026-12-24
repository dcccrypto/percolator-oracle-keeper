/**
 * rewrite/chain.ts — every request of the keeper goes through here: counted per method, charged to one budget, and never waited for longer than its time limit.
 *
 *   part      up to 100 accounts, each with the slot of the bank it came from; `twice` for the read that no round can do without
 *   fire      sign once and hand over with the node's own simulation (preflight): one request, whose refusal names the instruction. For everything that may land twice without harm
 *             (price cranks, refreshes, clearing, closing broke positions: a second one is refused by the program). Takeovers go through outbox.ts instead.
 *   simulate  the same without sending
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, PublicKey, Transaction, VersionedTransaction, type Connection, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { Bucket, RESERVE, type Need } from "./budget.js";
import { TX_MAX, errText, txSize } from "./core.js";

export interface Acct { data: Buffer; owner: PublicKey; lamports: number; slot: number }
export const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const STARVED_MS = 600_000;
/** a second copy of the most important read is asked for after this long without an answer */
const AGAIN_MS = 1_500, /** and this long after a refusal: a crowded gateway refuses the next one of the same moment too */ REFUSED_MS = 250;
/** for one of our own urgent transactions: what it may use (a takeover with 8 markets needs 64,000), and the fee for each million of that in millionths of a lamport. One that asks for 1,400,000 and pays nothing is the first to
 *  be left out of a full block */
const RUSH_CU = 400_000, RUSH_TIP = 5_000, /** and how long its answer is waited for: it is sent again anyway */ RUSH_MS = 3_000, TIP_BYTES = 12;
/** what a refused transaction says: the instruction that failed (without the compute-limit one, -1 = unknown) and its custom error */
export type Fired = { ok: true; sig: string; logs?: string[]; slot?: number } | { ok: false; refused: boolean; index: number; code: number | null; why: string; logs: string[] };

/** the answer, or an error after `ms` (a late answer is dropped) */
export const within = <T>(ms: number, p: Promise<T>): Promise<T> => { let h: ReturnType<typeof setTimeout>; return Promise.race([p, new Promise<never>((_, no) => { h = setTimeout(() => no(new Error(`timed out: no answer within ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(h)); };

/** does this error say that the PROGRAM refused (and not that the node or the way to it failed)? */
export function refusal(e: unknown): Extract<Fired, { ok: false }> {
  const o = e as { logs?: unknown; message?: unknown } | null, logs = Array.isArray(o?.logs) ? o.logs.map(String) : [], text = typeof e === "string" ? e : [errText(e), ...logs].join("\n");
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text), dec = /"Custom":\s*(\d+)/.exec(text), code = hex ? parseInt(hex[1], 16) : dec ? Number(dec[1]) : null;
  const at = /(?:Error processing Instruction |"InstructionError":\s*\[\s*)(\d+)/i.exec(text), known = code !== null || at !== null || /insufficient (funds|lamports)|InsufficientFundsFor|no record of a prior credit/i.test(text);
  return { ok: false, refused: known, index: at ? Number(at[1]) - 1 : -1, code, why: errText(e).replace(/\s+/g, " ").slice(0, 200), logs };
}
/** more than any account that this keeper parses (a portfolio has 904): a longer one is cut here, and its length is none of those that are accepted */
const MOST_BYTES = 1_024;

export class Chain {
  readonly calls: Record<string, number> = {};
  private readonly recent: number[] = [];
  readonly bucket: Bucket;
  /** the same without what is spent for markets of users: what our own markets may still do does not depend on how many of the others there are */ readonly own: Bucket;
  /** newest bank any answer came from */
  slot = 0;
  private bh: { blockhash: string; lastValid: number; atMs: number } | null = null; private asking: Promise<{ blockhash: string; lastValid: number; atMs: number }> | null = null; private nonce = 0;
  constructor(readonly o: { conn: Connection; payer: Keypair; now: () => number; perMin?: number; timeoutMs?: number; cu?: number }) { this.bucket = new Bucket(o.perMin ?? 60, Math.max(20, o.perMin ?? 60), o.now); this.own = new Bucket(this.bucket.perMin, this.bucket.size, o.now); }

  private readonly had = new Map<string, number>();
  /** may something of this kind be done now? When the budget never recovers, once every 10 minutes all the same: nothing is put off for ever.
   *  `id` = who asks: two duties of one kind each have their own ten minutes (the first one used up the turn of the second) */
  room(need: Need, id: string = need, of: Bucket = this.own): boolean { const t = this.o.now(), last = this.had.get(id); if (last === undefined) this.had.set(id, t); if (of.fill < RESERVE[need] && t - (last ?? t) < STARVED_MS) return false; this.had.set(id, t); return true; }
  /** requests in the last minute */
  get perMinute(): number { const t = this.o.now() - 60_000; while (this.recent.length && this.recent[0] < t) this.recent.shift(); return this.recent.length; }
  /** how much longer than usual an answer may take now, 1 to 3: a crowded gateway answers after 10 s, and giving up at 8 every time means that nothing ever works; one quick answer brings it back */
  private slack = 1;
  async call<T>(method: string, f: (c: Connection) => Promise<T>, limit?: number): Promise<T> {
    this.calls[method] = (this.calls[method] ?? 0) + 1; this.recent.push(this.o.now()); this.bucket.take(); this.own.take(); const base = this.o.timeoutMs ?? 8_000, ms = limit ?? base * this.slack, t = performance.now();
    try { const x = await within(ms, Promise.resolve().then(() => f(this.o.conn))); if (limit === undefined && performance.now() - t < base / 2) this.slack = 1; return x; }
    catch (e) { if (limit === undefined && performance.now() - t >= ms * 0.95) this.slack = Math.min(3, this.slack + 1); throw e; }
  }
  /** `n` requests that were or will be made are for markets of users */
  theirs(n: number): void { this.own.take(-n); }
  see(slot: unknown): void { if (typeof slot === "number" && slot > this.slot) this.slot = slot; }

  /** at most 100 accounts in one request; one that does not exist is null. Of each only the first `MOST_BYTES`: anybody can name an account of 10 MB in a launch of his own, and the answer would never come */
  async part(keys: readonly PublicKey[]): Promise<{ slot: number; accts: Map<string, Acct | null> }> {
    const r = await this.call("getMultipleAccounts", (c) => c.getMultipleAccountsInfoAndContext([...keys], { commitment: "confirmed", dataSlice: { offset: 0, length: MOST_BYTES } })), slot = r.context.slot; this.see(slot);
    return { slot, accts: new Map(keys.map((k, i) => { const a = r.value[i]; return [k.toBase58(), a ? { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports, slot } : null]; })) };
  }
  /** the same, asked a second time when the first copy fails or is late: the first good answer counts */
  async twice(keys: readonly PublicKey[]): Promise<{ slot: number; accts: Map<string, Acct | null> }> {
    const first = this.part(keys); let h!: ReturnType<typeof setTimeout>; const late = new Promise<void>((r) => { h = setTimeout(r, AGAIN_MS); }), ok = await Promise.race([first.then(() => true, () => new Promise<boolean>((r) => setTimeout(() => r(false), REFUSED_MS))), late.then(() => false)]); clearTimeout(h);
    return ok ? first : Promise.any([first, this.part(keys)]).catch((e: AggregateError) => { throw e.errors.at(-1); });
  }

  /** a blockhash lives about 60 s: one serves for 20 s. Two transactions never have the same bytes, because each asks for another compute limit */
  async blockhash(): Promise<{ blockhash: string; lastValid: number }> {
    if (this.bh && this.o.now() - this.bh.atMs <= 20_000) return this.bh;
    this.asking ??= this.call("getLatestBlockhash", (c) => c.getLatestBlockhash("confirmed")).then((r) => (this.bh = { blockhash: r.blockhash, lastValid: r.lastValidBlockHeight, atMs: this.o.now() })).finally(() => { this.asking = null; }); // many at once share one question
    return this.asking;
  }
  dropBlockhash(): void { this.bh = null; }
  /** `rush`: one of our own urgent ones. (The fee stands last, so that the number of an instruction says the same with and without it) */
  private tx(ixs: readonly TransactionInstruction[], blockhash: string, rush: boolean): Transaction {
    this.nonce = (this.nonce + 1) % 5_000; const tip = rush && txSize(ixs, this.o.payer.publicKey) + TIP_BYTES <= TX_MAX ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: RUSH_TIP })] : [];
    return new Transaction({ feePayer: this.o.payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: (rush ? RUSH_CU : this.o.cu ?? 1_400_000) - this.nonce }), ...ixs, ...tip);
  }
  async build(ixs: readonly TransactionInstruction[], rush = false): Promise<{ tx: Transaction; lastValid: number }> { const b = await this.blockhash(); return { tx: this.tx(ixs, b.blockhash, rush), lastValid: b.lastValid }; }

  /** (the node puts in a blockhash of its own) */
  async simulate(ixs: readonly TransactionInstruction[], rush = false, limit?: number): Promise<Fired> {
    try {
      const tx = this.tx(ixs, PublicKey.default.toBase58(), rush), r = await this.call("simulateTransaction", (c) => c.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { replaceRecentBlockhash: true, sigVerify: false, commitment: "confirmed" }), limit);
      this.see(r.context?.slot); const logs = r.value.logs ?? [];
      if (!r.value.err) return { ok: true, sig: "", logs, slot: r.context?.slot };
      return { ...refusal(JSON.stringify(r.value.err)), logs };
    } catch (e) { return refusal(e); }
  }
  /** `must`: when the node gives no verdict (an outage, a node behind) the same bytes are handed over once more without asking for one: the program judges them */
  async fire(ixs: readonly TransactionInstruction[], must = false, rush = false): Promise<Fired> {
    try {
      const { tx } = await this.build(ixs, rush); tx.sign(this.o.payer); const raw = tx.serialize(), sig = bs58.encode(tx.signature!);
      try { await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { preflightCommitment: "confirmed" }), rush ? RUSH_MS : undefined); return { ok: true, sig }; } catch (e) {
        const r = refusal(e); if (/blockhash not found|BlockhashNotFound/i.test(r.why)) this.dropBlockhash();
        if (r.refused || !must) return r;
        await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { skipPreflight: true }), rush ? RUSH_MS : undefined); return { ok: true, sig };
      }
    } catch (e) { return refusal(e); }
  }
}
/** unix time of the Clock sysvar */
export const clockUnix = (a: Acct | null | undefined): bigint | null => (a && a.data.length >= 40 ? a.data.readBigInt64LE(32) : null);
