/**
 * fast-pusher.ts — the Pyth pusher built for latency (fast-price-1224). Same programs and same feed accounts as pyth-pusher.ts, different timing:
 *
 *  - It WATCHES Hermes (one request for all feeds, every `watchMs`) and posts a feed when it moved `moveBps` from what is on chain, or when
 *    `maxGapMs` passed since its last post. The payload fetched to decide is the payload that is posted: no second fetch.
 *  - A round is two steps on the critical path, not four: tx A = [close the last round's scratch] create + init + the first part of the VAA;
 *    tx B = the rest of the VAA + verify + the most urgent update(s). Updates that do not fit B go out in parallel after B. Nobody waits for a
 *    close (it rides in the next round's tx A) and nobody waits for a read (blockhash, rent and the on-chain publish time are cached).
 *  - The VAA is cut to the guardian quorum (13 signatures) when Hermes sends more: fewer bytes, fewer transactions.
 *  - Each round has its own scratch account (slot), so a second feed that moves while the first is in flight does not queue behind it.
 *  - Confirmations are read from one place (the gateway's websocket plane answers getSignatureStatuses locally); no per-step sleeps.
 * Everything is permissionless and costs only the transaction fee plus rent that comes back with the close.
 */
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, type Connection, type TransactionInstruction } from "@solana/web3.js";
import {
  classifyPythScratch, derivePythPriceFeedAccount, encodedVaaAddress, fetchHermesLatest, maskPythSecrets, parsePriceUpdateV2, PYTH_POST_CU,
  PYTH_WORMHOLE_PROGRAM_ID, pythUpdatePriceFeed, trimVaaSignatures, wormholeCloseEncodedVaa, wormholeInitEncodedVaa, wormholeVerifyEncodedVaaV1, wormholeWriteEncodedVaa,
  type PythAccumulatorUpdate, type PythFeedUpdate, type PythScratchState,
} from "./vendor/percolator-cli/lean/pyth.js";

export interface FastFeed { name: string; feedId: string; pda: string }
export interface FastConfig {
  /** post when the Hermes price differs from the on-chain one by this many bps */
  moveBps: number;
  /** post at least this often per feed (ms), whatever the price did */
  maxGapMs: number;
  /** never post the same feed more often than this (ms): Hermes publish times are whole seconds, a second post inside one second carries nothing new */
  minGapMs: number;
  /** budget guard: never START a round (any feed) sooner than this after the last one (ms; 0 = off). Caps requests and SOL a day whatever the market does. */
  minRoundGapMs: number;
  /** the same guard for a round that carries a feed that MOVED (moveBps from the chain): a jump should not wait for the timer spacing (ms; 0 = use minRoundGapMs) */
  minMoveRoundGapMs: number;
  /** cap on rounds that carry a MOVED feed in any 60 minutes (0 = off). Beyond it only timers post, so the budget holds whatever the market does and the price never freezes. */
  maxMoveRoundsPerHour: number;
  /** an RPC call that has not answered after this long fails (ms): a hung socket must not keep a round and its slot busy for ever */
  rpcTimeoutMs: number;
  /** at a stop: wait this long for rounds in flight (ms) */
  stopWaitMs: number;
  /** Hermes poll period (ms) */
  watchMs: number;
  /** scratch accounts = most rounds in flight at once */
  slots: number;
  /** guardian signatures to keep in the VAA (the quorum of the mainnet guardian set is 13) */
  keepSigs: number;
  /** getSignatureStatuses poll period while a transaction is unconfirmed (ms) */
  pollMs: number;
  /** re-send the same signed bytes this often while unconfirmed (ms) */
  rebroadcastMs: number;
  /** a transaction not confirmed after this long fails the round (ms) */
  confirmTimeoutMs: number;
  /** re-read the on-chain feeds this often (ms): finds posts by other pushers */
  resyncMs: number;
  /** a feed this fraction of the way to its move or timer rides along in a round that goes out anyway (0 = never) */
  withFrac: number;
  /** blockhash reused for this long (ms). A blockhash lives 150 slots: 36 s at devnet's measured 0.238 s a slot (60 s at 0.4 s), so reuse + confirmTimeoutMs must stay well under 36 s */
  blockhashMs: number;
  /** micro-lamports per compute unit (0 = no priority fee) */
  cuPriceMicro: number;
  /** wait only for "processed" between tx A and tx B (faster, needs a gateway/RPC that answers processed locally) */
  hopProcessed: boolean;
  /**
   * send A, B and the updates back to back without waiting for each other, with falling priority fees (A > B > U) so the leader orders them the same way.
   * If one fails (B ran before A), the round is repeated once step by step. Costs a few lamports of priority fee.
   */
  pipeline: boolean;
}
export const DEFAULT_FAST: FastConfig = { moveBps: 3, maxGapMs: 5_000, minGapMs: 1_000, minRoundGapMs: 0, minMoveRoundGapMs: 0, maxMoveRoundsPerHour: 0, rpcTimeoutMs: 8_000, stopWaitMs: 4_000, watchMs: 500, slots: 3, keepSigs: 13, pollMs: 200, rebroadcastMs: 2_500, confirmTimeoutMs: 20_000, resyncMs: 60_000, blockhashMs: 10_000, cuPriceMicro: 0, hopProcessed: false, pipeline: false, withFrac: 0.5 };

