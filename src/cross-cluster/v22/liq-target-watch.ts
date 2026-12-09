/**
 * cross-cluster/v22/liq-target-watch.ts   (J12)
 *
 * The age of every LIQUIDATION TARGET the keeper knows of: an account the keeper measured strictly below its maintenance
 * requirement (a round's Stage-B record that did not land, or the pad-0 screen on account bytes) and that has not been
 * liquidated since. Under strict S1a-4 an account nobody liquidates walks to bankruptcy and the loss lands on insurance,
 * so a target older than the threshold (default 30 s, ALERT_LIQ_TARGET_MAX_AGE_MS) raises a critical alert on the ops
 * channel (log line + /health; webhook/Telegram only with KEEPER_J12_ALERTS_EXTERNAL=on, see alerting.ts OPS_ONLY_ALERT_KINDS).
 *
 * Pure bookkeeping; the v2.2 loop feeds it and reconciles its alerts.
 */
import type { Alert } from "../alerting.ts";

export const LIQ_TARGET_SCOPE = "liq-targets";
export const DEFAULT_LIQ_TARGET_MAX_AGE_MS = 30_000;

/** LiqRecord results that mean "measured liquidatable, not (yet) liquidated". */
const OPEN_RESULTS = new Set(["simulated", "refused", "skipped", "deferred"]);

export interface LiqTarget {
  market: string;
  label: string;
  portfolio: string;
  firstSeenMs: number;
  lastSeenMs: number;
  lastResult: string;
}

export class LiqTargetWatch {
  private readonly targets = new Map<string, LiqTarget>();
  private readonly stats = { opened: 0, liquidated: 0, cleared: 0, maxAgeMs: 0 };

  constructor(private readonly maxAgeMs: number = DEFAULT_LIQ_TARGET_MAX_AGE_MS) {}

  private k(market: string, portfolio: string): string {
    return `${market}:${portfolio}`;
  }

  /** The pad-0 screen (or any other source) says `portfolio` is liquidatable now. Keeps the first-seen time. */
  noteLiquidatable(market: string, label: string, portfolio: string, nowMs: number, why = "screen"): void {
    const key = this.k(market, portfolio);
    const t = this.targets.get(key);
    if (t) {
      t.lastSeenMs = nowMs;
      t.lastResult = why;
      return;
    }
    this.stats.opened++;
    this.targets.set(key, { market, label, portfolio, firstSeenMs: nowMs, lastSeenMs: nowMs, lastResult: why });
  }

  /**
   * Feed one round's liquidation records. `landed` ends a target (a partial liquidation that still leaves the account
   * liquidatable reopens it on the next measurement, with a fresh clock: the keeper acted). `nothing-to-do` ends it.
   * An open result keeps (or starts) its clock. `measured` = every portfolio the round measured exactly; a target of this
   * market that the round measured and did not record is no longer liquidatable and ends.
   */
  noteRound(market: string, label: string, liq: ReadonlyArray<{ key: string; result: string }>, nowMs: number, measured?: ReadonlySet<string>): void {
    const seen = new Set<string>();
    for (const r of liq) {
      seen.add(r.key);
      const key = this.k(market, r.key);
      if (r.result === "landed") {
        if (this.targets.delete(key)) this.stats.liquidated++;
        else this.stats.liquidated++;
        continue;
      }
      if (OPEN_RESULTS.has(r.result)) {
        this.noteLiquidatable(market, label, r.key, nowMs, r.result);
        continue;
      }
      if (this.targets.delete(key)) this.stats.cleared++;
    }
    if (measured) {
      for (const [key, t] of [...this.targets]) {
        if (t.market === market && measured.has(t.portfolio) && !seen.has(t.portfolio)) {
          this.targets.delete(key);
          this.stats.cleared++;
        }
      }
    }
  }

  /** The pad-0 screen says `portfolio` is NOT liquidatable now (price restored, topped up, closed): its target ends. */
  noteHealthy(market: string, portfolio: string): void {
    if (this.targets.delete(this.k(market, portfolio))) this.stats.cleared++;
  }

  /** Forget every target of a market (resolved / removed from the registry). */
  dropMarket(market: string): void {
    for (const [key, t] of [...this.targets]) if (t.market === market) this.targets.delete(key);
  }

  /** Active alerts: one per target older than the threshold. */
  alerts(nowMs: number): Alert[] {
    const out: Alert[] = [];
    for (const t of this.targets.values()) {
      const age = nowMs - t.firstSeenMs;
      if (age > this.stats.maxAgeMs) this.stats.maxAgeMs = age;
      if (age <= this.maxAgeMs) continue;
      out.push({
        kind: "liquidation-target-stale",
        severity: "critical",
        subject: `${t.label}:${t.portfolio.slice(0, 8)}`,
        message: `liquidatable account ${t.portfolio} on ${t.market} not liquidated for ${Math.round(age / 1000)} s (threshold ${Math.round(this.maxAgeMs / 1000)} s; last: ${t.lastResult})`,
        data: { market: t.market, portfolio: t.portfolio, ageMs: age, lastResult: t.lastResult },
      });
    }
    return out;
  }

  health(nowMs: number): Record<string, unknown> {
    const open = [...this.targets.values()].map((t) => ({ market: t.market.slice(0, 8), portfolio: t.portfolio.slice(0, 8), ageMs: nowMs - t.firstSeenMs, last: t.lastResult }));
    return { maxAgeMsThreshold: this.maxAgeMs, open, oldestAgeMs: open.reduce((a, x) => Math.max(a, x.ageMs), 0), ...this.stats };
  }
}
