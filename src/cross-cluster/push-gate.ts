/**
 * PERF prototype (v22-perf-plan-2026-12-08) — NOT wired into the live loop.
 *
 * 1. `decidePush`: event-driven push gate. Push a price unit only when the
 *    source price moved by >= minMoveBps since the last pushed price, or when
 *    heartbeatMs has passed since the last push (so the on-chain mark never
 *    goes staler than the heartbeat). First read always pushes.
 * 2. `createTtlSingleFlight`: dedup for hot idempotent reads such as
 *    getSlot / health probes. Concurrent callers share one in-flight promise,
 *    and a settled value is reused for ttlMs. Rejections are never cached.
 */
export interface PushGateConfig {
  /** Push when |price - lastPushed| / lastPushed >= minMoveBps / 10_000. 0 = push on any change. */
  minMoveBps: number;
  /** Always push when this long has passed since the last push (staleness bound). */
  heartbeatMs: number;
}

export interface PushGateState {
  lastPushedE6: bigint | null;
  lastPushMs: number | null;
}

export type PushReason = "first" | "move" | "heartbeat" | "skip";

export function decidePush(state: PushGateState, priceE6: bigint, nowMs: number, cfg: PushGateConfig): PushReason {
  if (state.lastPushedE6 === null || state.lastPushMs === null) return "first";
  if (nowMs - state.lastPushMs >= cfg.heartbeatMs) return "heartbeat";
  const last = state.lastPushedE6;
  if (last <= 0n) return priceE6 === last ? "skip" : "move";
  const diff = priceE6 > last ? priceE6 - last : last - priceE6;
  // diff/last >= bps/1e4  <=>  diff*1e4 >= bps*last  (integer, no float rounding)
  if (cfg.minMoveBps <= 0) return diff > 0n ? "move" : "skip";
  return diff * 10_000n >= BigInt(Math.ceil(cfg.minMoveBps)) * last ? "move" : "skip";
}

export function recordPush(state: PushGateState, priceE6: bigint, nowMs: number): void {
  state.lastPushedE6 = priceE6;
  state.lastPushMs = nowMs;
}

export function createTtlSingleFlight<T>(fetch: () => Promise<T>, ttlMs: number, now: () => number = Date.now) {
  let value: { v: T; at: number } | null = null;
  let inflight: Promise<T> | null = null;
  let calls = 0;
  return {
    get(): Promise<T> {
      if (value && now() - value.at < ttlMs) return Promise.resolve(value.v);
      if (inflight) return inflight;
      calls++;
      inflight = fetch().then(
        (v) => {
          value = { v, at: now() };
          inflight = null;
          return v;
        },
        (e) => {
          inflight = null;
          throw e;
        },
      );
      return inflight;
    },
    /** Upstream calls actually made (for tests / metrics). */
    get upstreamCalls() {
      return calls;
    },
  };
}
