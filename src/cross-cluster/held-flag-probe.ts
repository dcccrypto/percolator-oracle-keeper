/**
 * cross-cluster/held-flag-probe.ts
 *
 * Council j1-838-545-r3 (rollout safety) + D8a (11 Dec): KEEPER_V22_PUSH_HELD_FLAG makes clamp-edge pushes 36 B (tag 63 +
 * HELD byte, prog#838 D8). A wrapper without D8 refuses that form with InvalidInstructionData.
 *
 * D8a: with the flag on, every clamp-edge push is sent HELD, whatever the probe says. Only an actual REFUSAL of a HELD
 * push (a preflight simulation or landed tx error InstructionError[i, "InvalidInstructionData"] at that push) switches
 * that market's push to the unheld 35 B form for that push, with a critical alert; HELD is tried again on the next
 * clamp edge. RPC / transport errors (429, timeouts, BlockhashNotFound, a thrown simulate) are never a refusal.
 *
 * The probe is an early alert only: at boot and every KEEPER_V22_HELD_PROBE_MS (default 10 min) it SIMULATES one HELD
 * PushAuthMark (36 B) and its unheld 35 B twin on an AUTH_MARK market (sigVerify off, never sent). "refused" -> critical
 * alert; no definitive answer for 2 intervals -> warn. An "unknown" result never overwrites the last definitive status,
 * and no probe status ever changes what is pushed. At most one probe is in flight; it runs outside the push cycle.
 */
import { PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import type { Connection, Keypair } from "@solana/web3.js";
import { buildPushAuthMarkIx, parsePushAuthMarkGenerationFields } from "./auth-mark-pusher.ts";
import { assetSlotsOff, detectLayout, engineSlotBase } from "./market-layout.ts";
import { parseAssetOracleProfileV17 } from "@percolatorct/sdk";
import type { Alert } from "./alerting.ts";

export type HeldProbeStatus = "pending" | "supported" | "refused" | "unknown";

export interface HeldProbeState {
  /** Last DEFINITIVE answer (supported / refused); "pending" until one arrives. Alert / health only. */
  status: HeldProbeStatus;
  /** Unix ms of the last completed probe; null = none yet. */
  lastProbeAt: number | null;
  /** Unix ms the last probe was started (re-spawn guard: due again only `everyMs` after this); null = never. */
  lastAttemptAt?: number | null;
  /** Unix ms of the last definitive answer, or of the first probe attempt while none (warn after 2 intervals). */
  sinceDefinitiveAt?: number | null;
  /** Result of the last completed probe, including "unknown" (health only). */
  lastResult?: Exclude<HeldProbeStatus, "pending"> | "timeout" | null;
  /** Market the last probe simulated against. */
  market: string | null;
  /** Short reason (sim errors) for /health and the alert. */
  detail: string | null;
}

export const DEFAULT_HELD_PROBE_MS = 600_000;

export function freshHeldProbeState(): HeldProbeState {
  return { status: "pending", lastProbeAt: null, lastAttemptAt: null, sinceDefinitiveAt: null, lastResult: null, market: null, detail: null };
}

/** KEEPER_V22_HELD_PROBE_MS: unset = 10 min; a positive integer (ms) otherwise; garbage throws (boot fails loudly). */
export function parseHeldProbeMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_HELD_PROBE_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 10_000) throw new Error("KEEPER_V22_HELD_PROBE_MS must be an integer >= 10000");
  return n;
}

/** D8a: with the flag on, HELD is sent. No probe status gates it (only a per-push refusal, see noteHeldRefused). */
export function heldFlagEffective(flagOn: boolean): boolean {
  return flagOn;
}

/** Due at boot and then `everyMs` after the last ATTEMPT (a timed-out or failed probe is not re-spawned every cycle). */
export function heldProbeDue(flagOn: boolean, s: HeldProbeState, nowMs: number, everyMs: number): boolean {
  const last = s.lastAttemptAt ?? s.lastProbeAt;
  return flagOn && (last === null || last === undefined || nowMs - last >= everyMs);
}

