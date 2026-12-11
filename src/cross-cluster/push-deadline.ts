/**
 * cross-cluster/push-deadline.ts
 *
 * R3.24 (2026-10-15, swordcat / swordcat-c4 resolved by BandPinExpired after the Mac mini reboot): what the push loop
 * must know about a market's on-chain FAIL-CLOSED DEADLINES before it decides to withhold a push, and whether the
 * market is terminal at all.
 *
 * THE TWO DEADLINES (wrapper 153c62fc / engine release/v22, read-only):
 *
 *   1. Stale resolve (tag 39). `now_slot - config.last_good_oracle_slot >= permissionless_resolve_stale_slots`
 *      (market-state.ts staleResolveWindow). Every landed PushAuthMark advances `last_good_oracle_slot`, so a PUSH
 *      RESETS THIS CLOCK. Once it has matured, the wrapper also refuses every crank on the Live market with
 *      OracleStale(27) (`reject_permissionless_resolve_matured_live_view`, v16_program.rs:13545-13552), so the keeper
 *      cannot accrue, certify or re-anchor anything until a push lands.
 *
 *   2. Band pin (v2.2, recovery_reason 8 BandPinExpired). `now_slot - asset.band_pin_since_slot > band_max_pin_slots`
 *      for any Active/DrainOnly band asset (engine v16.rs:17523-17545), evaluated at CRANK ENTRY (v16.rs:17672) by
 *      anyone's crank. The pin clock is stamped from `asset.slot_last` when an accrual cannot follow its target
 *      (v16.rs:16848-16867) and cleared only by an ACCRUAL that is no longer pinned: the anchor advanced after every
 *      positioned leg was certified this epoch (kernel_band_reanchor_ready, v16.rs:1613), or the target is back
 *      inside the band. A push does NOT touch `band_pin_since_slot`; it only (a) moves the target, which can end an
 *      edge pin at the next accrual, and (b) keeps the oracle fresh so the cranks that certify / re-anchor are not
 *      refused (deadline 1).
 *
 * So withholding a push is safe only while neither deadline is close. When one is, every withheld cycle is a cycle the
 * keeper cannot spend saving the market, and the cost of publishing a short-window median (bounded by the circuit
 * breaker, the band itself and the engine's per-slot step cap) is strictly smaller than an irreversible resolve at a
 * stale price. `urgent` below is that test; the push loop bypasses the smoother's priming gate when it is true.
 *
 * Pure decode + a small per-market cache. The cache is fed by the recovery cranker's per-cycle market read (which
 * also runs once at boot BEFORE the push loop's first cycle) and, for a market the smoother would withhold without a
 * fresh entry, by a targeted read in the push loop itself.
 */
import { PublicKey } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";
import { decodeTerminalState, marketMode, staleResolveWindow } from "./market-state.ts";
import { assetSlotsOff, detectLayout, engineSlotBase, v22LayerFor } from "./market-layout.ts";
import { parseAssetOracleProfileV17 } from "@percolatorct/sdk";
import { decodeMarketRefreshState } from "./positioned-refresh.ts";
import { parsePushAuthMarkGenerationFields } from "./auth-mark-pusher.ts";

const LIFECYCLE_ACTIVE = 2;
const LIFECYCLE_DRAIN_ONLY = 3;
// oracle_mode values with a price-managed profile (wrapper ORACLE_MODE_HYBRID_AFTER_HOURS / EWMA_MARK / AUTH_MARK).
const PRICE_MANAGED_MODES = new Set([1, 2, 3]);

/**
 * A deadline is "close" once HALF of its budget is gone. Half, not a small margin: the keeper needs several push and
 * crank cycles (and, for a pin, a full certification sweep of up to 2 x 256 legs plus an accrual) to act, RPC trouble
 * can eat many of them, and the smoother's priming at the live 15 s window costs only ~5 cycles anyway. Matches the
 * `half` level band.ts already reports for a pin.
 */
export const URGENT_FRACTION_NUM = 1n;
export const URGENT_FRACTION_DEN = 2n;

export type TerminalKind = "resolved" | "closed" | "recovery";

