/**
 * lean/tx.ts — simulate / send / confirm for the Lean keeper.
 *
 * Send semantics (council keeper-stack r3): a transaction is signed ONCE and only its identical bytes are ever re-sent, so it can never be
 * duplicated; a second one is signed only after the first PROVABLY expired (block height + history lookup, checkTx). Whether a send landed is
 * decided by the chain (status lookup), never by the text of a send error. A program error is never retried.
 * Everything goes through the `Connection` it is given, so the RPC failover (src/rpc-failover.ts) applies to every call.
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, Connection, Keypair, Transaction, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { errText, leanErrorName } from "./vendor/percolator-cli/lean/index.js";
import { LERR as LAUNCHER_ERR } from "./vendor/companions/launcher.js";
import { RERR as RELAY_ERR } from "./vendor/companions/feedrelay.js";
import { RERR as RC_ERR } from "./vendor/companions/risk.js";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The Lean core's custom program error code inside an error text / simulation error, or null. */
export function customCode(e: unknown): number | null {
  const s = typeof e === "string" ? e : errText(e);
  const hex = /custom program error: 0x([0-9a-fA-F]+)/.exec(s);
  if (hex) return parseInt(hex[1], 16);
  const dec = /"Custom":\s*(\d+)/.exec(s);
  return dec ? Number(dec[1]) : null;
}
// ---- companion error bands (specs/README.md): a code alone can be ambiguous (980/981: FeedRelay notUpgradeAuth/notPinnable vs PositionCustody), so it is
// resolved by the FAILING PROGRAM when it is known (registerCompanionPrograms + the "Program <id> failed" log line). Names come from the vendored client
// tables; companions this keeper does not vendor (custody, beta-gate, earn-tranche, long-tail-vault, buffer-tranche) are labelled by band only.
export type CompanionName = "launcher" | "betaGate" | "feedRelay" | "positionCustody" | "earnTranche" | "riskController" | "longTailVault" | "bufferTranche";
export interface CompanionBand { ranges: readonly (readonly [number, number])[]; names: Readonly<Record<string, number>> | null }
export const COMPANION_BANDS: Readonly<Record<CompanionName, CompanionBand>> = {
  launcher: { ranges: [[900, 919], [1090, 1099], [1130, 1135]], names: LAUNCHER_ERR },
  betaGate: { ranges: [[920, 939]], names: null },
  feedRelay: { ranges: [[960, 979], [980, 981]], names: RELAY_ERR },
  positionCustody: { ranges: [[980, 999]], names: null },
  earnTranche: { ranges: [[1000, 1019], [1100, 1115]], names: null },
  riskController: { ranges: [[1020, 1039]], names: RC_ERR },
  longTailVault: { ranges: [[1040, 1059], [1120, 1127]], names: null },
  bufferTranche: { ranges: [[1060, 1089]], names: null },
};
export interface CompanionError { companion: CompanionName | null; code: number; name: string }
const inBand = (b: CompanionBand, c: number) => b.ranges.some(([lo, hi]) => c >= lo && c <= hi);
const bandName = (b: CompanionBand, c: number) => (b.names ? Object.entries(b.names).filter(([, v]) => v === c).map(([k]) => k).join(" | ") || `unnamed(${c})` : `unvendored(${c})`);
/** With `companion`, only that companion's band; without, a code of exactly one companion resolves to it and a shared code is "ambiguous". Null outside every band. */
export function describeCompanionError(code: number, companion?: CompanionName): CompanionError | null {
  if (companion) { const b = COMPANION_BANDS[companion]; return inBand(b, code) ? { companion, code, name: bandName(b, code) } : null; }
  const hits = (Object.entries(COMPANION_BANDS) as [CompanionName, CompanionBand][]).filter(([, b]) => inBand(b, code));
  if (!hits.length) return null;
  if (hits.length === 1) return { companion: hits[0][0], code, name: bandName(hits[0][1], code) };
  return { companion: null, code, name: `ambiguous: ${hits.map(([c, b]) => `${c}.${bandName(b, code)}`).join(" | ")}` };
}
const programs = new Map<string, CompanionName>();
/** tell the error map which program id is which companion in this deployment (the keeper registers its relay / RC / launcher programs at start-up) */
export function registerCompanionPrograms(m: Partial<Record<CompanionName, { toBase58(): string }>>): void {
  for (const [n, k] of Object.entries(m) as [CompanionName, { toBase58(): string } | undefined][]) if (k) programs.set(k.toBase58(), n);
}
/**
 * the program that raised a custom error, from "Program <id> failed: custom program error: 0x.." in the logs / message. A CPI chain logs the origin first and every caller
 * after it with the same code, so the origin is the FIRST failure line that carries the transaction's code (default: `customCode(e)`); with no such line, the last one.
 */
