/**
 * cross-cluster/held-mark-guard.ts
 *
 * J1 (2026-12-09): do not re-publish a mark the keeper knows is wrong.
 *
 * In AUTH_MARK mode the pushed price IS the on-chain mark (PushAuthMark writes `mark_ewma_e6 = mark_e6`, halflife 0), and
 * every landed push also advances the asset's `last_good_oracle_slot`. The wrapper's open-staleness bound
 * (percolator-prog #831, `OracleStaleOpen` = 140) refuses an OPEN or GROW once that slot is more than 150 slots old, and
 * never refuses a reduce, close, withdraw, liquidation or forced close.
 *
 * Before this module the push loop re-published the held mark on every cycle of a breaker HOLD, published the band
 * edge on a CLAMP, and re-published a FROZEN source's value for hours. Each of those pushes kept the mark "fresh", so
 * #831 never fired and opens stayed allowed at a price the keeper itself had refused to publish (the rug / relocation
 * window: at least 20 checks, up to the 300 s sustained-relocation snap; hours for a frozen source).
 *
 * The rule here: in those three cases the keeper sends NO push. The VALUE logic is untouched: the 15 s median, the 10 %
 * per-step breaker, the 30 % trailing band and the K-3 snap decide exactly what they decided before, and their
 * bookkeeping (trip counts, gap episode, trailing window) is committed exactly as for a push that did not land. Only the
 * send is skipped. On chain the mark then ages, and 150 slots after the last landed push #831 refuses opens while every
 * exit keeps working at the last published mark. The first push of the source price (the hold ends, the source is back
 * inside the band, or the K-3 snap) re-opens the market.
 *
 * One exception, fail-open on purpose: when a fail-closed on-chain deadline is close (push-deadline.ts `urgent`: the
 * stale-resolve window or a band-pin expiry is past half its budget), the keeper pushes as before. An irreversible
 * resolve or Recovery at a stale price is worse than reopening opens for one 150-slot window. With the stale-resolve
 * window off (InitMarket default) and no band pin, `urgent` is never set by a hold.
 *
 * Pure: no I/O, no clock, no module state.
 */

/** Why a push is withheld. */
export type HeldMarkReason = "hold" | "clamp" | "source-frozen";

export interface HeldMarkInput {
  /** The smoothed source price shown to the breaker this cycle (USD). */
  smoothedUsd: number;
  /** What the breaker accepted for publication (USD). Never null here: a null is already "no push". */
  acceptedUsd: number;
  /** The breaker baseline BEFORE this check: the mark in force on chain (USD). 0 = unseeded. */
  baselineUsd: number;
  /** Unix ms since which the RAW pool price has been bit-identical; null = no reading yet. */
  sourceUnchangedSince: number | null;
  nowMs: number;
  /** Raw-price freeze after which the source counts as frozen; 0 or less disables the frozen rule. */
  frozenWithholdMs: number;
  /** A fail-closed on-chain deadline is close (push-deadline.ts `PushDeadline.urgent`). Unknown = false. */
  deadlineUrgent: boolean;
  /** Master switch (KEEPER_HELD_MARK_WITHHOLD). False = push exactly as before. */
  enabled: boolean;
}

export interface HeldMarkDecision {
  /** True: send no push this cycle. */
  withhold: boolean;
  /** The held condition, whether or not it was withheld (null = the source is published as-is). */
  reason: HeldMarkReason | null;
  /** True when a condition was found but an urgent deadline forced the push anyway. */
  urgentOverride: boolean;
}

/**
 * Classify one breaker-accepted candidate.
 *
 * - `hold`  : the breaker returned the current mark unchanged although the source is elsewhere (cumulative band spent).
 * - `clamp` : the breaker returned a price that is neither the source nor the current mark (band edge, #116 / #125).
 * - `source-frozen`: the breaker would publish the source as-is, but the raw pool price has not changed for
 *   `frozenWithholdMs` (the #214 source-frozen condition).
 *
 * An unseeded breaker (baseline 0) publishes its first price as-is, so it is never a hold or clamp.
 */
export function classifyHeldMark(i: Pick<HeldMarkInput, "smoothedUsd" | "acceptedUsd" | "baselineUsd" | "sourceUnchangedSince" | "nowMs" | "frozenWithholdMs">): HeldMarkReason | null {
  if (i.acceptedUsd !== i.smoothedUsd) {
    return i.baselineUsd > 0 && i.acceptedUsd === i.baselineUsd ? "hold" : "clamp";
  }
  if (
    i.frozenWithholdMs > 0 &&
    i.sourceUnchangedSince !== null &&
    i.nowMs - i.sourceUnchangedSince >= i.frozenWithholdMs
  ) {
    return "source-frozen";
  }
  return null;
}

export function heldMarkDecision(i: HeldMarkInput): HeldMarkDecision {
  const reason = classifyHeldMark(i);
  if (reason === null || !i.enabled) return { withhold: false, reason, urgentOverride: false };
  if (i.deadlineUrgent) return { withhold: false, reason, urgentOverride: true };
  return { withhold: true, reason, urgentOverride: false };
}

/** /health lastError for a withheld unit. Keeps the "push withheld:" prefix the other withhold paths use. */
export function heldMarkMessage(reason: HeldMarkReason): string {
  const what =
    reason === "hold"
      ? "circuit breaker is holding the mark away from the source"
      : reason === "clamp"
        ? "circuit breaker would publish a band-edge price, not the source"
        : "source price has not changed for the frozen-source window";
  return `push withheld: ${what} (J1: opens refused on chain 150 slots after the last push; exits stay open)`;
}

/**
 * KEEPER_HELD_MARK_WITHHOLD: on unless set to exactly "off" / "0" / "false". Anything else (including garbage) is on:
 * a typo must not silently re-open the hole.
 */
export function heldMarkWithholdEnabled(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false");
}

/**
 * KEEPER_FROZEN_SOURCE_WITHHOLD_MS: the raw-price freeze after which pushes stop. Unset = `fallbackMs` (the
 * source-frozen alert threshold, ALERT_SOURCE_FROZEN_MS, so the alert and the withhold use one definition). 0 disables
 * only the frozen rule. Throws on garbage (boot fails loudly rather than guessing).
 */
export function parseFrozenSourceWithholdMs(raw: string | undefined, fallbackMs: number): number {
  if (raw === undefined || raw.trim() === "") return fallbackMs;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error("KEEPER_FROZEN_SOURCE_WITHHOLD_MS must be a non-negative integer (0 disables the frozen-source withhold)");
  }
  return n;
}