export interface PushDeadline {
  /**
   * Not Live, so never pushed again: Resolved, a CloseSlab tombstone, or Recovery (mode 2, which only steps forward to
   * Resolved; PushAuthMark is refused there). No push, no smoothing, no push / pin alert.
   */
  terminal: TerminalKind | null;
  /** Slot of the read the numbers below are relative to. */
  readSlot: bigint;
  /** Stale-resolve window; null when disabled or not a Live market. */
  stale: { staleSlots: bigint; lastGoodOracleSlot: bigint; remaining: bigint; matured: boolean } | null;
  /** The LONGEST-running pin among the market's Active / DrainOnly band assets; null when none is pinned (or no band). */
  pin: { assetIndex: number; sinceSlot: bigint; durationSlots: bigint; maxPinSlots: bigint; remaining: bigint; expired: boolean } | null;
  /** True when withholding a push risks one of the two deadlines (see the module comment). */
  urgent: boolean;
  /**
   * J1 r3: true only when the STALE-RESOLVE window is past half its budget. Only this one needs an UNHELD push (a push
   * that advances `last_good_oracle_slot`). A band pin is helped only by moving the target, which a HELD push does as
   * well, so pin urgency alone never drops HELD (held-mark-guard.ts). Absent = false.
   */
  staleUrgent?: boolean;
  /**
   * J1 r6 (F3): `staleUrgent` PER ASSET, index = asset slot. The wrapper's resolve maturity is global OR per profile
   * (v16_program.rs global_or_profile_resolve_matured_at_slot: cfg matured, or a price-managed profile whose own
   * `last_good_oracle_slot` is `permissionless_resolve_stale_slots` old), so a non-base asset can be near maturity while
   * asset 0 / cfg is fresh. Read it with `staleUrgentFor`. Absent = use `staleUrgent`.
   */
  staleUrgentByAsset?: boolean[];
  /** Why `urgent` (for the log line and /health); null when not urgent. */
  urgentReason: string | null;
}

function u64(d: Uint8Array, off: number): bigint {
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(off, true);
}

function closeTo(remaining: bigint, budget: bigint): boolean {
  if (budget <= 0n) return false;
  // remaining <= budget * (1 - num/den)  <=>  elapsed >= budget * num/den
  return remaining * URGENT_FRACTION_DEN <= budget * (URGENT_FRACTION_DEN - URGENT_FRACTION_NUM);
}

/**
 * The pin of every configured Active / DrainOnly band asset (`band_epoch != 0 && band_pin_since_slot != 0`), the one
 * closest to expiry first. Empty for a non-band market or a layout this keeper does not decode (never a guess).
 */
export function decodeBandPins(d: Uint8Array, readSlot: bigint): Array<NonNullable<PushDeadline["pin"]>> {
  const det = detectLayout(d);
  // Offsets of the TILED row (variant B 4059-B or variant D 4107-B); any other / unknown row: no pins (never a guess).
  const v22 = det.known ? v22LayerFor(det.layout) : null;
  if (!det.known || !v22) return [];
  const layout = det.layout;
  const g = layout.groupOff;
  const bandBps = u64(d, g + v22.config.bandBps);
  if (bandBps === 0n) return [];
  const maxPinSlots = u64(d, g + v22.config.bandMaxPinSlots);
  const out: Array<NonNullable<PushDeadline["pin"]>> = [];
  for (let i = 0; i < det.slots; i++) {
    const lifecycle = decodeMarketRefreshState(d, i).lifecycle;
    if (lifecycle !== LIFECYCLE_ACTIVE && lifecycle !== LIFECYCLE_DRAIN_ONLY) continue;
    const e = engineSlotBase(layout, i);
    if (u64(d, e + v22.assetBand.epoch) === 0n) continue;
    const sinceSlot = u64(d, e + v22.assetBand.pinSinceSlot);
    if (sinceSlot === 0n) continue;
    const durationSlots = readSlot > sinceSlot ? readSlot - sinceSlot : 0n;
    // engine: expired iff now - since > max_pin
    const expired = durationSlots > maxPinSlots;
    const remaining = expired ? 0n : maxPinSlots - durationSlots;
    out.push({ assetIndex: i, sinceSlot, durationSlots, maxPinSlots, remaining, expired });
  }
  return out.sort((a, b) => (a.remaining < b.remaining ? -1 : a.remaining > b.remaining ? 1 : 0));
}

