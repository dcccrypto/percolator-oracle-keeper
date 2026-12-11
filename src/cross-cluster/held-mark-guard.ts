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
 * Residual (D6 alone): after each pushed clamp edge, opens can fill at that edge price for up to 150 slots, and a staircase
 * edge (new every cycle) keeps them armed for the whole clamp (council r2). D8 closes it: with KEEPER_V22_PUSH_HELD_FLAG
 * on, every clamp-edge push carries PushAuthMark's HELD flag byte, which writes the mark but leaves the wrapper's
 * `last_good_oracle_slot`, so opens are refused from 150 slots after the last UNHELD push however many edges follow.
 *
 * One exception, fail-open on purpose: when the STALE-RESOLVE window is past half its budget (push-deadline.ts
 * `staleUrgent`), the keeper pushes as before and UNHELD (that push exists to advance `last_good_oracle_slot`). An
 * irreversible resolve at a stale price is worse than reopening opens for one 150-slot window (residual, recorded).
 * Band-pin urgency alone (council j1-838-545-r3) does NOT drop HELD and does NOT un-withhold a hold: a push helps a pin
 * only by moving the target (push-deadline.ts header), which a HELD clamp edge does, and an unchanged hold value moves
 * nothing. With the stale-resolve window off (InitMarket default), no hold or clamp is ever pushed unheld.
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
  /** A fail-closed on-chain deadline is close (push-deadline.ts `PushDeadline.urgent`). Unknown = false. Informational here. */
  deadlineUrgent: boolean;
  /**
   * The stale-resolve deadline is close (push-deadline.ts `PushDeadline.staleUrgent`). Unknown / absent = false. The ONLY
   * input that pushes a held condition, and the only one that sends a clamp edge without HELD.
   */
  staleDeadlineUrgent?: boolean;
  /** Master switch (KEEPER_HELD_MARK_WITHHOLD). False = push exactly as before. */
  enabled: boolean;
  /**
   * D8 (KEEPER_V22_PUSH_HELD_FLAG, default off): the wrapper accepts PushAuthMark's trailing HELD flag byte. A pushed
   * clamp edge then carries HELD, so it moves the mark (exits and liquidations price at the edge) without advancing
   * `last_good_oracle_slot`: opens stay refused from 150 slots after the last UNHELD push. Absent = false.
   */
  heldFlag?: boolean;
}

export interface HeldMarkDecision {
  /** True: send no push this cycle. Never true for a clamp (a new band edge is pushed once, D6). */
  withhold: boolean;
  /** The held condition, whether or not it was withheld (null = the source is published as-is). */
  reason: HeldMarkReason | null;
  /** True when a condition was found but the stale-resolve deadline forced the push anyway (unheld). */
  urgentOverride: boolean;
  /**
   * D8: send this push with the HELD flag byte. Only a clamp edge (with `heldFlag` on and the guard enabled), never a
   * stale-urgent push: that push exists to advance the on-chain stale clock, which a HELD push does not.
   */
  pushHeld: boolean;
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
  if (reason === null || !i.enabled) return { withhold: false, reason, urgentOverride: false, pushHeld: false };
  // D6: a clamp edge that differs from the last pushed value is pushed (once: the next cycle sees it as the baseline = hold).
  // D8: with the HELD flag on it goes out HELD (moves the mark, does not re-arm opens), unless the STALE-RESOLVE deadline
  // is urgent. A band-pin deadline keeps HELD (council j1-838-545-r3): the HELD edge moves the target just the same.
  const staleUrgent = i.staleDeadlineUrgent === true;
  if (reason === "clamp") {
    const flag = i.heldFlag === true;
    return { withhold: false, reason, urgentOverride: flag && staleUrgent, pushHeld: flag && !staleUrgent };
  }
  // Only stale-resolve urgency re-pushes a hold / frozen value (unheld, to advance the stale clock). Pin urgency does not:
  // an unchanged value does not move the target, so it cannot end a pin.
  if (staleUrgent) return { withhold: false, reason, urgentOverride: true, pushHeld: false };
  // D8 call: a hold or a frozen source stays WITHHELD even with the HELD flag on (an unchanged value moves nothing for
  // exits; withholding keeps tag 104's pause and the wrapper's volatility sample exactly as under D6).
  return { withhold: true, reason, urgentOverride: false, pushHeld: false };
}

/**
 * KEEPER_V22_PUSH_HELD_FLAG (D8): on/1/true/yes or off/0/false/no, case-insensitive; unset = OFF. Anything else throws
 * (boot fails loudly). Turn on ONLY once the devnet wrapper accepts the 36 / 45-byte PushAuthMark (prog#838 D8): an old
 * wrapper refuses the flagged push (InvalidInstructionData), so with the flag on there it would stop every clamp push.
 */
export function pushHeldFlagEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return false;
  const v = raw.trim().toLowerCase();
  if (v === "on" || v === "1" || v === "true" || v === "yes") return true;
  if (v === "off" || v === "0" || v === "false" || v === "no") return false;
  throw new Error("KEEPER_V22_PUSH_HELD_FLAG must be on/off (1/0, true/false, yes/no)");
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