export function failingProgramOf(e: unknown, logs?: readonly string[], code: number | null = customCode(e)): string | null {
  const parts: string[] = [...(logs ?? [])];
  if (e && typeof e === "object") { const o = e as { message?: unknown; logs?: unknown }; if (Array.isArray(o.logs)) parts.push(...o.logs.map(String)); if (typeof o.message === "string") parts.push(o.message); }
  else if (typeof e === "string") parts.push(e);
  const fails = [...parts.join("\n").matchAll(/Program (\w{32,44}) failed: custom program error: 0x([0-9a-f]+)/gi)].map((m) => ({ id: m[1], code: parseInt(m[2], 16) }));
  if (fails.length === 0) return null;
  return (code === null ? undefined : fails.find((f) => f.code === code))?.id ?? fails[fails.length - 1].id;
}
/** "123 stalePortfolioLeg" for a core error, "980 feedRelay.notUpgradeAuth" for a companion error (by the failing program), else the first 160 characters of the (masked) text. */
export function errLabel(e: unknown, logs?: readonly string[]): string {
  const c = customCode(e);
  if (c === null) return errText(e).replace(/\s+/g, " ").slice(0, 160);
  const pid = failingProgramOf(e, logs, c), ce = describeCompanionError(c, (pid ? programs.get(pid) : undefined));
  return ce ? `${c} ${ce.companion ? `${ce.companion}.${ce.name}` : ce.name}` : `${c} ${leanErrorName(c)}`;
}

const isConfirmed = (st: { confirmationStatus?: string | null } | null | undefined) => !!st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized");

/** `transient`: the error says nothing about the instructions (see isTransientInfraError); set only when retries were asked for and every one ended in such an error */
export interface SimResult { err: string | null; logs: string[]; transient?: boolean; /** no node had reached `minContextSlot` within the wait: nothing was simulated, nothing is known about the instructions */ behind?: boolean }

/** a node that has not reached the minContextSlot of a request answers -32016 (it never answers from an older bank) */
export const isMinContextSlotError = (e: unknown): boolean => (e as { code?: number } | null)?.code === -32016 || /minimum context slot/i.test(String((e as Error)?.message ?? e));

/** A text that names a program / instruction failure, or a transaction whose outcome is unknown: never an infrastructure blip, whatever else the text says. */
const PROGRAM_FAILURE = /transaction failed|UNCONFIRMED|custom program error|"Custom"|InstructionError|Error processing Instruction|insufficient (funds|lamports)/i;
/** Errors of the node or the path to it, not of the transaction: an unknown / expired blockhash (a node behind, an RPC failover), an account lock, a transport or rate-limit failure. */
const INFRA_ERROR = /BlockhashNotFound|Blockhash not found|block height exceeded|AccountInUse|ProgramCacheHitMaxLimit|fetch failed|ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR\w*|socket hang up|timed? ?out|\b429\b|Too Many Requests|\b50[0234]\b|Service Unavailable|Bad Gateway|node is (unhealthy|behind)/i;
/** True only for a POSITIVELY identified infrastructure error that is not also a program failure; everything else keeps being treated as a real failure. */
export function isTransientInfraError(e: unknown): boolean {
  const t = typeof e === "string" ? e : errText(e);
  return !PROGRAM_FAILURE.test(t) && INFRA_ERROR.test(t);
}