/**
 * Per-asset stale urgency, mirroring `global_or_profile_resolve_matured_at_slot`: for asset 0 the cfg window close, OR the asset's own
 * price-managed profile (`last_good_oracle_slot != 0`) past half of `permissionless_resolve_stale_slots`.
 */
function staleUrgentByAssetOf(d: Uint8Array, readSlot: bigint, staleSlots: bigint, cfgUrgent: boolean): boolean[] | undefined {
  try {
    const det = detectLayout(d);
    if (!det.known) return undefined;
    const off = assetSlotsOff(det.layout);
    const out: boolean[] = [];
    for (let i = 0; i < det.slots; i++) {
      const lifecycle = decodeMarketRefreshState(d, i).lifecycle;
      if (lifecycle !== LIFECYCLE_ACTIVE && lifecycle !== LIFECYCLE_DRAIN_ONLY) {
        out.push(false);
        continue;
      }
      // Only asset 0 writes cfg.last_good_oracle_slot (v16_program.rs ~31366/31496): the cfg window is asset 0's clock.
      // A non-base asset is judged by its own profile only (a cfg-stale / fresh-asset-3 market keeps asset 3 HELD).
      let urgent = i === 0 && cfgUrgent;
      if (!urgent && staleSlots > 0n) {
        const p = parseAssetOracleProfileV17(d, off + i * det.layout.slotStride);
        if (PRICE_MANAGED_MODES.has(p.oracleMode) && p.lastGoodOracleSlot !== 0n) {
          const elapsed = readSlot > p.lastGoodOracleSlot ? readSlot - p.lastGoodOracleSlot : 0n;
          urgent = closeTo(elapsed >= staleSlots ? 0n : staleSlots - elapsed, staleSlots);
        }
      }
      out.push(urgent);
    }
    return out;
  } catch {
    return undefined; // short / odd account: fall back to the cfg-level flag
  }
}

/** The stale-resolve urgency of ONE asset (falls back to the market-level flag when the per-asset read is absent). */
export function staleUrgentFor(dl: PushDeadline | undefined | null, assetIndex: number): boolean {
  if (!dl) return false;
  const v = dl.staleUrgentByAsset?.[assetIndex];
  return v === undefined ? dl.staleUrgent === true : v;
}

/** Where a market stands against its fail-closed deadlines at `readSlot`. null = not a wrapper market this keeper decodes. */
export function pushDeadlineOf(d: Uint8Array, readSlot: bigint): PushDeadline | null {
  const t = decodeTerminalState(d);
  if (t === null) return null;
  if (t.kind !== "live") return { terminal: t.kind, readSlot, stale: null, pin: null, urgent: false, urgentReason: null };
  if (marketMode(d) === 2) return { terminal: "recovery", readSlot, stale: null, pin: null, urgent: false, urgentReason: null };
  const w = staleResolveWindow(d, readSlot);
  const stale = w && w.enabled ? { staleSlots: w.staleSlots, lastGoodOracleSlot: w.lastGoodOracleSlot, remaining: w.remaining, matured: w.matured } : null;
  let pin: PushDeadline["pin"] = null;
  try {
    pin = decodeBandPins(d, readSlot)[0] ?? null;
  } catch {
    pin = null; // a short / odd account: the stale window alone decides
  }
  const reasons: string[] = [];
  const staleUrgent = stale !== null && closeTo(stale.remaining, stale.staleSlots);
  const staleUrgentByAsset = stale ? staleUrgentByAssetOf(d, readSlot, stale.staleSlots, staleUrgent) : undefined;
  const anyAssetStaleUrgent = staleUrgentByAsset?.some((u) => u) === true;
  if (stale && staleUrgent) {
    reasons.push(stale.matured ? `stale-resolve window MATURED (oracle ${readSlot - stale.lastGoodOracleSlot} slots old)` : `stale-resolve window ${stale.remaining}/${stale.staleSlots} slots left`);
  }
  if (pin && closeTo(pin.remaining, pin.maxPinSlots)) {
    reasons.push(pin.expired ? `band pin EXPIRED on asset ${pin.assetIndex} (${pin.durationSlots} > ${pin.maxPinSlots} slots)` : `band pin on asset ${pin.assetIndex} ${pin.remaining}/${pin.maxPinSlots} slots left`);
  }
  if (stale && !staleUrgent && anyAssetStaleUrgent) {
    const a = staleUrgentByAsset!.findIndex((u) => u);
    reasons.push(`asset ${a} stale-resolve window past half (own profile last_good_oracle_slot)`);
  }
  return { terminal: null, readSlot, stale, pin, urgent: reasons.length > 0, staleUrgent, ...(staleUrgentByAsset ? { staleUrgentByAsset } : {}), urgentReason: reasons.length > 0 ? reasons.join("; ") : null };
}

