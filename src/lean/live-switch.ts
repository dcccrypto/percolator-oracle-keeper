/**
 * lean/live-switch.ts — live or dry for the Lean keeper entry point, under the shared fail-safe dry-run switch (src/dry-run-switch.ts).
 *
 * The Lean keeper signs only when it is asked to (`--live`, or LEAN_LIVE=1) AND the shared switch is off. DRY_RUN / KEEPER_DRY_RUN (any value that is not unset / empty / off / 0 / false / no)
 * and `--dry-run` make it dry whatever else is set: a standby keeper started with DRY_RUN=true must never race the primary. A stray value can only make it quieter, never louder.
 */
import { dryRunDecision } from "../dry-run-switch.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** `askedOverride`: whether the run is asked to sign, when the caller has already resolved it (mainnet-guard resolveLive: on mainnet only `--live` asks, never LEAN_LIVE=1) */
export function leanLiveDecision(env: Env, argv: readonly string[], askedOverride?: boolean): { live: boolean; asked: boolean; dryRequested: boolean; warnings: string[]; notice: string } {
  const sw = dryRunDecision(env, argv), asked = askedOverride ?? (argv.includes("--live") || env.LEAN_LIVE === "1");
  const live = asked && !sw.dryRun;
  const notice = live ? "LIVE"
    : sw.dryRun ? `DRY${asked ? " (--live / LEAN_LIVE ignored" : " (--live not given"}: the dry-run switch is on (DRY_RUN / KEEPER_DRY_RUN / --dry-run); every transaction is simulated, nothing is signed or sent)`
      : "DRY (no --live: every transaction is simulated, nothing is signed or sent)";
  return { live, asked, dryRequested: sw.dryRun, warnings: sw.warnings, notice };
}