/** Overall bound on one probe run (all candidates). */
export const HELD_PROBE_TIMEOUT_MS = 30_000;

/**
 * D8a: is `err` (a simulate `value.err` or a landed tx `err`, NOT a thrown RPC error) the wrapper refusing the HELD byte?
 * Exactly InstructionError[i, "InvalidInstructionData"] where ix i is the HELD push (`ixIndex`, when given). Anything
 * else (Custom codes, BlockhashNotFound, AccountInUse, 429 text, timeouts) is not a refusal.
 */
export function isHeldRefusal(err: unknown, ixIndex?: number): boolean {
  if (typeof err !== "object" || err === null) return false;
  const ie = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || ie.length !== 2 || typeof ie[0] !== "number") return false;
  if (ixIndex !== undefined && ie[0] !== ixIndex) return false;
  return ie[1] === "InvalidInstructionData";
}

/** D8a refusal record per market (alert + /health); `unheldOnce` = the next push of that market goes unheld once. */
const heldRefusals = new Map<string, { atMs: number; detail: string; landed: boolean }>();
const unheldOnce = new Set<string>();
/** A refusal stays alerted this long unless a HELD push of that market is accepted first. */
export const HELD_REFUSAL_ALERT_MS = 1_800_000;

/**
 * A HELD push of `market` was refused by the wrapper. Preflight refusal: the caller re-sends that push unheld in the same
 * cycle. Landed refusal (the push was lost): the NEXT push of that market goes unheld once. Either way HELD is tried
 * again on the clamp edge after that.
 */
export function noteHeldRefused(market: string, err: unknown, nowMs: number, landed: boolean): void {
  const first = !heldRefusals.has(market);
  heldRefusals.set(market, { atMs: nowMs, detail: JSON.stringify(err).slice(0, 120), landed });
  if (landed) unheldOnce.add(market);
  if (first) {
    console.error(
      `[push][CRITICAL] ${market.slice(0, 8)}… wrapper REFUSED the HELD PushAuthMark (${JSON.stringify(err).slice(0, 80)}, ` +
        `${landed ? "landed" : "preflight"}) — ${landed ? "its next push goes" : "re-sent"} unheld (opens re-armed for 150 slots); HELD is retried on the next clamp edge`,
    );
  }
}
/** A HELD push of `market` preflighted clean: clear its refusal alert. */
export function noteHeldAccepted(market: string): void {
  heldRefusals.delete(market);
}
/** True (once) when the previous HELD push of `market` was refused on chain: send this one unheld. */
export function takeUnheldOnce(market: string): boolean {
  return unheldOnce.delete(market);
}
export function heldRefusedMarkets(nowMs: number): string[] {
  return [...heldRefusals].filter(([, r]) => nowMs - r.atMs < HELD_REFUSAL_ALERT_MS).map(([m]) => m);
}
export function resetHeldRefusalsForTest(): void {
  heldRefusals.clear();
  unheldOnce.clear();
}
/** Critical alert while any market's HELD push was refused recently (flag on only). */
export function heldRefusalAlerts(flagOn: boolean, nowMs: number): Alert[] {
  const ms = flagOn ? heldRefusedMarkets(nowMs) : [];
  if (ms.length === 0) return [];
  return [{
    kind: "held-flag-unsupported",
    severity: "critical",
    subject: "push",
    message:
      `KEEPER_V22_PUSH_HELD_FLAG=on but the wrapper REFUSED a HELD PushAuthMark on ${ms.length} market(s): those pushes went out ` +
      "unheld (opens re-armed per edge). Deploy the prog#838 D8 wrapper or turn the flag off.",
    data: { markets: ms.map((m) => `${m}:${heldRefusals.get(m)?.landed ? "landed" : "preflight"}`).join(","), detail: heldRefusals.get(ms[0])?.detail ?? null },
  }];
}