// ── Per-market cache ────────────────────────────────────────────────────────────────────────────────────────────────

interface CachedDeadline {
  deadline: PushDeadline;
  atMs: number;
}
const byMarket = new Map<string, CachedDeadline>();

/** A cache entry older than this is not trusted to decide a withhold (the push loop re-reads the market). */
export const DEADLINE_FRESH_MS = 30_000;

/** Record a market read (cranker / push loop). Never throws. A market once seen terminal stays terminal (one-way). */
export function recordPushDeadline(marketAddress: string, data: Uint8Array, readSlot: bigint, atMs: number = Date.now()): PushDeadline | null {
  try {
    const prev = byMarket.get(marketAddress);
    if (prev?.deadline.terminal) return prev.deadline;
    const d = pushDeadlineOf(data, readSlot);
    if (d) byMarket.set(marketAddress, { deadline: d, atMs });
    // GH#172: the same read also seeds the circuit breaker's cold-start baseline.
    recordOnChainMarks(marketAddress, data);
    return d;
  } catch {
    return null;
  }
}

// ── GH#172: the last PUSHED mark per asset, for cold-start circuit-breaker seeding ─────────────────────────────────
//
// `crossClusterCircuitBreakerStates` lives in memory, so after a restart every market's `lastPrice`
// is 0 and `checkCircuitBreaker` takes its "First price — always accept" branch: the first push of
// every market after every restart is unbounded. Closed issue #33 was exactly that, and its fix (a
// secondary-source cross-check inside `pushAndCrank`) left the tree with that function in the
// cross-cluster rewrite -- only a REPLICA of it in `security-fixes.test.ts` survives, which is why
// the suite still reports #33 as covered. See GH#172.
//
// Seeding the baseline from chain restores the bound without adding a second price feed: the value
// cached here is what was last PUBLISHED for the asset, i.e. the "stale but TRUSTED" reading
// `mark-smoother.ts` already prefers over an unconfirmed one. `raw_oracle_target_price` rather than
// `effective_price` because the former is the pushed target and the latter lags it by the engine's
// per-slot step cap, which would make the baseline drift conservative-but-wrong after a gap.

/** `market` or `market:assetIndex` -> that asset's `raw_oracle_target_price` (e6) at the last read. */
// The mark is PER LOT (token price x 10^lot_exp, auth-mark-pusher.ts K-1); `lotExp` rides with it so the breaker can be seeded in per-TOKEN units.
const marksByUnit = new Map<string, { mark: bigint; lotExp: number }>();

/** The cache key the push loop uses for a unit: single-asset markets key on the market alone. */
export function markUnitKey(marketAddress: string, assetIndex: number): string {
  return assetIndex === 0 ? marketAddress : `${marketAddress}:${assetIndex}`;
}

/**
 * Decode every asset slot's last pushed mark from a market read and cache it. Never throws: an
 * account this keeper cannot decode simply leaves its units unseeded, and the breaker then behaves
 * exactly as it does today.
 */
