/**
 * lean/payer-balance.ts — fee-payer low-balance alarm. The keeper's one SOL account pays every fee, rent top-up and priority fee; when it runs dry the cranks
 * stop silently, so the balance is polled and reported as health (warn = code 1, critical = code 2) and as an ALARM log line.
 *
 *   LEAN_PAYER_WARN_SOL      warn below this many SOL     (default 0.5 on mainnet; off elsewhere unless user markets are served: devnet payers are airdropped)
 *   LEAN_PAYER_CRIT_SOL      critical below this many SOL (default 0.1 on mainnet; off elsewhere)
 *   LEAN_PAYER_BALANCE_MS    poll interval                (default 60000)
 *   Setting either threshold turns the alarm on for any cluster; `0` turns it off. Float sizing per host: docs/lean-keeper-mainnet.md.
 */
import type { Connection, PublicKey } from "@solana/web3.js";
import type { LeanCluster } from "./config.ts";

export const LAMPORTS_PER_SOL = 1_000_000_000;
export type BalanceLevel = "ok" | "warn" | "critical" | "unknown";
export interface BalanceThresholds { warnLamports: number; critLamports: number; pollMs: number }

const solEnv = (env: Readonly<Record<string, string | undefined>>, name: string, def: number): number => {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0 || v > 100_000) throw new Error(`${name} must be a number of SOL in [0, 100000], got "${raw}"`);
  return v;
};

/** null = no alarm configured (devnet / local default) */
export function balanceThresholds(cluster: LeanCluster, env: Readonly<Record<string, string | undefined>>, /** strangers can launch markets this payer cranks: on by default */ userMarkets = false): BalanceThresholds | null {
  const on = cluster === "mainnet" || userMarkets, dw = on ? 0.5 : 0, dc = on ? 0.1 : 0;
  const warn = solEnv(env, "LEAN_PAYER_WARN_SOL", dw), crit = solEnv(env, "LEAN_PAYER_CRIT_SOL", dc);
  const pollMs = Number(env.LEAN_PAYER_BALANCE_MS ?? 60_000);
  if (!Number.isFinite(pollMs) || pollMs < 1_000 || pollMs > 3_600_000) throw new Error(`LEAN_PAYER_BALANCE_MS must be in [1000, 3600000], got "${env.LEAN_PAYER_BALANCE_MS}"`);
  if (warn === 0 && crit === 0) return null;
  if (crit > warn && warn > 0) throw new Error(`LEAN_PAYER_CRIT_SOL (${crit}) must not exceed LEAN_PAYER_WARN_SOL (${warn})`);
  return { warnLamports: Math.round(Math.max(warn, crit) * LAMPORTS_PER_SOL), critLamports: Math.round(crit * LAMPORTS_PER_SOL), pollMs };
}

export class PayerBalanceWatch {
  level: BalanceLevel = "unknown";
  lamports: number | null = null;
  lastOkMs = 0;
  /** consecutive failed polls */
  errors = 0;
  private lastAlarmMs = 0;
  constructor(private readonly o: { conn: Pick<Connection, "getBalance">; payer: PublicKey; thresholds: BalanceThresholds; log: (l: string) => void; now?: () => number }) {}
  private now() { return (this.o.now ?? Date.now)(); }

  /** one poll. An RPC error keeps the last level (and counts); the alarm repeats every 10 minutes while the level is not ok. */
  async check(): Promise<BalanceLevel> {
    let lamports: number;
    try { lamports = await this.o.conn.getBalance(this.o.payer, "confirmed"); } catch (e) {
      this.errors++;
      this.o.log(`WARNING payer balance check failed (${String((e as Error)?.message ?? e).slice(0, 100)})`);
      return this.level;
    }
    this.lamports = lamports; this.lastOkMs = this.now(); this.errors = 0;
    const t = this.o.thresholds;
    const next: BalanceLevel = lamports < t.critLamports ? "critical" : lamports < t.warnLamports ? "warn" : "ok";
    const changed = next !== this.level;
    this.level = next;
    const sol = (lamports / LAMPORTS_PER_SOL).toFixed(4);
    if (next === "ok") { if (changed && this.lastAlarmMs) this.o.log(`payer balance recovered: ${sol} SOL`); this.lastAlarmMs = 0; }
    else if (changed || this.now() - this.lastAlarmMs >= 600_000) {
      this.lastAlarmMs = this.now();
      this.o.log(`ALARM payer balance ${next.toUpperCase()}: ${sol} SOL (warn < ${t.warnLamports / LAMPORTS_PER_SOL}, critical < ${t.critLamports / LAMPORTS_PER_SOL}); fund ${this.o.payer.toBase58()}`);
    }
    return next;
  }
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.check();
      await new Promise<void>((r) => { const t = setTimeout(r, this.o.thresholds.pollMs); signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
    }
  }
  health(): { code: 0 | 1 | 2; reasons: string[] } {
    const sol = this.lamports === null ? "?" : (this.lamports / LAMPORTS_PER_SOL).toFixed(4);
    if (this.level === "critical") return { code: 2, reasons: [`payer balance critical: ${sol} SOL`] };
    if (this.level === "warn") return { code: 1, reasons: [`payer balance low: ${sol} SOL`] };
    // a balance that could not be read for 3 polls in a row is degraded: the alarm is blind
    if (this.errors >= 3) return { code: 1, reasons: ["payer balance not readable"] };
    return { code: 0, reasons: [] };
  }
}