export const MAX_TX = 1232;
/** headroom for the signature of a second signer we never use and for rounding */
const TX_MARGIN = 4;

// ---------------------------------------------------------------- pure: policy
export interface FeedState { lastPrice: bigint | null; lastPublish: bigint; lastPostMs: number; inflight: boolean }
export interface HermesView { price: bigint; publish: bigint }
export interface Due { name: string; reason: "move" | "timer" | "with"; bps: number; ageMs: number }

/** Feeds to post now, most urgent first: moved feeds by size of the move, then timer feeds by age. Never a feed whose Hermes publish time is not newer than the chain's, or one already in flight. */
export function dueFeeds(names: string[], hermes: Record<string, HermesView | undefined>, state: Record<string, FeedState>, nowMs: number, c: Pick<FastConfig, "moveBps" | "maxGapMs" | "minGapMs"> & { withFrac?: number }): Due[] {
  const out: Due[] = [], rest: Due[] = [];
  for (const n of names) {
    const h = hermes[n], s = state[n];
    if (!h || !s || s.inflight || h.publish <= s.lastPublish) continue;
    const age = nowMs - s.lastPostMs;
    if (age < c.minGapMs) continue;
    let bps = Infinity;
    if (s.lastPrice !== null && s.lastPrice > 0n) { const d = h.price > s.lastPrice ? h.price - s.lastPrice : s.lastPrice - h.price; bps = Number((d * 10_000_000n) / s.lastPrice) / 1000; }
    if (bps >= c.moveBps) out.push({ name: n, reason: "move", bps, ageMs: age });
    else if (age >= c.maxGapMs) out.push({ name: n, reason: "timer", bps: Number.isFinite(bps) ? bps : 0, ageMs: age });
    else if (c.withFrac && (bps >= c.withFrac * c.moveBps || age >= c.withFrac * c.maxGapMs)) rest.push({ name: n, reason: "with", bps: Number.isFinite(bps) ? bps : 0, ageMs: age });
  }
  // a feed that is nearly due rides along: one more update instruction in a round that is going out anyway costs far less than a round of its own later
  const rank = { move: 0, timer: 1, with: 2 } as const;
  const all = out.length ? [...out, ...rest] : out;
  return all.sort((a, b) => (a.reason !== b.reason ? rank[a.reason] - rank[b.reason] : a.reason === "timer" ? b.ageMs - a.ageMs : b.bps - a.bps));
}

// ---------------------------------------------------------------- pure: packing
export function txSize(ixs: TransactionInstruction[], payer: PublicKey): number {
  const t = new Transaction({ feePayer: payer, recentBlockhash: "11111111111111111111111111111111" }).add(...ixs);
  const msg = t.compileMessage();
  // Message.serialize() writes into a 1232-byte buffer and throws past it: for the packer that simply means "too big"
  try { return msg.serialize().length + 1 + 64 * msg.header.numRequiredSignatures; } catch (e) { if (e instanceof RangeError) return Infinity; throw e; }
}

export interface RoundInputs {
  payer: PublicKey; seed: string; update: PythAccumulatorUpdate;
  /** the updates to post, most urgent first */
  feeds: PythFeedUpdate[]; shardId: number; rentLamports: number;
  /** what the slot's scratch account is now */
  scratch: PythScratchState;
  /** units per transaction */
  units: number;
  /** micro-lamports per compute unit of transaction number i (0 = none) */
  cuPrice?: (i: number) => number;
}
export interface PackedRound { txs: TransactionInstruction[][]; encodedVaa: PublicKey; kinds: ("A" | "B" | "U")[] }

/**
 * Pure. Order: [close] create init write* verify update*. Cut into transactions greedily, the VAA bytes filling whatever room tx A has, so verify and the
 * first update(s) land in tx B. A scratch that is "verified"/"stranded" is closed first inside tx A (the close of the last round rides here, not in its own step).
 */