function isInvalidIxData(err: unknown): boolean {
  return err !== null && err !== undefined && JSON.stringify(err).includes("InvalidInstructionData");
}

/** Classify the two simulation errors (null = success). */
export function classifyHeldProbe(heldErr: unknown, unheldErr: unknown): Exclude<HeldProbeStatus, "pending"> {
  if (heldErr === null || heldErr === undefined) return "supported";
  if (isInvalidIxData(heldErr) && !isInvalidIxData(unheldErr)) return "refused";
  return "unknown";
}

type ProbeConn = Pick<Connection, "getSlot" | "getAccountInfo" | "simulateTransaction">;

/**
 * Simulate the HELD push and its unheld twin for one market / asset. Never sends. Never throws (a failure is "unknown").
 */
export const ORACLE_MODE_AUTH_MARK = 3;

export async function probeHeldFlagOnce(
  conn: ProbeConn,
  keeper: Keypair,
  marketAddress: string,
  assetIndex: number,
): Promise<{ status: Exclude<HeldProbeStatus, "pending">; detail: string }> {
  try {
    const nowSlot = BigInt(await conn.getSlot("confirmed"));
    const market = new PublicKey(marketAddress);
    const info = await conn.getAccountInfo(market, "confirmed");
    if (!info) return { status: "unknown", detail: "market account not found" };
    const data = new Uint8Array(info.data);
    const gen = parsePushAuthMarkGenerationFields(data, assetIndex);
    const det = detectLayout(data);
    if (!gen || !det.known) return { status: "unknown", detail: "market layout not decoded" };
    // Council fresh LOW: probe only AUTH_MARK markets (PushAuthMark's own mode); anything else is skipped.
    let mode: number;
    try {
      mode = parseAssetOracleProfileV17(data, assetSlotsOff(det.layout) + assetIndex * det.layout.slotStride).oracleMode;
    } catch {
      return { status: "unknown", detail: "oracle profile not decoded" };
    }
    if (mode !== ORACLE_MODE_AUTH_MARK) return { status: "unknown", detail: `oracle mode ${mode} is not AUTH_MARK` };
    const base = engineSlotBase(det.layout, assetIndex);
    const markE6 = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(base + det.layout.asset.rawOracleTargetPrice, true);
    if (markE6 <= 0n) return { status: "unknown", detail: "no mark on chain yet" };
    const sim = async (held: boolean): Promise<unknown> => {
      const tx = new Transaction();
      tx.add(buildPushAuthMarkIx(keeper.publicKey, market, assetIndex, gen.marketId, nowSlot, markE6, gen.observationSequence, null, null, held));
      tx.feePayer = keeper.publicKey;
      tx.recentBlockhash = PublicKey.default.toBase58(); // replaced by the node (replaceRecentBlockhash)
      const msg = tx.compileMessage();
      const r = await conn.simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" });
      return r.value.err ?? null;
    };
    const heldErr = await sim(true);
    const unheldErr = await sim(false);
    const status = classifyHeldProbe(heldErr, unheldErr);
    return { status, detail: `held=${JSON.stringify(heldErr)} unheld=${JSON.stringify(unheldErr)}`.slice(0, 200) };
  } catch (err) {
    return { status: "unknown", detail: `probe error: ${(err instanceof Error ? err.message : String(err)).slice(0, 150)}` };
  }
}

/**
 * Probe candidates in order until one gives a definitive answer (supported / refused), at most `maxTries`. Updates `s`
 * in place and returns it. D8a: an "unknown" result keeps the last definitive status (alert only either way).
 */