export interface SimOpts {
  /** extra attempts after an infrastructure error, each at once; the retries ask the node to substitute a blockhash it knows (replaceRecentBlockhash). 0 (default) = one attempt, errors thrown as before. */
  retries?: number;
  /** simulate on a bank at or after this slot (the context slot of the snapshot the plan was made on): a node behind it answers -32016, which is retried every 120 ms for `behindWaitMs` (default 1500), then reported as `behind` */
  minContextSlot?: number; behindWaitMs?: number;
}

/** RPC simulation of exactly what would be sent. `err` null = ok, else the program error (code + name). */
export async function simulateIxs(conn: Connection, payer: Keypair, ixs: TransactionInstruction[], cuLimit: number, opt: SimOpts = {}): Promise<SimResult> {
  const retries = Math.max(0, Math.floor(opt.retries ?? 0)), floor = opt.minContextSlot ?? 0, waitMs = opt.behindWaitMs ?? 1_500, t0 = Date.now();
  let blockhash: string | null = null, last: SimResult = { err: null, logs: [] };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      blockhash ??= (await conn.getLatestBlockhash("confirmed")).blockhash;
      const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ...ixs);
      // the first attempt is the plain simulation; a retry lets the node substitute its own recent blockhash (the one taken from another node may be unknown here).
      // With a floor the node must substitute its own blockhash too (the one asked from another node may be unknown on the node that has reached the floor): the versioned form carries the config.
      const r = floor > 0 ? await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { replaceRecentBlockhash: true, sigVerify: false, commitment: "confirmed", minContextSlot: floor })
        : attempt === 0 ? await conn.simulateTransaction(tx) : await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { replaceRecentBlockhash: true, sigVerify: false, commitment: "confirmed" });
      if (!r.value.err) return { err: null, logs: r.value.logs ?? [] };
      const c = customCode(JSON.stringify(r.value.err));
      const res: SimResult = { err: c === null ? JSON.stringify(r.value.err) : `${errLabel(JSON.stringify(r.value.err), r.value.logs ?? [])} ${JSON.stringify(r.value.err)}`, logs: r.value.logs ?? [] };
      if (retries === 0 || !isTransientInfraError(res.err!)) return res;
      last = { ...res, transient: true };
    } catch (e) {
      if (floor > 0 && isMinContextSlotError(e)) {
        if (Date.now() - t0 >= waitMs) return { err: null, logs: [], behind: true };
        await sleep(120); attempt--; continue;
      }
      if (retries === 0 || !isTransientInfraError(e)) throw e;
      last = { err: `transport: ${errText(e).replace(/\s+/g, " ").slice(0, 160)}`, logs: [], transient: true };
    }
  }
  return last;
}

/** confirm-poll interval; the entry point sets it from LEAN_CONFIRM_POLL_MS (free public endpoints allow ~10 getSignatureStatuses per 10 s) */
export const txDefaults = { pollMs: 400, budgetMs: 12_000 };

/**
 * pollMs: pause between rounds. budgetMs / settleChecks: how long ONE sendIxs call drives its transaction before handing it back unsettled
 * (TxInFlightError, carrying the signed bytes): a scheduling bound for the caller, never a reason to sign again. maxAttempts (4) / backoffMs (500, growing)
 * apply only to the blockhash fetch BEFORE signing; expiredProcessedChecks is accepted and ignored (the r1/r2 re-sign loop is gone).
 */
export interface SendOpts {
  pollMs?: number; budgetMs?: number; settleChecks?: number; maxAttempts?: number; expiredProcessedChecks?: number; backoffMs?: number;
  /** called with each signed transaction BEFORE its first send (a caller records it, e.g. in a restart journal); a throw aborts the send (nothing is in flight then) */
  onSigned?: (tx: SignedTx) => void;
  /** the first send is preflighted on a bank at or after this slot (a node behind it answers -32016: the re-send that follows goes without preflight) */
  minContextSlot?: number;
}

/**
 * One signed transaction. Whatever is sent for it is these exact bytes (one signature), so re-sending can never make a second transaction:
 * the chain runs a signature at most once.
 */
export interface SignedTx { sig: string; raw: Buffer; blockhash: string; lastValid: number; signedAtMs: number; sends: number; sendErrors: number; lastSendError: string | null; stopResend: boolean;
  /** the slot a confirmed/finalized status says it landed in (set by checkTx): a read that must show this transaction is read at or after it */
  landedSlot?: number }

