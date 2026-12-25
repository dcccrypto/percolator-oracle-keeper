/**
 * rewrite/chain.ts — every request of the keeper goes through here: counted per method, charged to one budget, and never waited for longer than its time limit.
 *
 *   part      up to 100 accounts, each with the slot of the bank it came from; `twice` for the read that no round can do without
 *   fire      sign once and hand over with the node's own simulation (preflight): one request, whose refusal names the instruction. For everything that may land twice without harm
 *             (price cranks, refreshes, clearing, closing broke positions: a second one is refused by the program). `hand`: the same for urgent work on portfolios (flights.ts).
 *   simulate  the same without sending
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, PublicKey, Transaction, VersionedTransaction, type Connection, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { Bucket, RESERVE, type Need } from "./budget.js";
import { TX_MAX, errText, txSize } from "./core.js";
import { FEE_FIRST, Fees } from "./fees.js";

export interface Acct { data: Buffer; owner: PublicKey; lamports: number; slot: number }
export const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const STARVED_MS = 600_000; /** requests that a node takes at once, at least */ const STORE = 20, TIGHT_MS = 600_000;
/** a second copy of the most important read is asked for after this long without an answer */
const AGAIN_MS = 1_500, /** and this long after a refusal: a crowded gateway refuses the next one of the same moment too */ REFUSED_MS = 250;
/** for one of our own urgent transactions: what it may use (a takeover with 8 markets needs 64,000), and the fee for each million of that in millionths of a lamport. One that asks for 1,400,000 and pays nothing is the first to
 *  be left out of a full block */
/** What a crowded node answers is measured, not configured: when it refused CROWD of the last FROM_MS, a quarter of all or more (one refusal now and then is no limit), the rate is what it answered in that time; each further refusal takes a fifth of it (once in CUT_MS), but
 *  never less than what it answered since the first refusal (what it had in store is used up then): one refusal in five of a node that is hardly asked is no limit. Each second without one adds 1 %.
 *  After CALM_MS without a refusal there is no limit but the budget */
const FROM_MS = 20_000, CROWD = 3, CUT_MS = 2_000, GROW = 1.01, CALM_MS = 60_000, LEAST = 0.5, /** most requests planned for one round then */ ROUND_MOST = 20;
const crowded = (why: string) => /\b429\b|too many requests|rate limit/i.test(why);
/** a blockhash is replaced after HASH_MS; when no new one is to be had it still serves until HASH_OLD_MS (it lives 60 to 90 s) */
const HASH_MS = 20_000, HASH_OLD_MS = 45_000;
/** slots that the chain may be ahead of what the clock allows */ const LEAP = 1_000;
const RUSH_CU = 400_000, /** and how long its answer is waited for: it is sent again anyway */ RUSH_MS = 3_000;
/** what the priority fee adds to a transaction */ export const TIP_BYTES = 12;
/** what a refused transaction says: the instruction that failed (without the compute-limit one, -1 = unknown) and its custom error */
export type Fired = { ok: true; sig: string; logs?: string[]; slot?: number } | { ok: false; refused: boolean; index: number; code: number | null; why: string; logs: string[] };

export type Handed = { state: "sent"; sig: string } | { state: "unknown"; sig: string; why: string; /** the node did not answer in time: what it says when it does */ late?: Promise<Handed> } | { state: "refused"; index: number; code: number | null; why: string } | { state: "not sent"; why: string };

