/**
 * PERF (v22-perf-plan-2026-12-08). Wired into the keeper loop behind KEEPER_PUSH_GATE / KEEPER_READ_CACHE, both default OFF.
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
  /**
   * Heartbeat slack: a heartbeat is due once `heartbeatMs - slackMs` has passed. Without it a cycle that lands just short of the
   * heartbeat waits a whole extra cycle, so the real gap is quantised UP to the next cycle boundary.
   */
  slackMs?: number;
  /** A push we sent but have not seen land counts as the gate state for this long; after it the unit is due again. */
  graceMs?: number;
}

export interface PushGateState {
  lastPushedE6: bigint | null;
  lastPushMs: number | null;
}

export type PushReason = "first" | "move" | "heartbeat" | "skip";

export function decidePush(state: PushGateState, priceE6: bigint, nowMs: number, cfg: PushGateConfig): PushReason {
  if (state.lastPushedE6 === null || state.lastPushMs === null) return "first";
  if (nowMs - state.lastPushMs + (cfg.slackMs ?? 0) >= cfg.heartbeatMs) return "heartbeat";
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
export const PUSH_GATE_MAX_HEARTBEAT_MS = 30_000;
export const PUSH_GATE_DEFAULT_HEARTBEAT_MS = 10_000;
export const PUSH_GATE_DEFAULT_SLACK_MS = 1_500;
export const PUSH_GATE_DEFAULT_GRACE_MS = 7_000;

export interface PushGateEnv {
  KEEPER_PUSH_GATE?: string;
  KEEPER_PUSH_GATE_MIN_MOVE_BPS?: string;
  KEEPER_PUSH_GATE_HEARTBEAT_MS?: string;
  KEEPER_PUSH_GATE_SLACK_MS?: string;
  KEEPER_PUSH_GATE_GRACE_MS?: string;
}

/**
 * `KEEPER_PUSH_GATE=on` enables it. Note: a heartbeat below about 6 s is shorter than the landing read-back (4 s minimum age + one cycle), so nothing is
 * ever confirmed and every unit stays due: the gate then fails open (gates nothing). Use >= 6 s.
 * Defaults: 10 bps move trigger, 10 s heartbeat, 1.5 s heartbeat slack (about one cycle), 7 s landing grace (<= heartbeat - slack).
 * Bad numbers fall back to the defaults; the heartbeat is clamped to [1 s, 30 s].
 */
export function pushGateConfigFromEnv(env: PushGateEnv = process.env): PushGateConfig | null {
  if ((env.KEEPER_PUSH_GATE ?? "off").toLowerCase() !== "on") return null;
  const bps = Number(env.KEEPER_PUSH_GATE_MIN_MOVE_BPS ?? 10);
  const hb = Number(env.KEEPER_PUSH_GATE_HEARTBEAT_MS ?? PUSH_GATE_DEFAULT_HEARTBEAT_MS);
  const sl = Number(env.KEEPER_PUSH_GATE_SLACK_MS ?? PUSH_GATE_DEFAULT_SLACK_MS);
  const gr = Number(env.KEEPER_PUSH_GATE_GRACE_MS ?? PUSH_GATE_DEFAULT_GRACE_MS);
  const minMoveBps = Number.isFinite(bps) && bps >= 0 ? bps : 10;
  const heartbeatMs = Math.min(PUSH_GATE_MAX_HEARTBEAT_MS, Math.max(1_000, Number.isFinite(hb) ? hb : PUSH_GATE_DEFAULT_HEARTBEAT_MS));
  const slackMs = Math.min(heartbeatMs / 2, Math.max(0, Number.isFinite(sl) ? sl : PUSH_GATE_DEFAULT_SLACK_MS));
  // grace must stay inside the heartbeat, or a dropped push could hold the unit past its own staleness bound
  const graceMs = Math.min(Math.max(1_000, heartbeatMs - slackMs), Math.max(2_000, Number.isFinite(gr) ? gr : PUSH_GATE_DEFAULT_GRACE_MS));
  return { minMoveBps, heartbeatMs, slackMs, graceMs };
}

/**
 * `KEEPER_PUSH_GATE_DEPTH=on` (default off; only meaningful with KEEPER_PUSH_GATE=on): gate pushes that carry a G8 depth attestation
 * like any other unit (10 bps price move / heartbeat), and also send them when the attested depth moved >= minMoveBps. Off = the
 * #537 behaviour, where every depth-carrying push is sent every cycle. Why: on the live 6-market keeper at the 1.5 s cycle the 4
 * PumpSwap markets carry depth, so one batched push went out every cycle (~37 tx/min, ~409 RPC/min).
 */
export function pushGateDepthEnabled(env: { KEEPER_PUSH_GATE_DEPTH?: string } = process.env): boolean {
  return (env.KEEPER_PUSH_GATE_DEPTH ?? "off").toLowerCase() === "on";
}

/** `KEEPER_PUSH_GATE_DEPTH_MOVE_BPS`: depth-move trigger, default 10, clamped to [1, 50] so a loose price threshold cannot
 *  silently loosen the depth trigger (review 544 L2). */
export const PUSH_GATE_DEPTH_MOVE_BPS_MAX = 50;
export function pushGateDepthMoveBps(env: { KEEPER_PUSH_GATE_DEPTH_MOVE_BPS?: string } = process.env): number {
  const v = Number(env.KEEPER_PUSH_GATE_DEPTH_MOVE_BPS ?? 10);
  if (!Number.isFinite(v) || v <= 0) return 10;
  return Math.min(PUSH_GATE_DEPTH_MOVE_BPS_MAX, Math.max(1, v));
}

/**
 * PERF (rpc-trim 2026-12-08): true when KEEPER_PUSH_GATE=on. Then the per-cycle processed-slot prefetch is lazy (keeper-loop
 * startPreSendReads): issued only when the push step awaits it, so a cycle whose pushes the gate withholds costs no getSlot.
 */
export function lazySlotReadEnabled(env: { KEEPER_PUSH_GATE?: string } = process.env): boolean {
  return (env.KEEPER_PUSH_GATE ?? "off").toLowerCase() === "on";
}

export interface GateCandidate {
  key: string;
  multi: boolean;
  priceE6: bigint;
  depth?: unknown;
  /** Depth mode 2 (KEEPER_PUSH_DEPTH_ONCHAIN): the active same-cluster pin. The program reads that pool at push time, so the
   *  unpredictable push timing is its only anti-bracketing defence (SEC-RC L-3): such units are never depth-gated. */
  dex?: unknown;
}

/** Depth attestation value of a gate candidate (PushDepth.depthE6), or null when the push carries no depth. */
export function gateDepthE6(depth: unknown): bigint | null {
  if (depth && typeof depth === "object" && typeof (depth as { depthE6?: unknown }).depthE6 === "bigint") {
    return (depth as { depthE6: bigint }).depthE6;
  }
  return null;
}

/** |a - b| / b >= bps, integer math. b <= 0: any change. */
function movedBps(a: bigint, b: bigint, bps: number): boolean {
  const diff = a > b ? a - b : b - a;
  if (b <= 0n || bps <= 0) return diff > 0n;
  return diff * 10_000n >= BigInt(Math.ceil(bps)) * b;
}

/**
 * Per-unit push gate. `select` returns the subset of this cycle's pushes to send:
 *  - multi-asset units are always sent (not gated); pushes that carry a depth attestation are always sent too, unless
 *    KEEPER_PUSH_GATE_DEPTH=on (then they are gated like any unit, and are also due when the attested depth moved >= minMoveBps);
 *  - if ANY gated unit is due for its first push or heartbeat, every gated unit is sent (one aligned, batched heartbeat);
 *  - otherwise only the units whose price moved >= minMoveBps;
 *  - a unit whose fail-closed deadline is known to be close (`urgent`) is always sent.
 *
 * State is recorded only for pushes that LANDED. A send accepted by the RPC is only "pending" (`markSent`): it holds the unit for at
 * most `graceMs` so an unchanged price is not re-sent every cycle while the confirmation (the pusher's own getSignatureStatuses
 * read-back, `landedSeq`) is in flight; `reconcile` promotes it to the confirmed state once the chain shows our observation
 * sequence landed, and drops it if it did not land within `graceMs`, which makes the unit due again right away. The heartbeat
 * reference is therefore always the last push seen on chain, never one that was merely accepted by an RPC node.
 */
export class PushGate {
  private readonly state = new Map<string, PushGateState>();
  private readonly pending = new Map<string, { priceE6: bigint; sentAtMs: number; genKey: string; seq: bigint; heldPastGrace?: boolean; depthE6?: bigint | null }>();
  /** Depth attested by the last confirmed push of a unit (KEEPER_PUSH_GATE_DEPTH). */
  private readonly depthState = new Map<string, bigint | null>();
  /** Pushes past the grace window that a completed status read (after they were old enough) showed neither landed nor superseded. */
  recheckDropped = 0;
  /** Pushes past the grace window that a completed status read showed landed (or superseded by a newer landed push of ours). */
  lateConfirmed = 0;
  /** Held-past-grace pending pushes replaced by a newer send before a covering status read came in (also counted in unconfirmed). */
  heldSuperseded = 0;
  skipped = 0;
  sent = 0;
  landedConfirmed = 0;
  unconfirmed = 0;
  constructor(readonly cfg: PushGateConfig, readonly gateDepth: boolean = false, readonly depthMoveBps: number = 10) {}

  /** Effective (price, time, depth) a decision uses, mirroring effective(). */
  private effectiveDepth(key: string, nowMs: number): { known: boolean; depthE6: bigint | null } {
    const p = this.pending.get(key);
    if (p && (nowMs - p.sentAtMs < (this.cfg.graceMs ?? PUSH_GATE_DEFAULT_GRACE_MS) || p.heldPastGrace)) {
      return { known: p.depthE6 !== undefined, depthE6: p.depthE6 ?? null };
    }
    return { known: this.depthState.has(key), depthE6: this.depthState.get(key) ?? null };
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  /** The state a decision uses: the pending (provisional) push while inside its grace window, else the last confirmed one. */
  private effective(key: string, nowMs: number): PushGateState {
    const p = this.pending.get(key);
    // Inside the grace window the pending push is provisional state. Past the grace window it is provisional only while it is
    // being re-checked (heldPastGrace): a completed status read has not yet shown it lost.
    if (p && (nowMs - p.sentAtMs < (this.cfg.graceMs ?? PUSH_GATE_DEFAULT_GRACE_MS) || p.heldPastGrace)) {
      return { lastPushedE6: p.priceE6, lastPushMs: p.sentAtMs };
    }
    return this.state.get(key) ?? { lastPushedE6: null, lastPushMs: null };
  }

  select<T extends GateCandidate>(pushes: T[], nowMs: number, urgent: (c: T) => boolean = () => false): T[] {
    const reasons = new Map<T, PushReason>();
    let aligned = false;
    for (const p of pushes) {
      if (p.multi || (p.depth && !this.gateDepth)) continue;
      if (this.gateDepth && p.dex) continue; // review 544 M1: depth mode 2 (pinned pool read on chain at push time) is never depth-gated
      const r = decidePush(this.effective(p.key, nowMs), p.priceE6, nowMs, this.cfg);
      reasons.set(p, r);
      if (r === "first" || r === "heartbeat") aligned = true;
    }
    // Depth-gated units (mode 1 only; mode-2 pinned units are never depth-gated, see GateCandidate.dex): a depth attestation
    // that moved >= depthMoveBps since the unit's last (provisional) push makes that unit due. A depth move is a "move": it sends
    // only that unit and does not trigger the aligned batch (only first/heartbeat align).
    if (this.gateDepth) {
      for (const p of pushes) {
        if (p.multi || !p.depth || p.dex) continue;
        const r = reasons.get(p);
        if (r !== "skip") continue;
        const d = gateDepthE6(p.depth);
        const e = this.effectiveDepth(p.key, nowMs);
        if (d !== null && (!e.known || e.depthE6 === null || movedBps(d, e.depthE6, this.depthMoveBps))) reasons.set(p, "move");
      }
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

  /** The RPC accepted this push. It is NOT recorded as landed yet. `seq` is the observation sequence we sent for `genKey`. */
  markSent(key: string, priceE6: bigint, nowMs: number, genKey: string, seq: bigint, depthE6?: bigint | null): void {
    const cur = this.pending.get(key);
    if (cur && cur.sentAtMs > nowMs) return; // an abandoned older cycle resuming after a newer one must not overwrite it
    const done = this.state.get(key);
    if (done && done.lastPushMs !== null && done.lastPushMs > nowMs) return; // ... nor re-promote over a newer landed push
    if (cur?.heldPastGrace) {
      // Review M2: a held-past-grace pending push replaced by a newer send before a covering status read came in is a re-send; count it (in unconfirmed too).
      this.unconfirmed++;
      this.heldSuperseded++;
    }
    this.pending.set(key, { priceE6, sentAtMs: nowMs, genKey, seq, ...(depthE6 !== undefined ? { depthE6 } : {}) });
  }

  /** Promote pending pushes that landed (chain-confirmed sequence >= ours); drop those that did not within the grace window. */
  reconcile(
    nowMs: number,
    landedSeq: (genKey: string) => bigint,
    /**
     * Completion time of the last SUCCESSFUL status read (ms). When given, a pending push past the grace window is not dropped
     * (and so not re-sent) until a status read that could cover it has completed: one completed at or after
     * `sentAtMs + statusMinAgeMs`. If that read shows it landed, or shows a newer push of ours landed for the asset
     * (landedSeq >= seq), it is confirmed instead. Undefined = old behaviour (drop at the grace window).
     */
    statusReadCompletedAtMs?: number,
    statusMinAgeMs = 4_000,
    /** Upper bound on the extra hold while waiting for that status read, so a failing RPC cannot hold a unit forever. */
    maxHoldMs = 5_000,
  ): void {
    for (const [key, p] of [...this.pending]) {
      const pastGrace = nowMs - p.sentAtMs >= (this.cfg.graceMs ?? PUSH_GATE_DEFAULT_GRACE_MS);
      if (landedSeq(p.genKey) >= p.seq) {
        let s = this.state.get(key);
        if (!s) this.state.set(key, (s = { lastPushedE6: null, lastPushMs: null }));
        recordPush(s, p.priceE6, p.sentAtMs);
        if (p.depthE6 !== undefined) this.depthState.set(key, p.depthE6);
        this.pending.delete(key);
        this.landedConfirmed++;
        if (pastGrace) this.lateConfirmed++;
      } else if (pastGrace) {
        // Covered = a SUCCESSFUL read whose due cutoff includes this push: cutoff - minAge >= sentAt.
        const covered = statusReadCompletedAtMs !== undefined && statusReadCompletedAtMs >= p.sentAtMs + statusMinAgeMs;
        const holdExpired = nowMs - p.sentAtMs >= (this.cfg.graceMs ?? PUSH_GATE_DEFAULT_GRACE_MS) + maxHoldMs;
        if (statusReadCompletedAtMs === undefined || covered || holdExpired) {
          this.pending.delete(key);
          this.unconfirmed++;
          if (statusReadCompletedAtMs !== undefined && covered) this.recheckDropped++;
        } else {
          p.heldPastGrace = true;
        }
      }
    }
  }

  /** Pending pushes that are past the grace window and waiting for a status read that covers them. */
  awaitingRecheck(nowMs: number): boolean {
    for (const p of this.pending.values()) if (p.heldPastGrace || nowMs - p.sentAtMs >= (this.cfg.graceMs ?? PUSH_GATE_DEFAULT_GRACE_MS)) return true;
    return false;
  }

  /** Direct record (tests, and callers that already hold landed evidence). */
  recordLanded(key: string, priceE6: bigint, nowMs: number): void {
    let s = this.state.get(key);
    if (!s) this.state.set(key, (s = { lastPushedE6: null, lastPushMs: null }));
    recordPush(s, priceE6, nowMs);
    this.pending.delete(key);
  }

  stats(): { skipped: number; sent: number; minMoveBps: number; heartbeatMs: number; pending: number; landedConfirmed: number; unconfirmed: number; lateConfirmed: number; recheckDropped: number; heldSuperseded: number } {
    return {
      skipped: this.skipped,
      sent: this.sent,
      minMoveBps: this.cfg.minMoveBps,
      heartbeatMs: this.cfg.heartbeatMs,
      pending: this.pending.size,
      landedConfirmed: this.landedConfirmed,
      unconfirmed: this.unconfirmed,
      lateConfirmed: this.lateConfirmed,
      recheckDropped: this.recheckDropped,
      heldSuperseded: this.heldSuperseded,
      ...(this.gateDepth ? { gateDepth: true, depthMoveBps: this.depthMoveBps } : {}),
    };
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
