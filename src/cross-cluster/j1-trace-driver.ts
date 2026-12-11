/**
 * J1 trace driver (test / support code only; never imported by keeper-loop.ts).
 *
 * Composes the REAL pieces the way runCycle does, one market, one price unit:
 *   checkCircuitBreaker (src/circuit-breaker.ts, live config) -> acceptedPublishPrice -> splitBreakerCommit ->
 *   heldMarkDecision -> commit (a withheld or null cycle commits only `commitNow`; a pushed cycle commits
 *   commitPublishedBreakerState(commitNow, deferred, now), the push landing in the same cycle).
 *
 * Simplifications, stated: the source series is fed to the breaker directly as the smoothed price (the 15 s median is
 * not modelled), pushes always land, and the push deadline is `urgent` only where the caller says so.
 * Shared by src/cross-cluster/j1-held-mark-guard.test.ts and scripts/j1-held-mark-trace.ts so both run the SAME code.
 */
import { checkCircuitBreaker, type CircuitBreakerConfig, type CircuitBreakerState } from "../circuit-breaker.ts";
import {
  acceptedPublishPrice, cloneCircuitBreakerState, commitPublishedBreakerState, recordRawPrice, recordSourceMarker, sourceLiveSince, splitBreakerCommit,
} from "./keeper-loop.ts";
import { heldMarkDecision, type HeldMarkDecision, type HeldMarkInput, type HeldMarkReason } from "./held-mark-guard.ts";

export const CYCLE_MS = 1_500;
/** Frozen-source withhold used by the frozen scenario: 10 minutes. */
export const FROZEN_WITHHOLD_MS = 600_000;
/** Absolute clock origin handed to the breaker (events report t relative to it). */
export const T0 = 1_700_000_000_000;

/** The live breaker configuration (keeper-loop.ts defaults), `now` / `log` excluded. */
export const LIVE_BREAKER_CONFIG = {
  maxMovePct: 10,
  confirmTrips: 3,
  sustainedRelocationMs: 300_000,
  sustainedRelocationMinChecks: 20,
  driftWindowMs: 3_600_000,
  maxCumulativeMovePct: 30,
} as const;

export type BreakerOutcome = "accept" | "null" | "hold" | "clamp" | "snap";

export interface TraceEvent {
  t_ms: number;
  push: boolean;
  /** E6 price pushed this cycle, or (withheld / null cycle) the mark currently in force. */
  price_e6: number;
  reason: HeldMarkReason | null;
  breaker: BreakerOutcome;
  /** D8: the push carried the HELD flag (does not advance the wrapper's open-freshness slot). False when not pushed. */
  held: boolean;
}

export interface TraceOptions {
  /** Raw source price (USD) at t ms from the start. */
  priceAt: (tMs: number) => number;
  durationMs: number;
  enabled: boolean;
  frozenWithholdMs: number;
  /** True while a fail-closed deadline is urgent (any kind, e.g. a band pin). Default never. */
  urgentAt?: (tMs: number) => boolean;
  /** True while the STALE-RESOLVE deadline is urgent (implies urgentAt). Default never. */
  staleUrgentAt?: (tMs: number) => boolean;
  cycleMs?: number;
  /** D6: the source's update marker at t ms (source-marker.ts); undefined = the adapter exposes none. Default none. */
  markerAt?: (tMs: number) => bigint | undefined;
  /** D8: KEEPER_V22_PUSH_HELD_FLAG. Default off. */
  heldFlag?: boolean;
  /**
   * D8a: decide with this instead of heldMarkDecision (e.g. keeper-loop's loopHeldMarkDecision, which applies the boot
   * switches and, before D8a, the probe status). `enabled` / `heldFlag` are then the decider's own.
   */
  decide?: (i: Omit<HeldMarkInput, "enabled" | "heldFlag">) => HeldMarkDecision;
}

const toE6 = (usd: number): bigint => BigInt(Math.round(usd * 1_000_000));

