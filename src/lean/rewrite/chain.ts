/**
 * rewrite/chain.ts — every request of the keeper goes through here: counted per method, charged to one budget, and never waited for longer than its time limit.
 *
 *   read      any number of accounts, each with the slot of the bank it came from
 *   fire      sign once and hand over with the node's own simulation (preflight): one request, whose refusal names the instruction. For everything that may land twice without harm
 *             (price cranks, refreshes, clearing, closing broke positions: a second one is refused by the program). Takeovers go through outbox.ts instead.
 *   simulate  the same without sending
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, PublicKey, Transaction, VersionedTransaction, type Connection, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { Bucket, RESERVE, type Need } from "./budget.js";
import { errText } from "./core.js";

export interface Acct { data: Buffer; owner: PublicKey; lamports: number; slot: number }
export const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const STARVED_MS = 600_000;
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

export class Chain {
  readonly calls: Record<string, number> = {};
  private readonly recent: number[] = [];
  readonly bucket: Bucket;
  /** the same without what is spent for markets of users: what our own markets may still do does not depend on how many of the others there are */ readonly own: Bucket;
  /** newest bank any answer came from */
  slot = 0;
  private bh: { blockhash: string; lastValid: number; atMs: number } | null = null; private nonce = 0;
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

  /** 100 accounts per request; an account that does not exist is null */
  async read(keys: readonly PublicKey[], /** when given, only a request with one of these ends the read when it fails; of the others the accounts are missing in the answer */ need?: ReadonlySet<string>): Promise<Map<string, Acct | null>> {
    const uniq = [...new Map(keys.map((k) => [k.toBase58(), k])).values()], out = new Map<string, Acct | null>(), parts: PublicKey[][] = [];
    for (let i = 0; i < uniq.length; i += 100) parts.push(uniq.slice(i, i + 100));
    await Promise.all(parts.map(async (part) => {
      let r; try { r = await this.call("getMultipleAccounts", (c) => c.getMultipleAccountsInfoAndContext(part, "confirmed")); } catch (e) { if (!need || part.some((k) => need.has(k.toBase58()))) throw e; return; } const slot = r.context.slot; this.see(slot);
      part.forEach((k, i) => { const a = r.value[i]; out.set(k.toBase58(), a ? { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports, slot } : null); });
    }));
    return out;
  }

  /** a blockhash lives about 60 s: one serves for 20 s. Two transactions never have the same bytes, because each asks for another compute limit */
  async blockhash(): Promise<{ blockhash: string; lastValid: number }> {
    if (!this.bh || this.o.now() - this.bh.atMs > 20_000) { const r = await this.call("getLatestBlockhash", (c) => c.getLatestBlockhash("confirmed")); this.bh = { blockhash: r.blockhash, lastValid: r.lastValidBlockHeight, atMs: this.o.now() }; }
    return this.bh;
  }
  dropBlockhash(): void { this.bh = null; }
  async build(ixs: readonly TransactionInstruction[]): Promise<{ tx: Transaction; lastValid: number }> {
    const b = await this.blockhash(); this.nonce = (this.nonce + 1) % 5_000;
    return { tx: new Transaction({ feePayer: this.o.payer.publicKey, recentBlockhash: b.blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: (this.o.cu ?? 1_400_000) - this.nonce }), ...ixs), lastValid: b.lastValid };
  }

  async simulate(ixs: readonly TransactionInstruction[]): Promise<Fired> {
    try {
      const { tx } = await this.build(ixs), r = await this.call("simulateTransaction", (c) => c.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { replaceRecentBlockhash: true, sigVerify: false, commitment: "confirmed" }));
      this.see(r.context?.slot); const logs = r.value.logs ?? [];
      if (!r.value.err) return { ok: true, sig: "", logs, slot: r.context?.slot };
      return { ...refusal(JSON.stringify(r.value.err)), logs };
    } catch (e) { return refusal(e); }
  }
  /** `must`: when the node gives no verdict (an outage, a node behind) the same bytes are handed over once more without asking for one: the program judges them */
  async fire(ixs: readonly TransactionInstruction[], must = false): Promise<Fired> {
    try {
      const { tx } = await this.build(ixs); tx.sign(this.o.payer); const raw = tx.serialize(), sig = bs58.encode(tx.signature!);
      try { await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { preflightCommitment: "confirmed" })); return { ok: true, sig }; } catch (e) {
        const r = refusal(e); if (/blockhash not found|BlockhashNotFound/i.test(r.why)) this.dropBlockhash();
        if (r.refused || !must) return r;
        await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { skipPreflight: true })); return { ok: true, sig };
      }
    } catch (e) { return refusal(e); }
  }
}
/** unix time of the Clock sysvar */
export const clockUnix = (a: Acct | null | undefined): bigint | null => (a && a.data.length >= 40 ? a.data.readBigInt64LE(32) : null);