/** the outcome of a signed transaction, established ONLY from the chain (a status lookup, a block height): never from the text of a send error */
export type TxOutcome =
  | { state: "confirmed"; sig: string }
  | { state: "failed"; sig: string; err: string }
  /** its blockhash provably expired and the signature is unknown: it can never land */
  | { state: "expired"; sig: string }
  | { state: "pending"; sig: string; why: string };

/** A signed transaction whose outcome is not established yet. It may land; nothing else may be signed for the same intent until it is settled (driveTx / settleTx). */
export class TxInFlightError extends Error {
  constructor(readonly tx: SignedTx, why: string) {
    super(`UNCONFIRMED: ${tx.sig} is in flight (${why}); not re-signed until it confirms, fails, or its blockhash provably expires (lastValidBlockHeight ${tx.lastValid})`);
    this.name = "TxInFlightError";
  }
}
export const isTxInFlight = (e: unknown): e is TxInFlightError => e instanceof TxInFlightError;

/** block height past lastValidBlockHeight by more than this = the blockhash is dead on the cluster (a node a few blocks behind cannot still take it) */
export const EXPIRY_MARGIN = 5;
/** a send error after which re-sending the same bytes cannot help: the node simulated it and the PROGRAM refused it (re-sent without preflight it would only land as a failure) */
const PROGRAM_REFUSAL = /custom program error|"Custom"|InstructionError|Error processing Instruction|insufficient (funds|lamports)/i;

/** Sign once with a fresh blockhash (payer + the extra keys an instruction asks to sign). Nothing is sent. */
export async function signIxs(conn: Connection, payer: Keypair, ixs: TransactionInstruction[], cuLimit: number, signers: Keypair[] = []): Promise<SignedTx> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ...ixs);
  // sign with the payer and with the extra keys that SOME instruction asks to sign: web3.js throws "unknown signer" for a key no
  // instruction needs (the price loop always offers the oracle key; on devnet the feed writer is a different key, so its pushes
  // that carry no extra instruction would all fail)
  const needed = new Set(ixs.flatMap((i) => i.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())));
  const uniq = new Map<string, Keypair>([[payer.publicKey.toBase58(), payer]]);
  for (const s of signers) if (needed.has(s.publicKey.toBase58())) uniq.set(s.publicKey.toBase58(), s);
  tx.sign(...uniq.values());
  return { sig: bs58.encode(tx.signature!), raw: tx.serialize(), blockhash, lastValid: lastValidBlockHeight, signedAtMs: Date.now(), sends: 0, sendErrors: 0, lastSendError: null, stopResend: false };
}

/**
 * Hand the SAME bytes to the node. Never throws. The reply only decides whether to keep re-sending (a program refusal in preflight stops it);
 * it never decides whether the transaction landed: a lost answer, a gateway 5xx, a 429, or a failover that re-sent these bytes to another
 * endpoint and returned that endpoint's reply all look alike here, and the status lookup settles them.
 */
export async function pushTx(conn: Connection, tx: SignedTx, preflight: boolean, minContextSlot?: number): Promise<void> {
  tx.sends++;
  try {
    await conn.sendRawTransaction(tx.raw, preflight ? { preflightCommitment: "confirmed", maxRetries: 0, ...(minContextSlot ? { minContextSlot } : {}) } : { skipPreflight: true, maxRetries: 0 });
    tx.lastSendError = null;
  } catch (e) {
    tx.sendErrors++;
    tx.lastSendError = errText(e).replace(/\s+/g, " ").slice(0, 200);
    if (PROGRAM_REFUSAL.test(tx.lastSendError) && !/already been processed/i.test(tx.lastSendError)) tx.stopResend = true;
  }
}

type StatusReply = { context?: { slot?: number }; value: ({ err?: unknown; confirmationStatus?: string | null; slot?: number } | null)[] };
/** a lookup that fails in any way (a throw, a rejected promise, a missing method on a stand-in connection) is "no answer", never an answer */
const ask = <T>(f: () => Promise<T>): Promise<T | null> => Promise.resolve().then(f).catch(() => null);
const statusOf = (conn: Connection, sig: string) => ask(() => conn.getSignatureStatuses([sig], { searchTransactionHistory: true }) as Promise<StatusReply>);