export function runTrace(o: TraceOptions): TraceEvent[] {
  const cycleMs = o.cycleMs ?? CYCLE_MS;
  let persisted: CircuitBreakerState = {
    symbol: "T", lastPrice: 0, circuitBreakerTrips: 0, cbTripPrice: 0, cbConsecutiveTrips: 0,
  };
  const raw = {
    sourceUnchangedSince: null as number | null, lastRawPriceE6: 0n,
    lastSourceMarker: null as bigint | null, sourceMarkerAdvancedAt: null as number | null,
  };
  const events: TraceEvent[] = [];
  for (let t = 0; t < o.durationMs; t += cycleMs) {
    const now = T0 + t;
    const e6 = toE6(o.priceAt(t));
    const usd = Number(e6) / 1e6;
    recordRawPrice(raw, e6, now);
    recordSourceMarker(raw, o.markerAt?.(t), now);
    const candidate = cloneCircuitBreakerState(persisted);
    const cfg: CircuitBreakerConfig = { ...LIVE_BREAKER_CONFIG, now: () => now, log: () => {} };
    const accepted = checkCircuitBreaker(candidate, usd, cfg);
    if (accepted === null) {
      persisted = candidate;
      events.push({ t_ms: t, push: false, price_e6: Number(toE6(persisted.lastPrice)), reason: null, breaker: "null", held: false });
      continue;
    }
    const publish = acceptedPublishPrice(e6, usd, accepted, persisted.lastPrice);
    const { commitNow, deferred } = splitBreakerCommit(persisted, candidate, publish.priceUsd);
    const inp = {
      smoothedUsd: usd,
      acceptedUsd: accepted,
      publishE6: publish.priceE6,
      baselineUsd: persisted.lastPrice,
      sourceUnchangedSince: sourceLiveSince(raw),
      nowMs: now,
      frozenWithholdMs: o.frozenWithholdMs,
      deadlineUrgent: o.urgentAt?.(t) === true || o.staleUrgentAt?.(t) === true,
      staleDeadlineUrgent: o.staleUrgentAt?.(t) === true,
    };
    const d = o.decide ? o.decide(inp) : heldMarkDecision({ ...inp, enabled: o.enabled, heldFlag: o.heldFlag === true });
    const breaker: BreakerOutcome =
      candidate.cbSnapPending ? "snap"
      : accepted === usd ? "accept"
      : persisted.lastPrice > 0 && (accepted === persisted.lastPrice || publish.priceE6 === toE6(persisted.lastPrice)) ? "hold"
      : "clamp";
    if (d.withhold) {
      persisted = commitNow;
      events.push({ t_ms: t, push: false, price_e6: Number(publish.priceE6), reason: d.reason, breaker, held: false });
    } else {
      persisted = commitPublishedBreakerState(commitNow, deferred, now);
      events.push({ t_ms: t, push: true, price_e6: Number(publish.priceE6), reason: d.reason, breaker, held: d.pushHeld });
    }
  }
  return events;
}

export interface Scenario {
  name: "rug" | "pump" | "frozen";
  priceAt: (tMs: number) => number;
  durationMs: number;
  frozenWithholdMs: number;
}

const STEADY_MS = 60_000;
export const SCENARIOS: Scenario[] = [
  // 100 steady for 60 s, then the source drops to 50 for 8 min.
  { name: "rug", priceAt: (t) => (t < STEADY_MS ? 100 : 50), durationMs: STEADY_MS + 480_000, frozenWithholdMs: FROZEN_WITHHOLD_MS },
  // mirror: 100 -> 140.
  { name: "pump", priceAt: (t) => (t < STEADY_MS ? 100 : 140), durationMs: STEADY_MS + 480_000, frozenWithholdMs: FROZEN_WITHHOLD_MS },
  // raw price bit-identical for 15 min, withhold after 10 min.
  { name: "frozen", priceAt: () => 100, durationMs: 900_000, frozenWithholdMs: FROZEN_WITHHOLD_MS },
];

/**
 * D8: the council r2 Attacker staircase (slow 5 %/h drift for an hour, then a rug to 10). Under D6 alone every cycle is a
 * NEW clamp edge and is pushed; with the HELD flag every one of those pushes is HELD. Kept out of SCENARIOS (the D6 head
 * policy is expected to fail it on chain).
 */
export const STAIRCASE: Scenario & { name: "rug" | "pump" | "frozen" | "staircase" } = {
  name: "staircase" as never,
  priceAt: (t) => (t < 3_600_000 ? 100 - (5 * t) / 3_600_000 : 10),
  durationMs: 3_600_000 + 420_000,
  frozenWithholdMs: FROZEN_WITHHOLD_MS,
};