/** the answer, or an error after `ms` (a late answer is dropped) */
export const within = <T>(ms: number, p: Promise<T>): Promise<T> => { let h: ReturnType<typeof setTimeout>; return Promise.race([p, new Promise<never>((_, no) => { h = setTimeout(() => no(new Error(`timed out: no answer within ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(h)); };

/** does this error say that the PROGRAM refused (and not that the node or the way to it failed)? */
export function refusal(e: unknown): Extract<Fired, { ok: false }> {
  const o = e as { logs?: unknown; message?: unknown } | null, logs = Array.isArray(o?.logs) ? o.logs.map(String) : [], text = typeof e === "string" ? e : [errText(e), ...logs].join("\n");
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text), dec = /"Custom":\s*(\d+)/.exec(text), code = hex ? parseInt(hex[1], 16) : dec ? Number(dec[1]) : null;
  const at = /(?:Error processing Instruction |"InstructionError":\s*\[\s*)(\d+)/i.exec(text), known = code !== null || at !== null || /insufficient lamports|InsufficientFundsForRent/i.test(text); // (that our key can not pay is nobody's fault in there)
  return { ok: false, refused: known, index: at ? Number(at[1]) - 1 : -1, code, why: errText(e).replace(/\s+/g, " ").slice(0, 200), logs };
}
/** more than any account that this keeper parses (a portfolio has 904): a longer one is cut here, and its length is none of those that are accepted */
const MOST_BYTES = 1_024;

export class Chain {
  readonly calls: Record<string, number> = {};
  private readonly recent: number[] = [];
  readonly bucket: Bucket;
  /** the same without what is spent for markets of users: what our own markets may still do does not depend on how many of the others there are */ readonly own: Bucket;
  /** what the node itself has left: nodes count by the second and hold little in store, however much of the minute is saved up */ readonly pace: Bucket;
  /** the priority fee of each market */ readonly fees: Fees;
  /** transactions that show no effect, and their market: did they land? (launch.ts asks) */ readonly unsure = new Map<string, { market: string; slot: number }>();
  /** since the last transaction that the node took: how many it did not, since when, and what it said */ failed: { n: number; sinceMs: number; why: string } | null = null;
  /** newest bank any answer came from */
  slot = 0;
  private bh: { blockhash: string; lastValid: number; atMs: number } | null = null; private asking: Promise<{ blockhash: string; lastValid: number; atMs: number }> | null = null; private nonce = 0;
  constructor(readonly o: { conn: Connection; payer: Keypair; now: () => number; perMin?: number; timeoutMs?: number; cu?: number; feeMost?: number; /** (keeper.ts) tell our own bursts from a node that answers little; launch.ts takes every refusal for the latter and slows down */ bursts?: boolean }) { this.fees = new Fees(o.now, o.feeMost); this.bucket = new Bucket(o.perMin ?? 60, Math.max(20, o.perMin ?? 60), o.now); this.own = new Bucket(this.bucket.perMin, this.bucket.size, o.now); this.pace = new Bucket(this.bucket.perMin, Math.max(STORE, this.bucket.perMin / 60), o.now); }

  private readonly had = new Map<string, number>();
  /** may something of this kind be done now? When the budget never recovers, once every 10 minutes all the same: nothing is put off for ever.
   *  `id` = who asks: two duties of one kind each have their own ten minutes (the first one used up the turn of the second) */
  room(need: Need, id: string = need, of: Bucket = this.own): boolean { const t = this.o.now(), last = this.had.get(id); if (last === undefined) this.had.set(id, t); if (of.fill < RESERVE[need] && t - (last ?? t) < STARVED_MS) return false; this.had.set(id, t); return true; }
  /** requests in the last minute */
  get perMinute(): number { const t = this.o.now() - 60_000; while (this.recent.length && this.recent[0] < t) this.recent.shift(); return this.recent.length; }
  private readonly answers: number[] = []; private readonly refusals: number[] = []; private limit: { rate: number; sinceMs: number; atMs: number; cutMs: number; refusedMs: number } | null = null; private roundMs = -Infinity; private left_ = Infinity; private count = 0;
  /** answers that a round needs, by what the last rounds asked: one refusal in five is no reason to ask less */ get perRound(): number { return this.mean * 0.8; } private mean = 0;
  /** how often the node said that it is asked too much */ crowds = 0;
  /** requests that the node takes at once: unknown (null) until it refuses one as too many, and again ten minutes after the last time */ get store(): number | null { return this.o.now() - this.tightMs < TIGHT_MS ? this.pace.level : null; } private tightMs = -Infinity;
  private said429(): void {
    // More than a node with our budget has in store: that says nothing about how much it answers in a minute, except that it is not more than the budget
    const t = this.o.now(), over = !!this.o.bursts && this.pace.level < 0, least = over ? this.bucket.perMin / 60 : LEAST; this.tightMs = t; this.crowds++; if (over) { this.pace.zero(); if (this.recent.filter((x) => x > t - FROM_MS).length * 60_000 <= this.bucket.perMin * FROM_MS) return; }
    while (this.answers[0] < t - FROM_MS) this.answers.shift(); this.refusals.push(t); while (this.refusals[0] < t - FROM_MS) this.refusals.shift(); const now = this.rate, l = this.limit, per = (n: number) => Math.max(least, (n * 1_000) / FROM_MS), empty = () => { this.bucket.empty(); this.own.empty(); }; if (!l || now === null) { const n = this.refusals.length; if (n < CROWD || n * 3 < this.answers.length) return; empty(); this.limit = { rate: per(this.answers.length), sinceMs: t, atMs: t, cutMs: t, refusedMs: t }; return; }
    empty(); l.rate = now; l.atMs = t; l.refusedMs = t; if (t - l.cutMs >= CUT_MS) { l.rate = Math.min(l.rate, Math.max(per(this.answers.filter((x) => x > l.sinceMs).length), l.rate * 0.8)); l.cutMs = t; }
  }
  /** requests a second that the node answers now; null = it refuses none */
  get rate(): number | null { const l = this.limit, t = this.o.now(); if (!l) return null; if (t - l.refusedMs >= CALM_MS) { this.limit = null; return null; } return l.rate * GROW ** ((t - Math.max(l.atMs, l.cutMs)) / 1_000); }
  /** a round begins: with a crowded node it may ask what the node has answered since the last one, and no less than what a round needs at all */
  begin(): void { const t = this.o.now(), r = this.rate; this.left_ = r === null ? Infinity : Math.max(5, Math.min(ROUND_MOST, Math.floor((r * Math.min(10_000, t - this.roundMs)) / 1_000))); this.roundMs = t; this.mean += (this.count - this.mean) * 0.3; this.count = 0; }
  /** requests made in this round so far */
  get asked(): number { return this.count; }
  /** requests left in this round */
  get left(): number { return this.left_; }
  /** how much longer than usual an answer may take now, 1 to 3: a crowded gateway answers after 10 s, and giving up at 8 every time means that nothing ever works; one quick answer brings it back */
  private slack = 1;
  async call<T>(method: string, f: (c: Connection) => Promise<T>, limit?: number): Promise<T> {
    this.calls[method] = (this.calls[method] ?? 0) + 1; this.recent.push(this.o.now()); this.bucket.take(); this.own.take(); this.pace.take(); this.left_--; this.count++; const base = this.o.timeoutMs ?? 8_000, ms = limit ?? base * this.slack, t = performance.now();
    try { const x = await within(ms, Promise.resolve().then(() => f(this.o.conn))); if (limit === undefined && performance.now() - t < base / 2) this.slack = 1; this.answers.push(this.o.now()); while (this.answers[0] < this.o.now() - FROM_MS) this.answers.shift(); return x; }
    catch (e) { if (crowded(errText(e))) this.said429(); if (limit === undefined && performance.now() - t >= ms * 0.95) this.slack = Math.min(3, this.slack + 1); throw e; }
  }
  /** `n` requests that were or will be made are for markets of users */
  theirs(n: number): void { this.own.take(-n); }
  see(slot: unknown): void { if (typeof slot === "number" && slot > this.slot && !this.absurd(slot)) { this.slot = slot; this.slotMs = this.o.now(); } }
  private slotMs = 0; private leaps = 0; private askedMs = 0;
  /** a bank that the chain cannot have reached since the last answer: believed only when three answers in a row say so. One faulty answer would make every true one look old */
  private absurd(slot: number): boolean { if (!this.slot || slot <= this.slot + LEAP + (this.o.now() - this.slotMs) / 150) { this.leaps = 0; return false; } return ++this.leaps < 3; }

  /** at most 100 accounts in one request; one that does not exist is null. Of each only the first `MOST_BYTES`: anybody can name an account of 10 MB in a launch of his own, and the answer would never come */
  async part(keys: readonly PublicKey[]): Promise<{ slot: number; accts: Map<string, Acct | null> }> {
    const r = await this.call("getMultipleAccounts", (c) => c.getMultipleAccountsInfoAndContext([...keys], { commitment: "confirmed", dataSlice: { offset: 0, length: MOST_BYTES } })), slot = r.context.slot; this.see(slot); if (slot > this.slot) throw new Error(`the node names bank ${slot}, the chain is at about ${this.slot}`);
    return { slot, accts: new Map(keys.map((k, i) => { const a = r.value[i]; return [k.toBase58(), a ? { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports, slot } : null]; })) };
  }
  /** the same, asked a second time when the first copy fails or is late: the first good answer counts */
  async twice(keys: readonly PublicKey[]): Promise<{ slot: number; accts: Map<string, Acct | null> }> {
    return this.again(() => this.part(keys));
  }
  private async again<T>(ask: () => Promise<T>): Promise<T> {
    const runs = [ask()]; let refused = false; for (const ms of [AGAIN_MS, 2 * AGAIN_MS]) { // the third one only when the second is silent, and never for a node that refuses because it has too much to do
      let failed = false, h!: ReturnType<typeof setTimeout>; const last = runs.at(-1)!, late = new Promise<false>((r) => { h = setTimeout(() => r(false), ms); }), bad = last.then(() => true, (e) => new Promise<boolean>((r) => { failed = true; if (crowded(errText(e))) refused = true; setTimeout(() => r(false), REFUSED_MS); }));
      const ok = await Promise.race([...runs.slice(0, -1).map((x) => x.then(() => true, () => new Promise<boolean>(() => undefined))), bad, late]); clearTimeout(h); if (ok || (runs.length > 1 && (failed || refused))) break; runs.push(ask());
    } return Promise.any(runs).catch((e: AggregateError) => { throw e.errors.at(-1); });
  }

  /** a blockhash lives about 60 s: one serves for 20 s. Two transactions never have the same bytes, because each asks for another compute limit */
  async blockhash(): Promise<{ blockhash: string; lastValid: number }> {
    if (this.bh && this.o.now() - this.bh.atMs <= HASH_MS) return this.bh; const old = this.bh, good = !!old && this.o.now() - old.atMs <= HASH_OLD_MS, one = () => this.call("getLatestBlockhash", (c) => c.getLatestBlockhash("confirmed"));
    if (!this.asking) { this.askedMs = this.o.now(); this.asking = (good ? one() : this.again(one)).then((r) => (this.bh = { blockhash: r.blockhash, lastValid: r.lastValidBlockHeight, atMs: this.o.now() })).finally(() => { this.asking = null; }); } // many at once share one question
    if (!good) return this.asking; // the old one is still good: the new one is waited for as long as an answer usually takes, and no longer
    const asked = this.asking, left = AGAIN_MS - (this.o.now() - this.askedMs); asked.catch(() => undefined); if (left <= 0) return old!; let h!: ReturnType<typeof setTimeout>;
    return Promise.race([asked.catch(() => (this.bh === old ? old! : asked)), new Promise<NonNullable<typeof old>>((r) => { h = setTimeout(() => r(old!), left); })]).finally(() => clearTimeout(h));
  }
  dropBlockhash(): void { this.bh = null; }
  /** `rush`: one of our own urgent ones. (The fee stands last, so that the number of an instruction says the same with and without it) */
  private tx(ixs: readonly TransactionInstruction[], blockhash: string, rush: boolean, fee: number, cu = RUSH_CU): Transaction {
    this.nonce = (this.nonce + 1) % 5_000; const tip = (rush || fee > FEE_FIRST) && fee > 0 && txSize(ixs, this.o.payer.publicKey) + TIP_BYTES <= TX_MAX ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee })] : [];
    return new Transaction({ feePayer: this.o.payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: (rush ? cu : this.o.cu ?? 1_400_000) - this.nonce }), ...ixs, ...tip);
  }
  async build(ixs: readonly TransactionInstruction[], rush = false, fee = this.fees.first): Promise<{ tx: Transaction; lastValid: number }> { const b = await this.blockhash(); return { tx: this.tx(ixs, b.blockhash, rush, fee), lastValid: b.lastValid }; }

  /** (the node puts in a blockhash of its own) */
  async simulate(ixs: readonly TransactionInstruction[], rush = false, limit?: number): Promise<Fired> {
    try {
      const tx = this.tx(ixs, PublicKey.default.toBase58(), rush, this.fees.first), r = await this.call("simulateTransaction", (c) => c.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { replaceRecentBlockhash: true, sigVerify: false, commitment: "confirmed" }), limit);
      this.see(r.context?.slot); const logs = r.value.logs ?? [];
      if (!r.value.err) return { ok: true, sig: "", logs, slot: r.context?.slot };
      return { ...refusal(JSON.stringify(r.value.err)), logs };
    } catch (e) { return refusal(e); }
  }
  /**
   * Hands over one urgent transaction with the node's own simulation, in one request. "sent": the node took it. "refused": the program would refuse it, `index` says which instruction; it is not on its way. "unknown": no
   * verdict came back, it may land. "not sent": no blockhash, or the node had too many requests. Without a verdict the same bytes go once more without asking for one: the program judges when it lands
   */
  async hand(ixs: readonly TransactionInstruction[], cu: number, /** micro-lamports a unit */ fee = this.fees.first): Promise<Handed> {
    for (let again = false; ; again = true) {
      let raw: Buffer, sig: string; try { const { blockhash } = await this.blockhash(), tx = this.tx(ixs, blockhash, true, fee, Math.min(1_400_000, cu + 5_000)); tx.sign(this.o.payer); raw = tx.serialize(); sig = bs58.encode(tx.signature!); } catch (e) { return { state: "not sent", why: errText(e).slice(0, 160) }; }
      let asked: Promise<unknown> | null = null; const push = (o: object) => this.call("sendTransaction", (c) => (asked = Promise.resolve(c.sendRawTransaction(raw, o))), RUSH_MS);
      try { await push({ preflightCommitment: "processed" }); return { state: "sent", sig }; } catch (e) {
        const r = refusal(e); if (/already been processed|AlreadyProcessed/i.test(r.why)) return { state: "sent", sig }; if (r.refused) return { state: "refused", index: r.index, code: r.code, why: r.why };
        if (/blockhash not found|BlockhashNotFound/i.test(r.why) && !again) { this.dropBlockhash(); continue; } if (crowded(r.why) || /prior credit|insufficient funds for fee|InsufficientFundsForFee/i.test(r.why)) return { state: "not sent", why: r.why }; const late = /timed out/i.test(r.why);
        if (late) return { state: "unknown", sig, why: r.why, late: (asked as Promise<unknown> | null)?.then((): Handed => ({ state: "sent", sig }), (x): Handed => { const y = refusal(x); return y.refused ? { state: "refused", index: y.index, code: y.code, why: y.why } : { state: "unknown", sig, why: y.why }; }) }; try { await push({ skipPreflight: true }); return { state: "sent", sig }; } catch (e2) { return { state: "unknown", sig, why: errText(e2).slice(0, 160) }; }
      }
    }
  }
  /** `must`: when the node gives no verdict (an outage, a node behind) the same bytes are handed over once more without asking for one: the program judges them */
  async fire(ixs: readonly TransactionInstruction[], must = false, rush = false, /** micro-lamports a unit */ fee = this.fees.first): Promise<Fired> {
    const r = await this.once(ixs, must, rush, fee); if (r.ok) this.failed = null; else this.failed = { n: (this.failed?.n ?? 0) + 1, sinceMs: this.failed?.sinceMs ?? this.o.now(), why: r.why }; return r;
  }
  /** the chain never saw it: the next one for this market offers more, on a new blockhash */
  lost(market: string, slot: number): void { this.fees.miss(market, slot); this.dropBlockhash(); }
  private async once(ixs: readonly TransactionInstruction[], must: boolean, rush: boolean, fee: number): Promise<Fired> {
    try {
      for (let again = false; ; again = true) { const { tx } = await this.build(ixs, rush, fee); tx.sign(this.o.payer); const raw = tx.serialize(), sig = bs58.encode(tx.signature!);
      try { await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { preflightCommitment: "confirmed" }), rush ? RUSH_MS : undefined); return { ok: true, sig }; } catch (e) {
        const r = refusal(e); if (/blockhash not found|BlockhashNotFound/i.test(r.why)) { this.dropBlockhash(); if (again) return r; continue; } // (sent as it is it could never land)
        if (r.refused || !must || crowded(r.why)) return r;
        await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { skipPreflight: true }), rush ? RUSH_MS : undefined); return { ok: true, sig };
      } }
    } catch (e) { return refusal(e); }
  }
}
/** unix time of the Clock sysvar */
export const clockUnix = (a: Acct | null | undefined): bigint | null => (a && a.data.length >= 40 ? a.data.readBigInt64LE(32) : null);
