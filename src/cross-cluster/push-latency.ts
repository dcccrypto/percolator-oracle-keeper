/**
 * Push-to-land latency and push CU, measured from data the push path already has (no extra RPC). v2.2 readiness item 9.
 *
 * - slots to land: `landing slot - nowSlot` for every push tx that landed OK. `nowSlot` is the processed slot the cycle read
 *   at its start (the slot stamped on the push), the landing slot is `getSignatureStatuses(...).slot`, which
 *   `reconcilePushOutcomes` already reads. So this is the whole "cycle saw the price -> mark on chain" path in slots,
 *   including the keeper's own cycle->send time. x ~400 ms per slot gives a wall-clock estimate.
 * - CU: `unitsConsumed` of the preflight simulate the push path already runs, per tx and per push in the tx, against the
 *   per-push CU limit the tx requests.
 *
 * Observability only: recording never throws and never touches what is sent. /health shows `pushLanding` once there is at
 * least one sample (the key set of a keeper that has not landed a push is unchanged).
 */

export const SLOT_MS_ESTIMATE = 400;

export interface WindowSummary {
  n: number;
  p50: number;
  p90: number;
  p99: number;
  max: number;
  min: number;
}

/** Fixed-capacity window of the most recent numeric samples. Non-finite / negative samples are ignored. */
export class SampleWindow {
  private readonly buf: number[] = [];
  private total = 0;
  constructor(private readonly cap = 512) {}

  add(v: number): void {
    if (!Number.isFinite(v) || v < 0) return;
    this.buf.push(v);
    this.total++;
    if (this.buf.length > this.cap) this.buf.splice(0, this.buf.length - this.cap);
  }

  get count(): number {
    return this.total;
  }

  summary(): WindowSummary | null {
    if (this.buf.length === 0) return null;
    const s = [...this.buf].sort((a, b) => a - b);
    // nearest-rank percentile
    const q = (p: number): number => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
    return { n: s.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: s[s.length - 1], min: s[0] };
  }

  reset(): void {
    this.buf.length = 0;
    this.total = 0;
  }
}

export const pushLatency = {
  slotsToLand: new SampleWindow(),
  unitsPerTx: new SampleWindow(),
  unitsPerPush: new SampleWindow(),
  /** CU limit requested per push (COMPUTE_UNIT_LIMIT), set by the push path. */
  cuLimitPerPush: null as number | null,
  /** Landed txs whose status had no usable slot (not counted in slotsToLand). */
  landedNoSlot: 0,
};

/** A push tx landed OK in `landedSlot`; it was stamped with `sentSlot`. */
export function recordPushLanded(sentSlot: bigint | number | null | undefined, landedSlot: number | null | undefined): void {
  try {
    if (sentSlot === null || sentSlot === undefined || landedSlot === null || landedSlot === undefined) {
      pushLatency.landedNoSlot++;
      return;
    }
    const d = Number(landedSlot) - Number(sentSlot);
    if (!Number.isFinite(d) || d < 0) {
      pushLatency.landedNoSlot++;
      return;
    }
    pushLatency.slotsToLand.add(d);
  } catch {
    // observability only
  }
}

/** The preflight simulate of a `pushes`-push tx consumed `units` CU. */
export function recordPushCu(units: number | null | undefined, pushes: number, cuLimitPerPush?: number): void {
  try {
    if (cuLimitPerPush !== undefined) pushLatency.cuLimitPerPush = cuLimitPerPush;
    if (units === null || units === undefined || !Number.isFinite(units) || units <= 0 || pushes <= 0) return;
    pushLatency.unitsPerTx.add(units);
    pushLatency.unitsPerPush.add(units / pushes);
  } catch {
    // observability only
  }
}

/** `{ pushLanding: {...} }` once any sample exists, else `{}` (so /health keeps its key set until then). */
export function pushLatencyHealthFields(): Record<string, unknown> {
  const slots = pushLatency.slotsToLand.summary();
  const tx = pushLatency.unitsPerTx.summary();
  const per = pushLatency.unitsPerPush.summary();
  if (!slots && !tx && pushLatency.landedNoSlot === 0) return {};
  const perPushMax = per?.max ?? null;
  const limit = pushLatency.cuLimitPerPush;
  return {
    pushLanding: {
      slotsToLand: slots,
      estMsP50: slots ? slots.p50 * SLOT_MS_ESTIMATE : null,
      estMsP90: slots ? slots.p90 * SLOT_MS_ESTIMATE : null,
      landedNoSlot: pushLatency.landedNoSlot,
      cuPerTx: tx,
      cuPerPush: per ? { ...per, p50: Math.round(per.p50), p90: Math.round(per.p90), p99: Math.round(per.p99), max: Math.round(per.max), min: Math.round(per.min) } : null,
      cuLimitPerPush: limit,
      cuHeadroomPct: perPushMax !== null && limit ? Math.round((1 - perPushMax / limit) * 1000) / 10 : null,
    },
  };
}

/** Test hook. */
export function resetPushLatency(): void {
  pushLatency.slotsToLand.reset();
  pushLatency.unitsPerTx.reset();
  pushLatency.unitsPerPush.reset();
  pushLatency.cuLimitPerPush = null;
  pushLatency.landedNoSlot = 0;
}