/**
 * One look at the chain. confirmed from a confirmed/finalized status; failed only from a FINALIZED error status (or any error status once the blockhash is provably expired); expired only when ALL of: a confirmed bank (getEpochInfo: one node, one answer)
 * is past lastValid + EXPIRY_MARGIN, then a SUCCESSFUL history lookup whose own context slot is at or after that bank's slot does not know the
 * signature (so the node that answered "unknown" had seen every block in which the transaction could have landed). Anything else is pending.
 * `heightKnownLive` tells the caller that the blockhash is still valid (re-sending can help).
 */
export async function checkTx(conn: Connection, tx: SignedTx, proveExpiry: boolean): Promise<TxOutcome & { heightKnownLive?: boolean }> {
  const r = await statusOf(conn, tx.sig);
  const st = r?.value?.[0];
  // a failure is final only when FINALIZED: a block at processed/confirmed that carries the error can be dropped with its fork, and the same bytes
  // can then land elsewhere while their blockhash lives (council r3 F1). Until finalized, or until the blockhash provably expired (below), it is pending.
  if (st?.err && st.confirmationStatus === "finalized") return { state: "failed", sig: tx.sig, err: JSON.stringify(st.err) };
  if (!st?.err && isConfirmed(st)) { if (typeof st?.slot === "number") tx.landedSlot = st.slot; return { state: "confirmed", sig: tx.sig }; }
  const seen = (x: { err?: unknown; confirmationStatus?: string | null }) => `${x.err ? "failed at " : "status "}${x.confirmationStatus ?? "processed"}${x.err ? " (not final)" : ""}`;
  if (!proveExpiry) return { state: "pending", sig: tx.sig, why: r ? (st ? seen(st) : "not seen yet") : "status lookup failed" };
  const ei = await ask(() => conn.getEpochInfo("confirmed"));
  if (!ei || typeof ei.blockHeight !== "number" || typeof ei.absoluteSlot !== "number") return { state: "pending", sig: tx.sig, why: "block height unknown" };
  if (ei.blockHeight <= tx.lastValid + EXPIRY_MARGIN) return { state: "pending", sig: tx.sig, why: st ? seen(st) : "not seen yet", heightKnownLive: ei.blockHeight <= tx.lastValid };
  const h = await statusOf(conn, tx.sig);
  const hs = h?.value?.[0];
  // past expiry no node can include these bytes again: a failure seen now is final at any commitment (its block stays, or it is dropped and can never land)
  if (hs?.err) return { state: "failed", sig: tx.sig, err: JSON.stringify(hs.err) };
  if (isConfirmed(hs)) { if (typeof hs?.slot === "number") tx.landedSlot = hs.slot; return { state: "confirmed", sig: tx.sig }; }
  if (!h || !Array.isArray(h.value)) return { state: "pending", sig: tx.sig, why: "history lookup failed after expiry" };
  if (hs) return { state: "pending", sig: tx.sig, why: `still ${hs.confirmationStatus ?? "processed"} after its blockhash expired` };
  const ctx = h.context?.slot;
  if (typeof ctx !== "number" || ctx < ei.absoluteSlot) return { state: "pending", sig: tx.sig, why: `history node behind (context ${ctx ?? "none"} < ${ei.absoluteSlot})` };
  return { state: "expired", sig: tx.sig };
}

/**
 * Drive ONE signed transaction: re-send its identical bytes (after a send error at once, else every 4th round while its blockhash is known to be
 * live) and look at the chain each round, until it settles or the budget is spent. Returns the outcome; `pending` = still in flight.
 */
