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

// ───────────────────────── wiring (flags, default OFF) ─────────────────────────

/** Bounds: the gate may never widen the on-chain mark gap past what the fail-closed deadlines tolerate (push-deadline.ts). */
export const PUSH_GATE_MAX_HEARTBEAT_MS = 60_000;

export interface PushGateEnv {
  KEEPER_PUSH_GATE?: string;
  KEEPER_PUSH_GATE_MIN_MOVE_BPS?: string;
  KEEPER_PUSH_GATE_HEARTBEAT_MS?: string;
}

/** `KEEPER_PUSH_GATE=on` enables it. Defaults: 10 bps, 30 s heartbeat (v22-perf-plan L1). Bad numbers fall back to the defaults; the heartbeat is clamped to [1 s, 60 s]. */
export function pushGateConfigFromEnv(env: PushGateEnv = process.env): PushGateConfig | null {
  if ((env.KEEPER_PUSH_GATE ?? "off").toLowerCase() !== "on") return null;
  const bps = Number(env.KEEPER_PUSH_GATE_MIN_MOVE_BPS ?? 10);
  const hb = Number(env.KEEPER_PUSH_GATE_HEARTBEAT_MS ?? 30_000);
  const minMoveBps = Number.isFinite(bps) && bps >= 0 ? bps : 10;
  const heartbeatMs = Math.min(PUSH_GATE_MAX_HEARTBEAT_MS, Math.max(1_000, Number.isFinite(hb) ? hb : 30_000));
  return { minMoveBps, heartbeatMs };
}

export interface GateCandidate {
  key: string;
  multi: boolean;
  priceE6: bigint;
  depth?: unknown;
}

/**
 * Per-unit push gate. `select` returns the subset of this cycle's pushes to send:
 *  - multi-asset units and pushes that carry a depth attestation are always sent (not gated);
 *  - if ANY gated unit is due for its first push or heartbeat, every gated unit is sent (one aligned, batched heartbeat);
 *  - otherwise only the units whose price moved >= minMoveBps;
 *  - a unit whose fail-closed deadline is known to be close (`urgent`) is always sent.
 * `recordLanded` must be called only for pushes that actually landed, so a dropped push is retried next cycle.
 */
export class PushGate {
  private readonly state = new Map<string, PushGateState>();
  skipped = 0;
  sent = 0;
  constructor(readonly cfg: PushGateConfig) {}

  select<T extends GateCandidate>(pushes: T[], nowMs: number, urgent: (c: T) => boolean = () => false): T[] {
    const reasons = new Map<T, PushReason>();
    let aligned = false;
    for (const p of pushes) {
      if (p.multi || p.depth) continue;
      const s = this.state.get(p.key) ?? { lastPushedE6: null, lastPushMs: null };
      const r = decidePush(s, p.priceE6, nowMs, this.cfg);
      reasons.set(p, r);
      if (r === "first" || r === "heartbeat") aligned = true;
    }
    const out: T[] = [];
    for (const p of pushes) {
      const r = reasons.get(p);
      if (r === undefined || aligned || r === "move" || urgent(p)) out.push(p);
    }
    this.sent += out.length;
    this.skipped += pushes.length - out.length;
    return out;
  }

  recordLanded(key: string, priceE6: bigint, nowMs: number): void {
    let s = this.state.get(key);
    if (!s) this.state.set(key, (s = { lastPushedE6: null, lastPushMs: null }));
    recordPush(s, priceE6, nowMs);
  }

  stats(): { skipped: number; sent: number; minMoveBps: number; heartbeatMs: number } {
    return { skipped: this.skipped, sent: this.sent, minMoveBps: this.cfg.minMoveBps, heartbeatMs: this.cfg.heartbeatMs };
  }
}

/** Minimal shape of the web3.js Connection methods the read cache wraps. */
export interface SlotConn {
  getSlot(commitmentOrConfig?: unknown): Promise<number>;
  getBlockTime(slot: number): Promise<number | null>;
}

/**
 * `KEEPER_READ_CACHE=on`: share one `getSlot` per commitment across all callers for `KEEPER_READ_CACHE_SLOT_MS` (default 400 ms,
 * about one slot), and cache `getBlockTime(slot)` (a finalised slot's time never changes). Nothing else is cached: account and
 * generation reads stay fresh every cycle. A rejected read is never cached. Returns the install report (or null when off).
 */
export function installReadCache(
  conn: SlotConn,
  env: { KEEPER_READ_CACHE?: string; KEEPER_READ_CACHE_SLOT_MS?: string } = process.env,
  now: () => number = Date.now,
): { slotUpstream: () => number; blockTimeUpstream: () => number } | null {
  if ((env.KEEPER_READ_CACHE ?? "off").toLowerCase() !== "on") return null;
  const ttl = Math.min(2_000, Math.max(50, Number(env.KEEPER_READ_CACHE_SLOT_MS ?? 400) || 400));
  const rawSlot = conn.getSlot.bind(conn);
  const rawBt = conn.getBlockTime.bind(conn);
  const slots = new Map<string, ReturnType<typeof createTtlSingleFlight<number>>>();
  let slotCalls = 0;
  conn.getSlot = (c?: unknown) => {
    const k = typeof c === "string" ? c : c && typeof c === "object" && "commitment" in (c as object) ? String((c as { commitment?: string }).commitment) : "default";
    let sf = slots.get(k);
    if (!sf) {
      sf = createTtlSingleFlight(() => (slotCalls++, rawSlot(c)), ttl, now);
      slots.set(k, sf);
    }
    return sf.get();
  };
  const bts = new Map<number, Promise<number | null>>();
  let btCalls = 0;
  conn.getBlockTime = (slot: number) => {
    const hit = bts.get(slot);
    if (hit) return hit;
    btCalls++;
    const p = rawBt(slot).then(
      (v) => {
        if (v === null) bts.delete(slot); // not yet available: ask again next time
        return v;
      },
      (e) => {
        bts.delete(slot);
        throw e;
      },
    );
    bts.set(slot, p);
    if (bts.size > 512) bts.delete(bts.keys().next().value as number);
    return p;
  };
  return { slotUpstream: () => slotCalls, blockTimeUpstream: () => btCalls };
}
