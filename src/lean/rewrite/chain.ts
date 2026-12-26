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
import { FEE_FIRST, Fees } from "./fees.js";

export interface Acct { data: Buffer; owner: PublicKey; lamports: number; slot: number }
export const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const STARVED_MS = 600_000;
/** a second copy of the most important read is asked for after this long without an answer */
const AGAIN_MS = 1_500, /** and this long after a refusal: a crowded gateway refuses the next one of the same moment too */ REFUSED_MS = 250;
/** for one of our own urgent transactions: what it may use (a takeover with 8 markets needs 64,000), and the fee for each million of that in millionths of a lamport. One that asks for 1,400,000 and pays nothing is the first to
 *  be left out of a full block */
/** What a crowded node answers is measured, not configured: when it refused CROWD of the last FROM_MS, a quarter of all or more (one refusal now and then is no limit), the rate is what it answered in that time, and at first no less than four fifths of the budget when it answered a second's worth of that just now (a keeper that had little to do was refused for its first burst, and took a node that answers 4 a second for one of 1, just when all fell); each further refusal takes a fifth of it (once in CUT_MS), but
 *  never less than what it answered since the first refusal (what it had in store is used up then): one refusal in five of a node that is hardly asked is no limit. Each second without one adds 1 %.
 *  After CALM_MS without a refusal there is no limit but the budget */