export async function packRound(a: RoundInputs, maxBytes = MAX_TX - TX_MARGIN): Promise<PackedRound> {
  return packRoundWith(a, await encodedVaaAddress(a.payer, a.seed), maxBytes);
}
export function packRoundWith(a: RoundInputs, encodedVaa: PublicKey, maxBytes = MAX_TX - TX_MARGIN): PackedRound {
  const vaa = a.update.vaa, space = 46 + vaa.length, auth = { writeAuthority: a.payer, encodedVaa };
  const mkPre = (i: number): TransactionInstruction[] => [ComputeBudgetProgram.setComputeUnitLimit({ units: a.units }), ...((a.cuPrice?.(i) ?? 0) > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: a.cuPrice!(i) })] : [])];
  let pre = mkPre(0);
  const head: TransactionInstruction[] = [];
  const st = a.scratch;
  if (st.kind === "foreign") throw new Error(`fast pusher: REFUSING to use scratch ${encodedVaa.toBase58()}: owned by ${st.owner.toBase58()} (${st.dataLen} bytes)`);
  if (st.kind === "prefunded") {
    const missing = Math.max(0, a.rentLamports - st.lamports);
    if (missing > 0) head.push(SystemProgram.transfer({ fromPubkey: a.payer, toPubkey: encodedVaa, lamports: missing }));
    head.push(SystemProgram.allocate({ accountPubkey: encodedVaa, basePubkey: a.payer, seed: a.seed, space, programId: PYTH_WORMHOLE_PROGRAM_ID }));
  } else {
    if (st.kind === "stranded") head.push(wormholeCloseEncodedVaa(auth));
    head.push(SystemProgram.createAccountWithSeed({ fromPubkey: a.payer, basePubkey: a.payer, seed: a.seed, newAccountPubkey: encodedVaa, lamports: a.rentLamports, space, programId: PYTH_WORMHOLE_PROGRAM_ID }));
  }
  head.push(wormholeInitEncodedVaa(auth));
  const txs: TransactionInstruction[][] = [], kinds: ("A" | "B" | "U")[] = [];
  let cur: TransactionInstruction[] = [...pre], curKind: "A" | "B" | "U" = "A", wrote = false;
  const fits = (list: TransactionInstruction[]) => txSize(list, a.payer) <= maxBytes;
  const flush = () => { txs.push(cur); kinds.push(curKind); pre = mkPre(txs.length); cur = [...pre]; curKind = curKind === "A" ? "B" : "U"; };
  for (const ix of head) { if (cur.length > pre.length && !fits([...cur, ix])) flush(); cur.push(ix); if (!fits(cur)) throw new Error("fast pusher: the account setup does not fit one transaction"); }
  // the VAA: as many bytes as the current transaction still has room for
  let at = 0;
  const writeAt = (i: number, n: number) => wormholeWriteEncodedVaa({ ...auth, index: i, data: vaa.subarray(i, i + n) });
  while (at < vaa.length) {
    let lo = 0, hi = vaa.length - at; // largest n that fits (monotone in n)
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (fits([...cur, writeAt(at, mid)])) lo = mid; else hi = mid - 1; }
    if (lo === 0) { if (cur.length === pre.length) throw new Error("fast pusher: not even one byte of the VAA fits a transaction"); flush(); continue; }
    cur.push(writeAt(at, lo)); at += lo; wrote = true;
    if (at < vaa.length) flush();
  }
  void wrote;
  const verify = wormholeVerifyEncodedVaaV1({ ...auth, guardianSetIndex: a.update.guardianSetIndex });
  if (!fits([...cur, verify])) flush();
  cur.push(verify);
  for (const u of a.feeds) {
    const ix = pythUpdatePriceFeed({ payer: a.payer, encodedVaa, update: u, shardId: a.shardId });
    if (!fits([...cur, ix])) { flush(); }
    cur.push(ix);
    if (!fits(cur)) throw new Error("fast pusher: one update does not fit a transaction");
  }
  txs.push(cur); kinds.push(curKind);
  return { txs, encodedVaa, kinds };
}