export async function runHeldProbe(
  conn: ProbeConn,
  keeper: Keypair,
  candidates: ReadonlyArray<{ marketAddress: string; assetIndex: number }>,
  s: HeldProbeState,
  nowMs: number,
  maxTries = 3,
): Promise<HeldProbeState> {
  let last: { status: Exclude<HeldProbeStatus, "pending">; detail: string; market: string | null } = { status: "unknown", detail: "no live AUTH_MARK market to probe", market: null };
  for (const c of candidates.slice(0, maxTries)) {
    const r = await probeHeldFlagOnce(conn, keeper, c.marketAddress, c.assetIndex);
    last = { ...r, market: c.marketAddress };
    if (r.status !== "unknown") break;
  }
  const prev = s.status;
  s.lastResult = last.status;
  s.detail = last.detail;
  s.lastProbeAt = nowMs;
  s.sinceDefinitiveAt ??= nowMs;
  if (last.status !== "unknown") {
    s.status = last.status;
    s.market = last.market;
    s.sinceDefinitiveAt = nowMs;
  }
  if (prev !== s.status) {
    const line = `[keeper] HELD probe (KEEPER_V22_PUSH_HELD_FLAG=on): ${s.status}${s.market ? ` on ${s.market.slice(0, 8)}…` : ""} (${s.detail})`;
    if (s.status === "supported") console.log(line);
    else console.error(`${line} — alert only: HELD is still sent; a refused HELD push falls back to unheld for that push`);
  } else if (last.status === "unknown") {
    console.warn(`[keeper] HELD probe could not tell (${last.detail}); status stays ${s.status} (alert only, pushes unchanged)`);
  }
  return s;
}

/** The probe run hit HELD_PROBE_TIMEOUT_MS: record it (status unchanged). */
export function noteHeldProbeTimeout(s: HeldProbeState, nowMs: number): void {
  s.lastResult = "timeout";
  s.detail = `probe timed out after ${HELD_PROBE_TIMEOUT_MS} ms`;
  s.sinceDefinitiveAt ??= nowMs;
}

/** /health field (only when the flag is on, so a flag-off keeper keeps today's exact key set). */
export function heldProbeHealth(flagOn: boolean, s: HeldProbeState, nowMs: number): Record<string, string | number | null> | null {
  if (!flagOn) return null;
  return {
    flag: "on",
    probe: s.status,
    lastResult: s.lastResult ?? null,
    // D8a: HELD is always sent with the flag on; refusedMarkets = markets whose HELD push the wrapper refused recently.
    heldActive: "yes",
    refusedMarkets: heldRefusedMarkets(nowMs).length,
    lastProbeAgo: s.lastProbeAt === null ? null : `${Math.floor((nowMs - s.lastProbeAt) / 1000)}s`,
    market: s.market,
    detail: s.detail,
  };
}

/** Probe alerts (alert only): critical when the probe saw the wrapper refuse HELD; warn when no definitive answer for 2 intervals. */
export function heldProbeAlerts(flagOn: boolean, s: HeldProbeState, nowMs: number, everyMs: number): Alert[] {
  if (!flagOn || s.status === "supported") return [];
  if (s.status === "refused") {
    return [{
      kind: "held-flag-unsupported",
      severity: "critical",
      subject: "*",
      message:
        "KEEPER_V22_PUSH_HELD_FLAG=on but the probe sees the wrapper refuse the 36 B HELD PushAuthMark (no prog#838 D8): every HELD push will be " +
        "refused and re-sent unheld (opens re-armed per edge). Deploy the D8 wrapper or turn the flag off.",
      data: { status: s.status, market: s.market, detail: s.detail },
    }];
  }
  const since = s.sinceDefinitiveAt;
  if (since === null || since === undefined || nowMs - since < 2 * everyMs) return [];
  return [{
    kind: "held-flag-unsupported",
    severity: "warn",
    subject: "*",
    message: `KEEPER_V22_PUSH_HELD_FLAG=on and the HELD probe has had no definitive answer for ${Math.floor((nowMs - since) / 60_000)} min (${s.status}); HELD is still sent (alert only).`,
    data: { status: s.status, lastResult: s.lastResult ?? null, detail: s.detail },
  }];
}