const FROM_MS = 20_000, CROWD = 3, CUT_MS = 2_000, GROW = 1.01, CALM_MS = 60_000, LEAST = 0.5, /** most requests planned for one round then */ ROUND_MOST = 20;
/** no answer is this many slots before all others, and no cluster makes slots faster than this */
const AHEAD = 40, /** a good node is not further ahead than this of one that lags (its own health check fails long before) */ NEAR = 300, FAST_MS = 100, VOTES = 60, VOTES_MS = 12_000, PATIENCE = 8, PATIENCE_MOST = 40;
const crowded = (why: string) => /\b429\b|too many requests|rate limit/i.test(why);
/** a blockhash is replaced after HASH_MS; when no new one is to be had it still serves until HASH_OLD_MS. It lives for 150 slots: 36 s on devnet with 239 ms each, 32 s with 216, and what is signed with it has to land in that time too */
const HASH_MS = 20_000, HASH_OLD_MS = 25_000;
const RUSH_CU = 400_000, /** and how long its answer is waited for: it is sent again anyway */ RUSH_MS = 3_000;
/** what the priority fee adds to a transaction */ export const TIP_BYTES = 12;
/** what a refused transaction says: the instruction that failed (without the compute-limit one, -1 = unknown) and its custom error */
export type Fired = { ok: true; sig: string; logs?: string[]; slot?: number } | { ok: false; refused: boolean; index: number; code: number | null; why: string; logs: string[] };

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
  /** the priority fee of each market */ readonly fees: Fees;
  /** transactions that show no effect, and their market: did they land? (launch.ts asks) */ readonly unsure = new Map<string, { market: string; slot: number; price?: boolean }>();
  /** since the last transaction that the node took: how many it did not, since when, and what it said */ failed: { n: number; sinceMs: number; why: string } | null = null;
  /** newest bank any answer came from */
  slot = 0;
  private bh: { blockhash: string; lastValid: number; atMs: number } | null = null; private asking: Promise<{ blockhash: string; lastValid: number; atMs: number }> | null = null; private once = false; private askedMs = 0; private nonce = 0;
  constructor(readonly o: { conn: Connection; payer: Keypair; now: () => number; perMin?: number; timeoutMs?: number; cu?: number; feeMost?: number }) { this.fees = new Fees(o.now, o.feeMost); this.bucket = new Bucket(o.perMin ?? 60, Math.max(20, o.perMin ?? 60), o.now); this.own = new Bucket(this.bucket.perMin, this.bucket.size, o.now); }

  private readonly had = new Map<string, number>();
  /** may something of this kind be done now? When the budget never recovers, once every 10 minutes all the same: nothing is put off for ever.
   *  `id` = who asks: two duties of one kind each have their own ten minutes (the first one used up the turn of the second) */
  room(need: Need, id: string = need, of: Bucket = this.own): boolean { const t = this.o.now(), last = this.had.get(id); if (last === undefined) this.had.set(id, t); if (of.fill < RESERVE[need] && t - (last ?? t) < STARVED_MS) return false; this.had.set(id, t); return true; }
  /** requests in the last minute */
  get perMinute(): number { const t = this.o.now() - 60_000; while (this.recent.length && this.recent[0] < t) this.recent.shift(); return this.recent.length; }
  private readonly answers: number[] = []; private readonly refusals: number[] = []; private limit: { rate: number; sinceMs: number; atMs: number; cutMs: number; refusedMs: number } | null = null; private roundMs = -Infinity; private left_ = Infinity; private count = 0;
  /** answers that a round needs, by what the last rounds asked: one refusal in five is no reason to ask less */ get perRound(): number { return this.asked * 0.8; } private asked = 0;
  /** how often the node said that it is asked too much */ crowds = 0;
  private said429(): void {
    const t = this.o.now(); this.crowds++; while (this.answers[0] < t - FROM_MS) this.answers.shift(); this.refusals.push(t); while (this.refusals[0] < t - FROM_MS) this.refusals.shift(); const now = this.rate, l = this.limit, per = (n: number) => Math.max(LEAST, (n * 1_000) / FROM_MS), empty = () => { this.bucket.empty(); this.own.empty(); }; if (!l || now === null) { const n = this.refusals.length; if (n < CROWD || n * 3 < this.answers.length) return; empty(); const each = this.bucket.perMin / 60, busy = this.answers.filter((x) => x > t - CUT_MS).length >= each; this.limit = { rate: Math.max(per(this.answers.length), busy ? each * 0.8 : 0), sinceMs: t, atMs: t, cutMs: t, refusedMs: t }; return; }
    empty(); l.rate = now; l.atMs = t; l.refusedMs = t; if (t - l.cutMs >= CUT_MS) { l.rate = Math.max(per(this.answers.filter((x) => x > l.sinceMs).length), l.rate * 0.8); l.cutMs = t; }
  }
  /** requests a second that the node answers now; null = it refuses none */
  get rate(): number | null { const l = this.limit, t = this.o.now(); if (!l) return null; if (t - l.refusedMs >= CALM_MS) { this.limit = null; return null; } return l.rate * GROW ** ((t - Math.max(l.atMs, l.cutMs)) / 1_000); }
  /** a round begins: with a crowded node it may ask what the node has answered since the last one, and no less than what a round needs at all */
  begin(): void { const t = this.o.now(), r = this.rate; this.left_ = r === null ? Infinity : Math.max(5, Math.min(ROUND_MOST, Math.floor((r * Math.min(10_000, t - this.roundMs)) / 1_000))); this.roundMs = t; this.asked += (this.count - this.asked) * 0.3; this.count = 0; }
  /** requests left in this round */
  get left(): number { return this.left_; }
  /** how much longer than usual an answer may take now, 1 to 3: a crowded gateway answers after 10 s, and giving up at 8 every time means that nothing ever works; one quick answer brings it back */
  private slack = 1;
  async call<T>(method: string, f: (c: Connection) => Promise<T>, limit?: number): Promise<T> {
    this.calls[method] = (this.calls[method] ?? 0) + 1; this.recent.push(this.o.now()); this.bucket.take(); this.own.take(); this.left_--; this.count++; const base = this.o.timeoutMs ?? 8_000, ms = limit ?? base * this.slack, t = performance.now();
    try { const x = await within(ms, Promise.resolve().then(() => f(this.o.conn))); if (limit === undefined && performance.now() - t < base / 2) this.slack = 1; this.answers.push(this.o.now()); while (this.answers[0] < this.o.now() - FROM_MS) this.answers.shift(); return x; }
    catch (e) { if (crowded(errText(e))) this.said429(); if (limit === undefined && performance.now() - t >= ms * 0.95) this.slack = Math.min(3, this.slack + 1); throw e; }
  }
  /** `n` requests that were or will be made are for markets of users */
  theirs(n: number): void { this.own.take(-n); }
  private slotMs = -Infinity; private odd: { slot: number; ms: number; firstMs: number; n: number } | null = null; /** what the last answers said about the newest slot since it was last set by one far from it: 1 far ahead, 0 about there, -1 far behind. As many as came in 12 s, and at least the last 60 of a minute and a half */ private votes: { ms: number; v: 1 | 0 | -1 }[] = [];
  private vote(v: 1 | 0 | -1): void { const t = this.o.now(), l = this.votes; l.push({ ms: t, v }); while (l[0].ms < t - VOTES_MS && (l.length > VOTES || l[0].ms < t - 90_000)) l.shift(); }
  private share(v: 1 | 0 | -1): number { return this.votes.filter((x) => x.v === v).length / Math.max(1, this.votes.length); } /** how often the newest bank turned out to be one that never was */ resets = 0;
  /** The bank of an answer. false: it can not be there yet (another cluster behind the same gateway, a broken node). With one such answer every price looked hours old and nothing was sent any more, so it is not used. It is believed when for two seconds
   *  nearly half of all answers say so, or all of them do. And when most answers of ten seconds are far below the newest one, that one was wrong: single answers near it do not save it. (One node of five that was 200 slots ahead was believed after three answers, and
   *  each new one of its own kept it: no price was young enough for any stop) */
  see(slot: unknown, /** (a message of the websocket: hundreds of them come from one node, so they have no vote) */ told = false): boolean {
    if (typeof slot !== "number" || !Number.isFinite(slot)) return true; const t = this.o.now(), far = (from: number, ms: number) => slot > from + AHEAD + Math.max(0, t - ms) / FAST_MS;
    /* An answer that is believed speaks against those that were ahead of it. (Not when they were not that far: then the lower ones may be wrong. Behind one address a node that lags answered in turn with a good one, and the good one was never believed) */ const calm = () => { const o = this.odd; if (o && (slot >= o.slot - AHEAD || o.slot > this.slot + NEAR || t - o.ms > 10_000)) this.odd = null; };
    if (slot <= this.slot) {
      calm(); if (this.slot - slot <= AHEAD) { if (!told) this.vote(0); return true; } if (told) return true; this.vote(-1); const low = this.votes.filter((x) => x.v < 0);
      if (low.length >= 5 && t - low[0].ms >= 10_000 && this.share(0) < 0.35) { this.slot = slot; this.slotMs = t; this.votes = []; this.resets++; for (const l of [this.unsure, this.doubt]) for (const x of l.values()) x.slot = Math.min(x.slot, slot); } return true;
    }
    if (this.slot > 0 && far(this.slot, this.slotMs)) {
      if (told) return false;
      const o = this.odd; if (o && slot >= o.slot - AHEAD && !far(o.slot, o.ms)) { o.n++; o.slot = Math.max(o.slot, slot); o.ms = t; } else this.odd = { slot, ms: t, firstMs: t, n: 1 }; this.vote(1); const { n, firstMs } = this.odd!;
      if (n < 3 || t - firstMs < 2_000 || (this.share(1) < 0.45 && !(n >= 5 && this.votes.every((x) => x.v > 0 || x.ms < firstMs)))) return false; this.votes = [];
    } else if (!told) this.vote(0);
    this.slot = slot; this.slotMs = t; calm(); return true;
  }

  /** May an account that the websocket shows for this slot be used? It is told before the bank is confirmed, so it can be further ahead than an answer; then it does not move our clock */
  told(slot: number): boolean { return (this.slot > 0 && slot > this.slot + AHEAD && slot <= this.slot + NEAR) || this.see(slot, true); }

  /** at most 100 accounts in one request; one that does not exist is null. Of each only the first `MOST_BYTES`: anybody can name an account of 10 MB in a launch of his own, and the answer would never come */
  async part(keys: readonly PublicKey[]): Promise<{ slot: number; accts: Map<string, Acct | null> }> {
    const r = await this.call("getMultipleAccounts", (c) => c.getMultipleAccountsInfoAndContext([...keys], { commitment: "confirmed", dataSlice: { offset: 0, length: MOST_BYTES } })), slot = r.context.slot; if (!Array.isArray(r.value) || r.value.length !== keys.length) throw new Error(`an answer about ${r.value?.length ?? 0} of ${keys.length} accounts`); /* (the others are not gone) */ if (!this.see(slot)) throw new Error(`an answer for slot ${slot}, the newest is ${this.slot}`);
    return { slot, accts: new Map(keys.map((k, i) => { const a = r.value[i]; return [k.toBase58(), a ? { data: Buffer.from(a.data), owner: a.owner, lamports: a.lamports, slot } : null]; })) };
  }
  /** the same, asked a second time when the first copy fails or is late: the first good answer counts */
  async twice(keys: readonly PublicKey[]): Promise<{ slot: number; accts: Map<string, Acct | null> }> {
    return this.again(() => this.part(keys));
  }
  /** a part that fails is asked for once more at once (another node may answer), but not a node that has too much to do */
  async retry(keys: readonly PublicKey[]): Promise<{ slot: number; accts: Map<string, Acct | null> }> { return this.part(keys).catch((e) => { if (crowded(errText(e))) throw e; return this.part(keys); }); }
  /** a third copy goes out when the second is silent too, never to a node that refuses because it has too much to do. (Two silent ones were 8 s without anything) */
  private async again<T>(ask: () => Promise<T>): Promise<T> {
    const runs = [ask()]; let full = false; for (const ms of [AGAIN_MS, 2 * AGAIN_MS]) {
      let failed = false, h!: ReturnType<typeof setTimeout>; const late = new Promise<false>((r) => { h = setTimeout(() => r(false), ms); }), last = runs.at(-1)!.then(() => true, (e) => new Promise<boolean>((r) => { failed = true; if (crowded(errText(e))) full = true; setTimeout(() => r(false), REFUSED_MS); }));
      const ok = await Promise.race([...runs.slice(0, -1).map((x) => x.then(() => true, () => new Promise<boolean>(() => undefined))), last, late]); clearTimeout(h); if (ok || (runs.length > 1 && (failed || full))) break; runs.push(ask());
    } return Promise.any(runs).catch((e: AggregateError) => { throw e.errors.at(-1); });
  }

  /** a blockhash lives about 60 s: one serves for 20 s. Two transactions never have the same bytes, because each asks for another compute limit */
  async blockhash(): Promise<{ blockhash: string; lastValid: number }> {
    if (this.bh && this.o.now() - this.bh.atMs <= HASH_MS) return this.bh; const old = this.bh, good = !!old && this.o.now() - old.atMs <= HASH_OLD_MS, one = () => this.call("getLatestBlockhash", (c) => c.getLatestBlockhash("confirmed"));
    if (!this.asking || (!good && this.once)) { this.askedMs = this.o.now(); this.once = good; const p: Promise<NonNullable<typeof old>> = (good ? one() : this.again(one)).then((r) => (this.bh = { blockhash: r.blockhash, lastValid: r.lastValidBlockHeight, atMs: this.o.now() })).finally(() => { if (this.asking === p) this.asking = null; }); this.asking = p; p.catch(() => undefined); } // many at once share one question. (One that was asked while the old one still served is asked only once: who has none left does not wait for that)
    if (!good) return this.asking; // the old one still serves: the new one is waited for as long as an answer usually takes, and no longer (a question without an answer stopped all sending for 8 s)
    const asked = this.asking, left = AGAIN_MS - (this.o.now() - this.askedMs); asked.catch(() => undefined); if (left <= 0) return old!; let h!: ReturnType<typeof setTimeout>;
    return Promise.race([asked.catch(() => (this.bh === old ? old! : this.blockhash())), new Promise<NonNullable<typeof old>>((r) => { h = setTimeout(() => r(old!), left); })]).finally(() => clearTimeout(h));
  }
  dropBlockhash(): void { this.bh = null; }
  /** `rush`: one of our own urgent ones. (The fee stands last, so that the number of an instruction says the same with and without it) */
  private tx(ixs: readonly TransactionInstruction[], blockhash: string, rush: boolean, fee: number): Transaction {
    this.nonce = (this.nonce + 1) % 5_000; const tip = (rush || fee > FEE_FIRST) && fee > 0 && txSize(ixs, this.o.payer.publicKey) + TIP_BYTES <= TX_MAX ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee })] : [];
    return new Transaction({ feePayer: this.o.payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: (rush ? RUSH_CU : this.o.cu ?? 1_400_000) - this.nonce }), ...ixs, ...tip);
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
  /** `must`: when the node gives no verdict (an outage, a node behind) the same bytes are handed over once more without asking for one: the program judges them */
  async fire(ixs: readonly TransactionInstruction[], must = false, rush = false, /** micro-lamports a unit */ fee = this.fees.first): Promise<Fired> {
    const r = await this.hand(ixs, must, rush, fee); if (r.ok) this.failed = null; else this.failed = { n: (this.failed?.n ?? 0) + 1, sinceMs: this.failed?.sinceMs ?? this.o.now(), why: r.why }; return r;
  }
  /** Slots until a transaction that the node does not know counts as lost. Where one landed much later, then longer for that market (`landed`): the others offer more as soon as before */ patience(market: string): number { return this.patient.get(market)?.slots ?? PATIENCE; } private readonly patient = new Map<string, { slots: number; ms: number }>();
  /** those that counted as lost: asked for once more later on */ readonly doubt = new Map<string, { market: string; slot: number; /** its fee was raised for it */ more?: boolean; price?: boolean }>();
  /** the chain never saw it: the next one for this market offers more, on a new blockhash */
  lost(market: string, slot: number, sig?: string, sent = slot, /** a price update: they are sent all the time (fees.ts `fate`) */ price = false): void { let more = true; if (price) more = this.fees.fate(market, true, slot); else this.fees.miss(market, slot); this.dropBlockhash(); if (sig && this.doubt.size < 200) this.doubt.set(sig, { market, slot: sent, more, price }); }
  /** it was not lost, the node only said so too early: that loss does not count, and we wait longer there from now on */
  landed(market: string, slots: number, more = true, price = false): void { this.fees.undo(market, more, price); if (this.patient.size >= 2_000) this.patient.clear(); this.patient.set(market, { slots: Math.min(PATIENCE_MOST, Math.max(this.patience(market), slots + 2)), ms: this.o.now() }); }
  /** (a node that is quick again is believed again) */ calm(): void { for (const [k, x] of this.patient) if (this.o.now() - x.ms > 600_000) this.patient.delete(k); }
  private async hand(ixs: readonly TransactionInstruction[], must: boolean, rush: boolean, fee: number): Promise<Fired> {
    try {
      for (let again = false; ; again = true) { const { tx } = await this.build(ixs, rush, fee); tx.sign(this.o.payer); const raw = tx.serialize(), sig = bs58.encode(tx.signature!);
      try { await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { preflightCommitment: "confirmed" }), rush ? RUSH_MS : undefined); return { ok: true, sig }; } catch (e) {
        const r = refusal(e); if (/blockhash not found|BlockhashNotFound/i.test(r.why)) { this.dropBlockhash(); if (again) return r; continue; } // (sent as it is it could never land)
        if (r.refused || !must || crowded(r.why) || /simulation failed/i.test(r.why)) return r; /* (the node did give a verdict) */
        await this.call("sendTransaction", (c) => c.sendRawTransaction(raw, { skipPreflight: true }), rush ? RUSH_MS : undefined); return { ok: true, sig };
      } }
    } catch (e) { return refusal(e); }
  }
}
/** unix time of the Clock sysvar */
export const clockUnix = (a: Acct | null | undefined): bigint | null => (a && a.data.length >= 40 ? a.data.readBigInt64LE(32) : null);