// ---------------------------------------------------------------- the pusher
export type RpcLike = Pick<Connection, "getLatestBlockhash" | "sendRawTransaction" | "getSignatureStatuses" | "getAccountInfo" | "getMultipleAccountsInfo" | "getMinimumBalanceForRentExemption">;
export interface HermesPayload { update: PythAccumulatorUpdate; seenMs: number }
export interface FastOpts {
  rpc: RpcLike; payer: Keypair; feeds: FastFeed[]; cfg?: Partial<FastConfig>; shardId?: number; dry?: boolean;
  hermesUrl?: string; hermesKey?: string;
  /** test seams */
  hermesFetch?: (ids: string[]) => Promise<HermesPayload>; now?: () => number; sleep?: (ms: number) => Promise<void>;
  log?: (l: string) => void; metrics?: (m: RoundMetrics) => void;
  /** masks secrets in error text that leaves this class (metrics, logs); default: maskPythSecrets only */
  mask?: (s: string) => string;
  /** called when a watch tick fails (Hermes error, timeout, unentitled feed): the entry counts these toward its exit-3 rule */
  onTickFail?: (msg: string, consecutive: number) => void;
}
/** a round attempt that can be abandoned: its confirm loops stop at the next poll */
interface Attempt { cancelled: boolean }
export interface TxMetric { kind: "A" | "B" | "U"; sentMs: number; confirmedMs: number }
export interface RoundMetrics {
  slot: number; feeds: { name: string; reason: string; bps: number; hermesPublish: number; price: string }[];
  seenMs: number; decidedMs: number; doneMs: number; txs: TxMetric[]; rpcCalls: Record<string, number>; ok: boolean; error?: string; sigs: number; vaaBytes: number; piped?: boolean; retried?: string;
}

type SlotState = { kind: "empty" } | { kind: "open" } | { kind: "unknown" };

