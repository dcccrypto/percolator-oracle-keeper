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
 * The rule here (decision D6, 2026-12-10): withhold only a RE-PUSH of a value the keeper already published, or a push
 * derived from a source that is itself stale.
 *   - hold          : the breaker re-publishes the unchanged held mark -> withhold.
 *   - clamp         : the breaker publishes a band-edge value that differs from the last pushed value -> PUSH it once, so the
 *                     mark steps toward the source and exits / liquidations progress at a price near the market. The next
 *                     cycle returns the same edge (== the new baseline), which is a hold, and is withheld. A NEW edge is
 *                     pushed again (once).
 *   - source-frozen : the source's own update marker has not advanced for the frozen threshold -> withhold. A source
 *                     without a marker (pumpswap) keeps the old rule: the raw price has not changed for the threshold.
 * The VALUE logic is untouched: the 15 s median, the 10 % per-step breaker, the 30 % trailing band and the K-3 snap decide
 * exactly what they decided before, and their bookkeeping is committed exactly as for a push that did not land. Only the
 * send is skipped. On chain the mark then ages, and 150 slots after the last landed push #831 refuses opens while every
 * exit keeps working at the last published mark.
 * Residual: after each pushed clamp edge, opens can fill at that edge price for up to 150 slots.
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
  /**
   * The E6 value this cycle would push (keeper-loop acceptedPublishPrice). A clamp edge is a float (1.3 * 0.7 =
   * 0.9099999999999999) while the baseline is the E6-rounded value that was pushed (0.91), so "unchanged edge" has to be
   * judged at E6, the granularity of what lands on chain. Absent = compare the USD numbers exactly (pre-D6 behaviour).
   */
  publishE6?: bigint;
  /** The breaker baseline BEFORE this check: the mark in force on chain (USD). 0 = unseeded. */
  baselineUsd: number;
  /**
   * Unix ms since which the SOURCE has shown no sign of life; null = no reading yet. Sources with an update marker:
   * the later of "raw price last changed" and "marker last advanced" (keeper-loop.ts sourceLiveSince). Sources
   * without one: the time the raw price has been bit-identical.
   */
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
  /** True: send no push this cycle. Never true for a clamp (a new band edge is pushed once, D6). */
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
 * - `source-frozen`: the source has shown no sign of life for `frozenWithholdMs` (#214).
 * - `clamp` : the breaker returned a price that is neither the source nor the current mark (band edge, #116 / #125). This
 *   is a NEW value (it differs from the baseline = the last pushed value) and is pushed, see heldMarkDecision.
 *
 * An unseeded breaker (baseline 0) publishes its first price as-is, so it is never a hold or clamp.
 */
export function classifyHeldMark(i: Pick<HeldMarkInput, "smoothedUsd" | "acceptedUsd" | "baselineUsd" | "sourceUnchangedSince" | "nowMs" | "frozenWithholdMs"> & { publishE6?: bigint }): HeldMarkReason | null {
  if (i.acceptedUsd !== i.smoothedUsd && i.baselineUsd > 0 && (i.acceptedUsd === i.baselineUsd || unchangedAtE6(i))) return "hold";
  if (
    i.frozenWithholdMs > 0 &&
    i.sourceUnchangedSince !== null &&
    i.nowMs - i.sourceUnchangedSince >= i.frozenWithholdMs
  ) {
    return "source-frozen";
  }
  return i.acceptedUsd !== i.smoothedUsd ? "clamp" : null;
}

/** True when the value this cycle would push is, at E6, the value already on chain (the baseline). */
function unchangedAtE6(i: { publishE6?: bigint; baselineUsd: number }): boolean {
  return i.publishE6 !== undefined && i.publishE6 === BigInt(Math.round(i.baselineUsd * 1_000_000));
}

export function heldMarkDecision(i: HeldMarkInput): HeldMarkDecision {
  const reason = classifyHeldMark(i);
  if (reason === null || !i.enabled) return { withhold: false, reason, urgentOverride: false };
  // D6: a clamp edge that differs from the last pushed value is pushed (once: the next cycle sees it as the baseline = hold).
  if (reason === "clamp") return { withhold: false, reason, urgentOverride: false };
  if (i.deadlineUrgent) return { withhold: false, reason, urgentOverride: true };
  return { withhold: true, reason, urgentOverride: false };
}

/** /health lastError for a withheld unit. Keeps the "push withheld:" prefix the other withhold paths use. */
export function heldMarkMessage(reason: HeldMarkReason): string {
  const what =
    reason === "hold"
      ? "circuit breaker is holding the mark away from the source (unchanged value, already pushed)"
      : reason === "clamp"
        ? "circuit breaker band edge (new edges are pushed once)"
        : "source has shown no update for the frozen-source window";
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
