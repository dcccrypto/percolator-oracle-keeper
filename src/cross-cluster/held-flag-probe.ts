/**
 * cross-cluster/held-flag-probe.ts
 *
 * Council j1-838-545-r3 (rollout safety): KEEPER_V22_PUSH_HELD_FLAG makes clamp-edge pushes 36 B (tag 63 + HELD byte,
 * prog#838 D8). A wrapper without D8 (devnet 5NGgnU2j on 74fdf1a4 at the time of writing) refuses that form with
 * InvalidInstructionData, so with the flag on every clamp push would fail. This probe asks the wrapper first.
 *
 * At boot and every KEEPER_V22_HELD_PROBE_MS (default 10 min) the keeper SIMULATES one HELD PushAuthMark (36 B) and its
 * unheld 35 B twin for a registered market, re-publishing the mark already on chain. Simulation only: nothing is ever
 * sent or signed for broadcast (sigVerify off, blockhash replaced by the node).
 *   - HELD sim succeeds                                      -> "supported": clamp edges carry HELD.
 *   - HELD sim fails InvalidInstructionData, twin does not    -> "refused": HELD stays OFF (pushes go out as under D6),
 *                                                              /health shows it, a critical alert fires.
 *   - anything else (both fail, read error, no market)       -> "unknown": HELD stays OFF, warn alert, retried next probe.
 * Until the first probe answers, HELD is off ("pending"). Fail-safe direction: without HELD the keeper is exactly D6
 * (the mark keeps stepping; residual: opens armed for 150 slots after an edge), never a failing push.
 */
import { PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import type { Connection, Keypair } from "@solana/web3.js";
import { buildPushAuthMarkIx, parsePushAuthMarkGenerationFields } from "./auth-mark-pusher.ts";
import { detectLayout, engineSlotBase } from "./market-layout.ts";
import type { Alert } from "./alerting.ts";

export type HeldProbeStatus = "pending" | "supported" | "refused" | "unknown";

export interface HeldProbeState {
  status: HeldProbeStatus;
  /** Unix ms of the last completed probe; null = none yet. */
  lastProbeAt: number | null;
  /** Market the last probe simulated against. */
  market: string | null;
  /** Short reason (sim errors) for /health and the alert. */
  detail: string | null;
}

export const DEFAULT_HELD_PROBE_MS = 600_000;

export function freshHeldProbeState(): HeldProbeState {
  return { status: "pending", lastProbeAt: null, market: null, detail: null };
}

/** KEEPER_V22_HELD_PROBE_MS: unset = 10 min; a positive integer (ms) otherwise; garbage throws (boot fails loudly). */
export function parseHeldProbeMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_HELD_PROBE_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 10_000) throw new Error("KEEPER_V22_HELD_PROBE_MS must be an integer >= 10000");
  return n;
}

/** HELD is sent only when the flag is on AND the wrapper was seen to accept it. */
export function heldFlagEffective(flagOn: boolean, s: HeldProbeState): boolean {
  return flagOn && s.status === "supported";
}

export function heldProbeDue(flagOn: boolean, s: HeldProbeState, nowMs: number, everyMs: number): boolean {
  return flagOn && (s.lastProbeAt === null || nowMs - s.lastProbeAt >= everyMs);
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
 * in place and returns it.
 */
export async function runHeldProbe(
  conn: ProbeConn,
  keeper: Keypair,
  candidates: ReadonlyArray<{ marketAddress: string; assetIndex: number }>,
  s: HeldProbeState,
  nowMs: number,
  maxTries = 3,
): Promise<HeldProbeState> {
  let last: { status: Exclude<HeldProbeStatus, "pending">; detail: string; market: string | null } = { status: "unknown", detail: "no live market to probe", market: null };
  for (const c of candidates.slice(0, maxTries)) {
    const r = await probeHeldFlagOnce(conn, keeper, c.marketAddress, c.assetIndex);
    last = { ...r, market: c.marketAddress };
    if (r.status !== "unknown") break;
  }
  const prev = s.status;
  s.status = last.status;
  s.detail = last.detail;
  s.market = last.market;
  s.lastProbeAt = nowMs;
  if (prev !== s.status) {
    const line = `[keeper] HELD probe (KEEPER_V22_PUSH_HELD_FLAG=on): ${s.status}${s.market ? ` on ${s.market.slice(0, 8)}…` : ""} (${s.detail})`;
    if (s.status === "supported") console.log(line);
    else console.error(`${line} — HELD stays OFF, clamp edges go out unheld (D6)`);
  }
  return s;
}

/** /health field (only when the flag is on, so a flag-off keeper keeps today's exact key set). */
export function heldProbeHealth(flagOn: boolean, s: HeldProbeState, nowMs: number): Record<string, string | null> | null {
  if (!flagOn) return null;
  return {
    flag: "on",
    probe: s.status,
    heldActive: heldFlagEffective(flagOn, s) ? "yes" : "no",
    lastProbeAgo: s.lastProbeAt === null ? null : `${Math.floor((nowMs - s.lastProbeAt) / 1000)}s`,
    market: s.market,
    detail: s.detail,
  };
}

/** Alert for the ops sink: critical when the wrapper refused HELD, warn when the probe could not tell. */
export function heldProbeAlerts(flagOn: boolean, s: HeldProbeState): Alert[] {
  if (!flagOn || s.status === "supported" || s.status === "pending") return [];
  return [{
    kind: "held-flag-unsupported",
    severity: s.status === "refused" ? "critical" : "warn",
    subject: "*",
    message:
      s.status === "refused"
        ? "KEEPER_V22_PUSH_HELD_FLAG=on but the wrapper refuses the 36 B HELD PushAuthMark (no prog#838 D8): HELD is OFF, clamp edges go out unheld (opens re-armed per edge). Deploy the D8 wrapper or turn the flag off."
        : "KEEPER_V22_PUSH_HELD_FLAG=on but the HELD probe could not confirm wrapper support: HELD is OFF until a probe succeeds.",
    data: { status: s.status, market: s.market, detail: s.detail },
  }];
}