export class FastPusher {
  readonly cfg: FastConfig;
  readonly state: Record<string, FeedState> = {};
  private readonly slotState: SlotState[];
  private readonly slotBusy: boolean[];
  /** a slot whose last attempt may still land late (pipelined failure, unconfirmed transaction) is not used until its blockhash is surely dead */
  private readonly quarantineUntil: number[];
  private bh: { blockhash: string; lastValidBlockHeight: number; at: number } | null = null;
  private readonly rent = new Map<number, number>();
  private readonly shard: number;
  private lastResync = 0;
  private lastRoundStart = -Infinity;
  private roundStarts: number[] = [];
  /** every attempt that may still be waiting: stop() cancels them all */
  private readonly liveAttempts = new Set<Attempt>();
  private calls: Record<string, number> = {};
  stopped = false;
  readonly inflight = new Set<Promise<unknown>>();
  readonly counts = { rounds: 0, fails: 0, txs: 0, pipeRetries: 0 };
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly o: FastOpts) {
    this.cfg = { ...DEFAULT_FAST, ...(o.cfg ?? {}) };
    this.shard = o.shardId ?? 0;
    this.sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.now = o.now ?? Date.now;
    this.slotState = Array.from({ length: this.cfg.slots }, () => ({ kind: "unknown" }) as SlotState);
    this.slotBusy = Array.from({ length: this.cfg.slots }, () => false);
    this.quarantineUntil = Array.from({ length: this.cfg.slots }, () => 0);
    for (const f of o.feeds) {
      const want = derivePythPriceFeedAccount(this.shard, f.feedId).toBase58();
      if (want !== f.pda) throw new Error(`fast pusher: feed ${f.name} account ${f.pda} is not the shard-${this.shard} push-oracle account ${want}`);
      this.state[f.name] = { lastPrice: null, lastPublish: 0n, lastPostMs: 0, inflight: false };
    }
  }
  private log(l: string) { (this.o.log ?? (() => {}))(maskPythSecrets(l)); }
  private mk(e: unknown): string { const t = maskPythSecrets(String((e as Error)?.message ?? e)); return (this.o.mask ? this.o.mask(t) : t).slice(0, 200); }
  /** first slot that is neither busy nor quarantined, not in `not` */
  private pickSlot(not: number[] = []): number { const t = this.now(); return this.slotBusy.findIndex((b, i) => !b && t >= this.quarantineUntil[i]! && !not.includes(i)); }
  /** every RPC call goes through here so a round can report how many it cost */
  private async rpc<T>(name: string, f: () => Promise<T>): Promise<T> {
    this.calls[name] = (this.calls[name] ?? 0) + 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([f(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`rpc ${name}: no answer in ${this.cfg.rpcTimeoutMs} ms`)), this.cfg.rpcTimeoutMs); })]); }
    finally { if (timer) clearTimeout(timer); }
  }

  /** read the on-chain price and publish time of every feed (start-up and every resyncMs) */
  async resync(): Promise<void> {
    const infos = await this.rpc("getMultipleAccounts", () => this.o.rpc.getMultipleAccountsInfo(this.o.feeds.map((f) => new PublicKey(f.pda)), "confirmed"));
    this.o.feeds.forEach((f, i) => {
      const d = infos[i]?.data; if (!d) return;
      try { const p = parsePriceUpdateV2(Buffer.from(d)); const s = this.state[f.name]!; if (p.publishTime > s.lastPublish) { s.lastPublish = p.publishTime; s.lastPrice = p.price; } } catch { /* an account we cannot read counts as empty */ }
    });
    this.lastResync = this.now();
  }

  private async blockhash() {
    const t = this.now();
    if (!this.bh || t - this.bh.at > this.cfg.blockhashMs) { const b = await this.rpc("getLatestBlockhash", () => this.o.rpc.getLatestBlockhash("confirmed")); this.bh = { ...b, at: t }; }
    return this.bh;
  }

  /** sign once and send (no waiting) */
  private async signSend(ixs: TransactionInstruction[]): Promise<{ sig: string; raw: Buffer; sentMs: number }> {
    const { payer } = this.o;
    const bh = await this.blockhash();
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    const raw = tx.serialize();
    const sentMs = this.now();
    if (this.o.dry) { this.log(`DRY would send a ${ixs.length}-instruction transaction (${raw.length} bytes)`); return { sig: "dry-run", raw, sentMs }; }
    // skipPreflight: the node that preflights tx N+1 can still be behind tx N
    const sig = await this.rpc("sendTransaction", () => this.o.rpc.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }));
    this.counts.txs++;
    return { sig, raw, sentMs };
  }
  /** wait for `sig`, re-sending the SAME bytes while unconfirmed; returns when confirmed (or processed, for a hop). A failing status read is retried (the transaction may have landed); 4 in a row fail the wait. */
  private async confirm(s: { sig: string; raw: Buffer; sentMs: number }, level: "processed" | "confirmed", tok?: Attempt, maxMs = this.cfg.confirmTimeoutMs): Promise<{ sentMs: number; doneMs: number; sig: string }> {
    if (this.o.dry) return { sentMs: s.sentMs, doneMs: s.sentMs, sig: s.sig };
    let lastSend = this.now(), readErrors = 0;
    const deadline = s.sentMs + maxMs;
    for (;;) {
      await this.sleep(this.cfg.pollMs);
      if (tok?.cancelled) throw new Error("abandoned");
      let st: Awaited<ReturnType<RpcLike["getSignatureStatuses"]>>["value"][number];
      try { st = (await this.rpc("getSignatureStatuses", () => this.o.rpc.getSignatureStatuses([s.sig]))).value[0]; readErrors = 0; }
      catch (e) { if (++readErrors >= 4) throw new Error(`status of ${s.sig.slice(0, 12)}… unreadable: ${this.mk(e)}`); st = null; await this.sleep(this.cfg.pollMs * readErrors); }
      if (st?.err) throw new Error(`transaction ${s.sig.slice(0, 12)}… failed: ${JSON.stringify(st.err)}`);
      const cs = st?.confirmationStatus;
      if (cs === "confirmed" || cs === "finalized" || (level === "processed" && cs === "processed")) return { sentMs: s.sentMs, doneMs: this.now(), sig: s.sig };
      const t = this.now();
      if (t > deadline) { this.bh = null; throw new Error(`transaction ${s.sig.slice(0, 12)}… not confirmed in ${maxMs} ms`); }
      if (t - lastSend >= this.cfg.rebroadcastMs) { lastSend = t; try { await this.rpc("sendTransaction", () => this.o.rpc.sendRawTransaction(s.raw, { skipPreflight: true, maxRetries: 0 })); } catch { /* the first send may already have landed */ } }
    }
  }
  private async sendTx(ixs: TransactionInstruction[], level: "processed" | "confirmed", tok?: Attempt) { return this.confirm(await this.signSend(ixs), level, tok); }

  private async scratchState(seed: string): Promise<PythScratchState> {
    const addr = await encodedVaaAddress(this.o.payer.publicKey, seed);
    return classifyPythScratch(await this.rpc("getAccountInfo", () => this.o.rpc.getAccountInfo(addr, "confirmed")));
  }

  /** One round: post `due` (most urgent first) from `payload`, on scratch slot `slot`. Resolves with its metrics; never throws. */
  async round(slot: number, due: Due[], payload: HermesPayload): Promise<RoundMetrics> {
    const decidedMs = this.now();
    this.calls = {}; // per-round counting is approximate when rounds overlap: the run total (callsTotal) is exact
    const m: RoundMetrics = { slot, feeds: [], seenMs: payload.seenMs, decidedMs, doneMs: decidedMs, txs: [], rpcCalls: {}, ok: false, sigs: 0, vaaBytes: 0 };
    const byName = new Map(this.o.feeds.map((f) => [f.name, f]));
    const picked: { name: string; u: PythFeedUpdate; d: Due }[] = [];
    for (const d of due) { const f = byName.get(d.name)!; const u = payload.update.updates.find((x) => x.feedId.toString("hex") === f.feedId.replace(/^0x/, "").toLowerCase()); if (u) picked.push({ name: d.name, u, d }); }
    for (const p of picked) { const fs = this.state[p.name]!; fs.inflight = true; fs.lastPostMs = decidedMs; } // the timer counts from the START of a round: the cadence stays maxGapMs when a round is shorter than that
    const QUARANTINE_MS = 70_000; // a blockhash lives 150 slots = 36 s at 0.238 s a slot (60 s at 0.4 s) and may be 10 s old when used; after that a late copy of an abandoned transaction can no longer land
    const touched = new Set<number>([slot]); const toks: Attempt[] = [];
    const newTok = (): Attempt => { const t: Attempt = { cancelled: this.stopped }; toks.push(t); this.liveAttempts.add(t); return t; };
    this.slotBusy[slot] = true;
    try {
      if (!picked.length) throw new Error("no feed of the payload is due");
      let update = payload.update;
      if (update.numSignatures > this.cfg.keepSigs) update = { ...update, vaa: trimVaaSignatures(update.vaa, this.cfg.keepSigs), numSignatures: this.cfg.keepSigs };
      m.sigs = update.numSignatures; m.vaaBytes = update.vaa.length;
      m.feeds = picked.map((p) => ({ name: p.name, reason: p.d.reason, bps: Math.round(p.d.bps * 100) / 100, hermesPublish: Number(p.u.publishTime), price: p.u.price.toString() }));
      let usedSlot = slot;
      const attempt = async (piped: boolean, sl: number, tok: Attempt): Promise<void> => {
        const seed = `pyth-vaa-${sl}`; touched.add(sl);
        const ss = this.slotState[sl]!;
        let scratch: PythScratchState;
        if (ss.kind === "unknown") scratch = await this.scratchState(seed);
        else scratch = ss.kind === "open" ? { kind: "stranded" } : { kind: "empty" };
        const space = 46 + update.vaa.length;
        let rent = this.rent.get(space);
        if (rent === undefined) { rent = await this.rpc("getMinimumBalanceForRentExemption", () => this.o.rpc.getMinimumBalanceForRentExemption(space)); this.rent.set(space, rent); }
        const units = Math.min(1_400_000, PYTH_POST_CU.base + PYTH_POST_CU.verifyPerSignature * update.numSignatures + PYTH_POST_CU.updatePriceFeed * picked.length + 40_000);
        const seedAddr = await encodedVaaAddress(this.o.payer.publicKey, seed);
        // pipelined: A > B > updates in priority, so the leader runs them in that order; otherwise the configured flat price
        const cuPrice = piped ? (i: number) => Math.max(1, 3 - i) * 100 : () => this.cfg.cuPriceMicro;
        const plan = packRoundWith({ payer: this.o.payer.publicKey, seed, update, feeds: picked.map((p) => p.u), shardId: this.shard, rentLamports: rent, scratch, units, cuPrice }, seedAddr);
        this.slotState[sl] = { kind: "unknown" }; // until the round has finished cleanly
        m.txs = []; m.piped = piped; m.slot = sl; usedSlot = sl;
        if (piped && plan.txs.length > 1) {
          // everything goes out now, in order; then wait for all
          const sent: { sig: string; raw: Buffer; sentMs: number }[] = [];
          for (const t of plan.txs) sent.push(await this.signSend(t));
          const done = await Promise.all(sent.map((x) => this.confirm(x, "confirmed", tok)));
          done.forEach((d, i) => m.txs.push({ kind: plan.kinds[i]!, sentMs: d.sentMs, confirmedMs: d.doneMs }));
          return;
        }
        // critical path: tx 0 (A), tx 1 (B); the rest are independent updates that only read the verified scratch
        const hop = this.cfg.hopProcessed ? "processed" : "confirmed";
        const a = await this.sendTx(plan.txs[0]!, plan.txs.length > 1 ? hop : "confirmed", tok);
        m.txs.push({ kind: plan.kinds[0]!, sentMs: a.sentMs, confirmedMs: a.doneMs });
        if (plan.txs.length > 1) {
          const b = await this.sendTx(plan.txs[1]!, plan.txs.length > 2 ? hop : "confirmed", tok);
          m.txs.push({ kind: plan.kinds[1]!, sentMs: b.sentMs, confirmedMs: b.doneMs });
          const rest = await Promise.all(plan.txs.slice(2).map(async (t, i) => { const r = await this.sendTx(t, "confirmed", tok); return { kind: plan.kinds[i + 2]!, sentMs: r.sentMs, confirmedMs: r.doneMs }; }));
          m.txs.push(...rest);
        }
      };
      const tok1 = newTok();
      if (this.cfg.pipeline) {
        try { await attempt(true, slot, tok1); }
        catch (e) {
          // the pipelined copies may still land late: stop waiting for them, keep their slot out of use until their blockhash is dead, and repeat the round step by step on ANOTHER slot
          tok1.cancelled = true; this.quarantineUntil[slot] = this.now() + QUARANTINE_MS;
          if (this.stopped) throw e; // a stop abandoned the pipelined attempt: no repeat after it
          m.retried = this.mk(e).slice(0, 120); this.counts.pipeRetries++; this.bh = null;
          const alt = this.pickSlot([slot]);
          if (alt < 0) throw new Error(`pipelined round failed (${m.retried}) and no other scratch slot is free for the repeat`);
          this.log(`pipelined round on slot ${slot} failed (${m.retried}); repeating it step by step on slot ${alt}`);
          this.slotBusy[alt] = true;
          try { await attempt(false, alt, newTok()); } finally { this.slotBusy[alt] = false; }
        }
      } else await attempt(false, slot, tok1);
      this.slotState[usedSlot] = { kind: "open" };
      for (const p of picked) { const s = this.state[p.name]!; if (p.u.publishTime > s.lastPublish) { s.lastPublish = p.u.publishTime; s.lastPrice = p.u.price; } }
      m.ok = true; this.counts.rounds++;
    } catch (e) {
      m.error = this.mk(e); this.counts.fails++;
      this.bh = null; // maybe the blockhash was the problem
      // a failure that is not a final on-chain rejection leaves copies that may still land until their blockhash expires: keep every slot this round touched out of use until then
      if (!/ failed: |^fast pusher:|no feed of the payload|no other scratch slot/.test(m.error)) for (const sl of touched) this.quarantineUntil[sl] = this.now() + QUARANTINE_MS;
      this.log(`round on slot ${slot} failed: ${m.error}`);
      // somebody else (another pusher on the same feeds) may have posted a newer price than we know: read the chain before the next decision
      if (!this.stopped) { try { await this.resync(); } catch { /* the next periodic resync will try again */ } }
    } finally {
      for (const t of toks) this.liveAttempts.delete(t);
      for (const p of picked) this.state[p.name]!.inflight = false;
      this.slotBusy[slot] = false;
      m.doneMs = this.now(); m.rpcCalls = { ...this.calls };
      this.o.metrics?.(m);
    }
    return m;
  }

  /** One watch tick: ask Hermes, decide, start rounds (not awaited). Returns what it started. */
  async tick(): Promise<{ started: number; due: Due[] }> {
    const t0 = this.now();
    if (t0 - this.lastResync > this.cfg.resyncMs) { try { await this.resync(); } catch (e) { this.log(`resync failed: ${String((e as Error)?.message ?? e).slice(0, 100)}`); this.lastResync = this.now(); } }
    const ids = this.o.feeds.map((f) => f.feedId);
    const payload = this.o.hermesFetch ? await this.o.hermesFetch(ids) : await this.fetchHermes(ids);
    const view: Record<string, HermesView> = {};
    for (const f of this.o.feeds) { const u = payload.update.updates.find((x) => x.feedId.toString("hex") === f.feedId.replace(/^0x/, "").toLowerCase()); if (u) view[f.name] = { price: u.price, publish: u.publishTime }; }
    if (this.stopped) return { started: 0, due: [] }; // a tick that was waiting for Hermes when the stop came must not start a round
    let due = dueFeeds(this.o.feeds.map((f) => f.name), view, this.state, this.now(), { ...this.cfg, withFrac: this.cfg.withFrac });
    if (!due.length) return { started: 0, due };
    // budget guards: the feeds stay due, the next tick asks again with a fresher payload
    if (this.cfg.maxMoveRoundsPerHour > 0) {
      // in a fast market the move rounds of the hour are used up: from then on only the timer keeps the price fresh (a moved feed waits for its own timer), never a frozen price
      const t = this.now(); this.roundStarts = this.roundStarts.filter((x) => t - x < 3_600_000);
      // a moved feed that reached its timer is a timer feed now: timer spacing, not counted
      if (this.roundStarts.length >= this.cfg.maxMoveRoundsPerHour) { due = due.filter((d) => d.reason !== "move" || d.ageMs >= this.cfg.maxGapMs).map((d) => (d.reason === "move" ? { ...d, reason: "timer" as const } : d)); if (!due.length) return { started: 0, due }; }
    }
    const moveRound = due.some((d) => d.reason === "move");
    const gap = moveRound && this.cfg.minMoveRoundGapMs > 0 ? this.cfg.minMoveRoundGapMs : this.cfg.minRoundGapMs;
    if (gap > 0 && this.now() - this.lastRoundStart < gap) return { started: 0, due };
    const slot = this.pickSlot();
    if (slot < 0) return { started: 0, due }; // every scratch busy: the next tick asks again with a fresher payload
    this.lastRoundStart = this.now(); if (moveRound) this.roundStarts.push(this.lastRoundStart);
    const p = this.round(slot, due, payload);
    this.inflight.add(p); void p.finally(() => this.inflight.delete(p));
    return { started: 1, due };
  }

  private async fetchHermes(ids: string[]): Promise<HermesPayload> {
    const h = await fetchHermesLatest(ids, { ...(this.o.hermesUrl ? { url: this.o.hermesUrl } : {}), ...(this.o.hermesKey ? { apiKey: this.o.hermesKey } : {}), timeoutMs: 3_000 });
    return { update: h.update, seenMs: h.fetchedMs };
  }

  /** Run until stop(): a tick every watchMs (a slow Hermes answer does not stack ticks). A failing tick backs off (watchMs x 2^n, at most 30 s) and is reported through onTickFail. */
  async run(): Promise<void> {
    try { await this.resync(); } catch (e) { this.log(`first resync failed: ${this.mk(e).slice(0, 100)}`); }
    let tickFails = 0;
    while (!this.stopped) {
      const t0 = this.now();
      try { await this.tick(); tickFails = 0; }
      catch (e) { tickFails++; const msg = this.mk(e); this.log(`tick failed (${tickFails} in a row): ${msg.slice(0, 120)}`); this.o.onTickFail?.(msg, tickFails); }
      const wait = tickFails ? Math.min(30_000, this.cfg.watchMs * 2 ** Math.min(tickFails, 6)) : Math.max(50, this.cfg.watchMs - (this.now() - t0));
      // sleep in short pieces so stop() is noticed quickly
      for (let left = wait; left > 0 && !this.stopped; left -= 250) await this.sleep(Math.min(250, left));
    }
    // launchd gives a stopping job about 20 s: wait for the rounds at most stopWaitMs (they were told to stop), then close what is closable
    const t1 = this.now();
    while (this.inflight.size && this.now() - t1 < this.cfg.stopWaitMs) await this.sleep(100);
    await this.closeScratch();
  }
  /** stop the loop and abandon every attempt that is still waiting (their confirm loops end at the next poll) */
  stop() { this.stopped = true; for (const t of this.liveAttempts) t.cancelled = true; }

  /** Best effort at a clean stop: close the scratch accounts that are open so their rent comes back (the old pusher uses another seed and would never close them). */
  async closeScratch(budgetMs = 6_000): Promise<number> {
    if (this.o.dry) return 0;
    const end = this.now() + budgetMs;
    // all slots at once: three closes one after the other would eat the stop budget under load
    const one = async (i: number): Promise<number> => {
      if (this.now() >= end || this.slotBusy[i] || this.now() < this.quarantineUntil[i]!) return 0; // a late copy may still land on a quarantined slot: leave it to the next start
      try {
        if (this.slotState[i]!.kind === "unknown") { // after a failure: read it, close it only if it holds an account of ours
          if ((await this.scratchState(`pyth-vaa-${i}`)).kind !== "stranded") { this.slotState[i] = { kind: "empty" }; return 0; }
        } else if (this.slotState[i]!.kind !== "open") return 0;
        const addr = await encodedVaaAddress(this.o.payer.publicKey, `pyth-vaa-${i}`);
        const sent = await this.signSend([ComputeBudgetProgram.setComputeUnitLimit({ units: 50_000 }), wormholeCloseEncodedVaa({ writeAuthority: this.o.payer.publicKey, encodedVaa: addr })]);
        await this.confirm(sent, "confirmed", undefined, Math.max(1_000, end - this.now()));
        this.slotState[i] = { kind: "empty" }; return 1;
      } catch (e) { this.log(`closing scratch ${i} failed: ${this.mk(e).slice(0, 100)}`); return 0; }
    };
    const done = await Promise.all(this.slotState.map((_, i) => one(i)));
    return done.reduce((a, b) => a + b, 0);
  }
}