export function recordOnChainMarks(marketAddress: string, data: Uint8Array): void {
  try {
    const det = detectLayout(data);
    if (!det.known) return;
    for (let i = 0; i < det.slots; i++) {
      const base = engineSlotBase(det.layout, i);
      const lifecycle = data[base + det.layout.asset.lifecycle];
      // Only a tradable asset has a mark worth trusting as a baseline.
      if (lifecycle !== LIFECYCLE_ACTIVE && lifecycle !== LIFECYCLE_DRAIN_ONLY) continue;
      const mark = u64(data, base + det.layout.asset.rawOracleTargetPrice);
      if (mark <= 0n) continue;
      // lot_exp of this asset: without it the per-lot mark cannot be compared with the breaker's per-token price (a lot_exp > 0 market would trip on every restart).
      const lotExp = parsePushAuthMarkGenerationFields(data, i)?.lotExp;
      if (lotExp === undefined) continue; // unknown unit: leave unseeded (fail-open, logged by the breaker)
      marksByUnit.set(markUnitKey(marketAddress, i), { mark, lotExp });
    }
  } catch {
    // leave unseeded
  }
}

/** The cached last-pushed mark (e6) for a unit, or null when nothing has been read for it yet. */
export function getOnChainMarkE6(marketAddress: string, assetIndex: number): bigint | null {
  return marksByUnit.get(markUnitKey(marketAddress, assetIndex))?.mark ?? null;
}

/** The cached last-pushed mark as a per-TOKEN USD number (mark e6 / 1e6 / 10^lot_exp), or null when unknown. */
export function getOnChainTokenPriceUsd(marketAddress: string, assetIndex: number): number | null {
  const m = marksByUnit.get(markUnitKey(marketAddress, assetIndex));
  return m ? Number(m.mark) / 1e6 / 10 ** m.lotExp : null;
}

/** Test seam. */
export function resetOnChainMarks(): void {
  marksByUnit.clear();
}

/** The cached deadline, or undefined. `maxAgeMs` (default: any age) bounds how old a LIVE entry may be; terminal never ages. */
export function getPushDeadline(marketAddress: string, nowMs: number = Date.now(), maxAgeMs = Number.POSITIVE_INFINITY): PushDeadline | undefined {
  const c = byMarket.get(marketAddress);
  if (!c) return undefined;
  if (c.deadline.terminal) return c.deadline;
  return nowMs - c.atMs <= maxAgeMs ? c.deadline : undefined;
}

/**
 * Stale-resolve urgency for the HELD/withhold decision. Fail-safe: when the cache entry is older than `maxAgeMs` the last
 * cached answer is KEPT (urgency only grows with time; the next refresh replaces it), never dropped because it aged.
 */
export function staleUrgentCached(marketAddress: string, assetIndex: number, nowMs: number, maxAgeMs: number): boolean {
  const dl = getPushDeadline(marketAddress, nowMs, maxAgeMs) ?? getPushDeadline(marketAddress);
  return staleUrgentFor(dl, assetIndex);
}

/** True once the market was seen Resolved / closed. */
export function isKnownTerminal(marketAddress: string): boolean {
  return byMarket.get(marketAddress)?.deadline.terminal != null;
}

/** Mark a market terminal from another signal (the pusher's B20 read). */
export function markTerminal(marketAddress: string, kind: TerminalKind = "resolved", atMs: number = Date.now()): void {
  const prev = byMarket.get(marketAddress);
  if (prev?.deadline.terminal) return;
  byMarket.set(marketAddress, { deadline: { terminal: kind, readSlot: prev?.deadline.readSlot ?? 0n, stale: null, pin: null, urgent: false, urgentReason: null }, atMs });
}

/**
 * Read `markets` in ONE getMultipleAccounts and record each (the push loop calls this only for markets it is about to
 * withhold without a fresh cache entry, i.e. during smoother priming). Never throws; a failed read leaves the cache.
 */
export async function refreshPushDeadlines(
  conn: Pick<Connection, "getMultipleAccountsInfoAndContext">,
  markets: readonly string[],
  atMs: number = Date.now(),
): Promise<void> {
  if (markets.length === 0) return;
  try {
    const res = await conn.getMultipleAccountsInfoAndContext(markets.map((m) => new PublicKey(m)), "processed");
    const slot = BigInt(res.context.slot);
    let missing = 0;
    res.value.forEach((info, i) => {
      if (info) recordPushDeadline(markets[i], new Uint8Array(info.data), slot, atMs);
      else missing++;
    });
    if (missing > 0) noteDeadlineReadFailure(`${missing} market account(s) returned null`, atMs);
    else deadlineReads.consecutiveFailures = 0;
  } catch (err) {
    noteDeadlineReadFailure(err instanceof Error ? err.message : String(err), atMs);
    console.warn(`[loop] deadline read failed (${markets.length} market(s)); the smoother keeps its priming gate this cycle: ${(err instanceof Error ? err.message : String(err)).slice(0, 100)}`);
  }
}