export async function driveTx(conn: Connection, tx: SignedTx, opt: SendOpts = {}): Promise<TxOutcome> {
  const pollMs = opt.pollMs ?? txDefaults.pollMs, budgetMs = opt.budgetMs ?? txDefaults.budgetMs, t0 = Date.now();
  let last: TxOutcome = { state: "pending", sig: tx.sig, why: "not looked at yet" };
  for (let round = 0; ; round++) {
    if (round > 0) {
      if ((opt.settleChecks !== undefined && round > opt.settleChecks) || Date.now() - t0 >= budgetMs) return last;
      await sleep(pollMs);
    }
    if (tx.sends === 0 || (tx.lastSendError !== null && !tx.stopResend)) await pushTx(conn, tx, tx.sends === 0, opt.minContextSlot);
    const out = await checkTx(conn, tx, round % 4 === 3);
    if (out.state !== "pending") return out;
    if (out.heightKnownLive && !tx.stopResend && tx.lastSendError === null) await pushTx(conn, tx, false); // the leader may have dropped it: same bytes again
    last = { state: "pending", sig: tx.sig, why: `${out.why}${tx.lastSendError ? `; last send error: ${tx.lastSendError.slice(0, 120)}` : ""}` };
  }
}

/**
 * signIxs, retrying a failed blockhash fetch (a 429, a reset) up to maxAttempts times with backoffMs between them: nothing is signed before the blockhash
 * arrives, so a retry here can never duplicate anything (r3 localnet run: without it, 20% injected 429s failed hundreds of relay cranks at this step).
 */
async function signWithRetry(conn: Connection, payer: Keypair, ixs: TransactionInstruction[], cuLimit: number, signers: Keypair[], opt: SendOpts): Promise<SignedTx> {
  const attempts = Math.max(1, opt.maxAttempts ?? 4);
  for (let i = 0; ; i++) {
    try { return await signIxs(conn, payer, ixs, cuLimit, signers); } catch (e) {
      if (i + 1 >= attempts || !isTransientInfraError(e)) throw e;
      await sleep((opt.backoffMs ?? 500) * (i + 1));
    }
  }
}

/** A settled outcome as sendIxs reports it: the signature, or a throw ("transaction failed" = landed with an error, never retried). */
function settled(out: TxOutcome): string {
  if (out.state === "confirmed") return out.sig;
  if (out.state === "failed") throw new Error(`transaction failed: ${out.err} (${out.sig})`);
  throw new Error(`internal: not settled (${out.state})`);
}

/**
 * Sign ONCE, then drive those bytes until they settle. Invariant (council keeper-stack r1/r2 finding 1): after the signature exists, no second
 * transaction is signed while the first could still land. A second one is signed only after the first PROVABLY expired (checkTx), and at most once
 * per call. If the budget runs out first, TxInFlightError hands the signed bytes to the caller, which must keep settling them (settleTx) before it
 * signs anything else for the same intent. Errors before the signature exists (the blockhash fetch) are plain errors: nothing is in flight then.
 */
export async function sendIxs(conn: Connection, payer: Keypair, ixs: TransactionInstruction[], cuLimit: number, signers: Keypair[] = [], opt: SendOpts = {}): Promise<string> {
  for (let copy = 0; copy < 2; copy++) {
    const tx = await signWithRetry(conn, payer, ixs, cuLimit, signers, opt);
    opt.onSigned?.(tx);
    const out = await driveTx(conn, tx, opt);
    if (out.state === "pending") throw new TxInFlightError(tx, out.why);
    if (out.state !== "expired") return settled(out);
  }
  throw new Error("block height exceeded: both copies provably expired unlanded (nothing in flight)");
}

/**
 * One settling round for a transaction a caller holds in flight (TxInFlightError.tx), for a caller that comes back every tick: the same bytes
 * again (after a send error, or while its blockhash is known to be live), one look at the chain with the expiry proof. Never signs.
 */
export async function settleTx(conn: Connection, tx: SignedTx): Promise<TxOutcome> {
  if (!tx.stopResend && (tx.sends === 0 || tx.lastSendError !== null)) await pushTx(conn, tx, false);
  const out = await checkTx(conn, tx, true);
  if (out.state !== "pending") return out;
  if (out.heightKnownLive && !tx.stopResend && tx.lastSendError === null) await pushTx(conn, tx, false);
  return { state: "pending", sig: tx.sig, why: `${out.why}${tx.lastSendError ? `; last send error: ${tx.lastSendError.slice(0, 120)}` : ""}` };
}