// ── r9: an urgent answer served from an aged entry must not be silent ───────────────────────────────────────────────
/** An urgent stale-resolve answer older than this (its last good read) raises the critical `urgent-aged` alert. */
export const AGED_URGENT_ALERT_MS = 120_000;
const deadlineReads = { consecutiveFailures: 0, totalFailures: 0, lastError: null as string | null, lastFailureAtMs: null as number | null };
function noteDeadlineReadFailure(msg: string, atMs: number): void {
  deadlineReads.consecutiveFailures++;
  deadlineReads.totalFailures++;
  deadlineReads.lastError = msg.slice(0, 100);
  deadlineReads.lastFailureAtMs = atMs;
}
/** Live markets whose cached stale-resolve urgency (kept past DEADLINE_FRESH_MS, see staleUrgentCached) is older than `afterMs`. */
export function agedUrgentMarkets(nowMs: number, afterMs: number = AGED_URGENT_ALERT_MS): Array<{ market: string; readAtMs: number }> {
  const out: Array<{ market: string; readAtMs: number }> = [];
  for (const [market, c] of byMarket) {
    const d = c.deadline;
    if (d.terminal) continue;
    const urgent = d.staleUrgentByAsset ? d.staleUrgentByAsset.some((v) => v === true) : d.staleUrgent === true;
    if (urgent && nowMs - c.atMs > afterMs) out.push({ market, readAtMs: c.atMs });
  }
  return out;
}
/** /health fields: `urgentStaleSince` = unix ms of the oldest aged urgent entry's last read (null = none), plus the read-failure counters. */
export function agedUrgentHealth(nowMs: number): { urgentStaleSince: number | null; urgentStaleMarkets: string[]; deadlineReadFailures: { consecutive: number; total: number; lastError: string | null; lastAtMs: number | null } } {
  const aged = agedUrgentMarkets(nowMs);
  return {
    urgentStaleSince: aged.length > 0 ? Math.min(...aged.map((a) => a.readAtMs)) : null,
    urgentStaleMarkets: aged.map((a) => a.market),
    deadlineReadFailures: { consecutive: deadlineReads.consecutiveFailures, total: deadlineReads.totalFailures, lastError: deadlineReads.lastError, lastAtMs: deadlineReads.lastFailureAtMs },
  };
}
/** Critical alert (ops channel / log only) while any urgent answer is served from an entry older than AGED_URGENT_ALERT_MS. Empty otherwise. */
export function agedUrgentAlerts(nowMs: number): Array<{ kind: "urgent-aged"; severity: "critical"; subject: string; message: string; data: Record<string, string | number | boolean | null> }> {
  const h = agedUrgentHealth(nowMs);
  if (h.urgentStaleSince === null) return [];
  return [{
    kind: "urgent-aged",
    severity: "critical",
    subject: "push",
    message:
      `stale-resolve urgency is being served from a deadline read older than ${AGED_URGENT_ALERT_MS / 1000}s on ${h.urgentStaleMarkets.length} market(s): ` +
      "the deadline reads keep failing, so the keeper keeps pushing UNHELD (opens stay armed) because an unexpected resolution is worse. Fix the devnet RPC / market read.",
    data: { markets: h.urgentStaleMarkets.join(","), sinceMs: h.urgentStaleSince, ageS: Math.round((nowMs - h.urgentStaleSince) / 1000), readFailures: h.deadlineReadFailures.consecutive, lastError: h.deadlineReadFailures.lastError },
  }];
}

/** Drop markets no longer registered. */
export function prunePushDeadlines(keep: ReadonlySet<string>): void {
  for (const m of [...byMarket.keys()]) if (!keep.has(m)) byMarket.delete(m);
}

/** Test hook. */
export function resetPushDeadlines(): void {
  byMarket.clear();
  deadlineReads.consecutiveFailures = 0; deadlineReads.totalFailures = 0; deadlineReads.lastError = null; deadlineReads.lastFailureAtMs = null;
}
