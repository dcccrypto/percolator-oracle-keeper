/**
 * cross-cluster/v22/flags.ts
 *
 * Every v2.2 keeper behaviour is gated by an env flag and DEFAULT OFF. With all of them unset the v2.2 layer is
 * never started (cross-cluster.ts checks `flags.enabled`), the legacy cranker / fee job / vault-LP cranker take
 * exactly the paths they took before, and the /health body gains no key. See README "v2.2 keeper".
 *
 *   KEEPER_V22                    master switch "on"|"off" (default off). Nothing below runs without it.
 *   KEEPER_V22_DRY_RUN            "on": every v2.2 cranker simulates and LOGS what it would send; sends nothing.
 *   KEEPER_V22_TICK_MS            v2.2 loop tick (default 20000)
 *   KEEPER_V22_FEE_CRANK_BOND     tag 78 on bond markets (LP crank first, ext + writable LP + tranche tail)
 *   KEEPER_V22_SWEEP              positioned-refresh sweep for v2.2 markets ([LP crank, refresh xN], weight-budgeted)
 *   KEEPER_V22_SETTLE_PAIRING     off | prefer | strict   (default prefer; only acts when KEEPER_V22_SWEEP is on)
 *   KEEPER_V22_LP_MAX_UNSETTLED_MS  longest the vault LP may go unsettled by the keeper while the market is otherwise healthy (default 300000 = 5 min);
 *                                 then ONE full paired round with the LP last runs regardless (same shape as the protective round)
 *   KEEPER_V22_LIQUIDATE          F1: a liquidation crank (a SECOND no-observation crank on the account) in the SAME sweep tx as the refresh of every
 *                                account measured at or below maintenance after the simulated refresh; simulate first, fall back to the plain refresh
 *   KEEPER_V22_LIQUIDATE_PAD_BPS  plan-time pad over maintenance, in bps of notional (default 500): accounts within it weigh more in the round plan
 *   KEEPER_V22_LIQUIDATE_MAX_PER_TX  most liquidation cranks one sweep tx carries (default 4; the 1.4M CU and 1,232 B limits bound it further)
 *   KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP  bigtest F2 (default off, but REQUIRED: with KEEPER_V22=on and not a dry run the keeper refuses to
 *                                start without it, RC14 2 / engine #431 S1(a), see assertV22StartupGates): append the market's BOUND vault-LP portfolio as the last account of the
 *                                refresh + liquidation cranks of every flagged account, so the wrapper matches a clean liquidation against
 *                                the vault LP instead of ADL-scaling its side (no reduce-only latch, error 120). NEEDS a wrapper built
 *                                from percolator-prog feat/v22-wrap-liq-adl-latch: the deployed wrapper reads that account as the
 *                                cranker-reward slot and refuses the tx (the simulation then falls back to the plain refresh).
 *   KEEPER_V22_HOLDING_RENT       tag 106 settle on rent markets
 *   KEEPER_V22_RENT_CADENCE_SLOTS slots between rent settles of one portfolio (default 9000, about one hour)
 *   KEEPER_V22_DUST_SWEEP         tag 118 (OFF by default, own flag; band markets only)
 *   KEEPER_V22_ADL_WIND_DOWN      tag 104 AdlWindDown on close-only v2.2 assets (OFF by default, own flag; v22/adl-wind-down.ts): arm the episode,
 *                                 then force-close the reduce-only side's legs at the mark once the program says the bound expired
 *   KEEPER_V22_RECOVERY_EXIT      tags 64 / 130 / 5 / 45 on RECOVERY assets of a Live v2.2 market (OFF by default, own flag; v22/recovery-exit.ts): after
 *                                 last_good_oracle_slot + force_close_delay_slots, pair-close at the frozen mark (64), single-close the residue (130,
 *                                 window max(delay,10)), crank retained zero-basis obligation legs (5), then FinalizeResetSide (45)
 *   KEEPER_V22_G9                 tag 111 propose -> wait 9,000 slots -> draw, and restore
 *   KEEPER_V22_G9_DRY_RUN         default ON: G9 logs only until this is set to "off" explicitly
 *   KEEPER_V22_G9_ALLOW_ANY_ORACLE_MODE  "on" skips the Hybrid-only gate (devnet testing; a mainnet wrapper refuses anyway)
 *   KEEPER_V22_G9_DRAW_CAP_ATOMS  cap passed to draw (mode 0) in atoms (default 18446744073709551615 = "the program's own caps decide")
 *   KEEPER_V22_STAKE_SYNC         stake tag 31 SyncInsuranceDeployment
 *   KEEPER_V22_STAKE_SYNC_INTERVAL_MS  minimum ms between syncs of one pool (default 60000)
 *   KEEPER_V22_STAKE_COMMIT_TARGET  stake tag 33 CommitDeployTarget once a proposed deploy target's timelock has elapsed (permissionless; DEFAULT OFF)
 *   KEEPER_V22_EARN_EXIT          keeper-executed Earn exits (tag 77, keeper_ok requests)
 *   KEEPER_V22_MAINNET_BUILD      "on": the wrapper is a mainnet-flavoured build (G9 modes 0 and 2 take the allowlist + leg accounts)
 *   KEEPER_V22_ACCRUE_ANCHORS     "market:flatPortfolio,..." accrue-only crank targets (optional; else discovered)
 *   VAULT_LP_LONE_CRANK           "on" (default, today's behaviour) | "off": the lone LP crank 1.5 s after a landed push
 *
 * Market lifecycle (v22/lifecycle*.ts; plan v22-market-lifecycle-plan-2026-10-25 section 2 option C):
 *   KEEPER_V22_LIFECYCLE          "on" (default) | "off": the READ-ONLY dead-market classifier (NEVER-CONNECTED / DEAD-PRICE warn+matured /
 *                                 DEAD-INTEREST), /health `v22.lifecycle` and its alerts. Sends nothing.
 *   KEEPER_V22_STALE_RESOLVE      "off" (DEFAULT) | "dry" | "on": the permissionless stale resolve (wrapper tag 39). `dry` runs every guard and the
 *                                 simulation and logs "would resolve", sending nothing. IRREVERSIBLE when on: read v22/lifecycle-resolve.ts first.
 *   KEEPER_V22_STALE_RESOLVE_MIN_OBS_MS   continuous healthy observation AND source-unavailable time required before a resolve (default 1800000 = 30 min)
 *   KEEPER_V22_STALE_RESOLVE_MASS_THRESHOLD  more matured markets than this at once = outage-shaped: resolve none, alert (default 3)
 *   KEEPER_V22_STALE_RESOLVE_MAX_PER_CYCLE   resolves per tick (default 1)
 *   KEEPER_V22_STALE_RESOLVE_UNREGISTERED_ALLOW  comma-separated market addresses: ONLY these unregistered markets whose oracle authority is
 *                                 this keeper may be resolved (default none = they are HELD with an alert: register them or decide)
 *   KEEPER_V22_STALE_RESOLVE_GROUP_LOSS_PCT  correlation hold: when at least this percent (default 100; the group needs >= 2 pushable markets) of the
 *                                 pushable markets sharing one DEX type lack a usable source at once, resolves of that group are held
 *   KEEPER_V22_STALE_RESOLVE_SOURCE_LOSS_MAX / _PCT  global source-health hold: more than MAX (default 3), or more than PCT percent (default 50,
 *                                 and at least 2) of the markets the keeper can push lack a usable source price at once = a price-reader
 *                                 regression, not dead markets: resolve no pushable market, alert
 *   KEEPER_V22_STALE_RESOLVE_RETRY_MS        wait after an attempt that did not resolve before the next one on that market (default 600000)
 *   KEEPER_V22_LIFECYCLE_MAX_GAP_MS          a gap between two observations longer than this breaks "continuous" (default 120000)
 *   KEEPER_V22_NEVER_CONNECTED_GRACE_SLOTS   price age before a market with no push path is called NEVER-CONNECTED (default 1500, about 10 min)
 *   KEEPER_V22_DEAD_INTEREST_DAYS            quiet days (OI = 0 and no trade-fee accrual observed) before DEAD-INTEREST (default 14)
 *   KEEPER_V22_LIFECYCLE_DISCOVERY_MS        gPA (keys only) for wrapper markets that have no registry row (default 600000; 0 = off)
 *   KEEPER_V22_LIFECYCLE_STATE_FILE          absolute path: persists the DEAD-INTEREST quiet clock across restarts (default none = in memory only)
 *   KEEPER_V22_WARN_BAND_FEES     "on" | "off" (DEFAULT): in the DEAD-PRICE warn band force tags 78 and 87+stake 12 every spacing, before maturity refuses them
 *   KEEPER_V22_WARN_BAND_FEE_SPACING_MS      minimum ms between forced crank rounds of one market (default 60000)
 *   KEEPER_V22_WARN_BAND_FEE_MAX_PER_TICK    most markets forced per tick (default 4)
 *
 * `SETTLE_PAIRING` and the lone LP crank: see settle-pairing.ts. With pairing on and the sweep on, the lone crank
 * is suppressed on v2.2 markets whatever VAULT_LP_LONE_CRANK says.
 *
 * PARSING IS STRICT: an unrecognised value is a startup error (V22FlagError), never a silent default. Booleans accept
 * on/1/true/yes and off/0/false/no; empty means unset. SCOPE: KEEPER_V22 and VAULT_LP_LONE_CRANK are always validated;
 * every other KEEPER_V22_* variable is validated (and read) only when KEEPER_V22 is on, so a flags-off keeper cannot be
 * stopped at boot by a stray value (audit the live env before deploy: README).
 */

export type PairingMode = "off" | "prefer" | "strict";

export type StaleResolveMode = "off" | "dry" | "on";

/** The market-lifecycle layer (classifier, permissionless stale resolve, warn-band fee forcing). See the header. */
export interface LifecycleConfig {
  classify: boolean;
  staleResolve: StaleResolveMode;
  minObservationMs: number;
  massThreshold: number;
  maxResolvesPerCycle: number;
  unregisteredAllow: string[];
  sourceLossMax: number;
  sourceLossPct: number;
  groupLossPct: number;
  resolveRetryMs: number;
  maxGapMs: number;
  neverConnectedGraceSlots: number;
  deadInterestDays: number;
  discoveryMs: number;
  stateFile: string | null;
  warnBandFees: boolean;
  warnBandFeeSpacingMs: number;
  warnBandFeeMaxPerTick: number;
}

export const LIFECYCLE_DEFAULTS: LifecycleConfig = {
  classify: true,
  staleResolve: "off",
  minObservationMs: 1_800_000,
  massThreshold: 3,
  maxResolvesPerCycle: 1,
  unregisteredAllow: [],
  sourceLossMax: 3,
  sourceLossPct: 50,
  groupLossPct: 100,
  resolveRetryMs: 600_000,
  maxGapMs: 120_000,
  neverConnectedGraceSlots: 1_500,
  deadInterestDays: 14,
  discoveryMs: 600_000,
  stateFile: null,
  warnBandFees: false,
  warnBandFeeSpacingMs: 60_000,
  warnBandFeeMaxPerTick: 4,
};

export interface V22Flags {
  enabled: boolean;
  dryRun: boolean;
  tickMs: number;
  feeCrankBond: boolean;
  sweep: boolean;
  /** F1: liquidation cranks in the sweep tx (needs the sweep). */
  liquidate: boolean;
  liquidatePadBps: number;
  liquidateMaxPerTx: number;
  /** bigtest F2: the bound vault LP rides on the flagged accounts' refresh + liquidation cranks (needs the wrapper feature). */
  liquidateMatchVaultLp: boolean;
  /**
   * J12 (KEEPER_V22_LP_TAIL_ALL, default OFF): with liquidateMatchVaultLp, the bound vault LP rides on EVERY counterparty
   * crank (observing first crank, refreshes, counterparty accrue, merged round, probes, backoff accrue) and one matched
   * liquidation's CU is reserved per tx. Off = the pre-J12 round tx, byte for byte (round-2 finding 5).
   */
  lpTailAll: boolean;
  pairing: PairingMode;
  holdingRent: boolean;
  rentCadenceSlots: number;
  dustSweep: boolean;
  adlWindDown: boolean;
  /** Recovery-asset exits (tags 64 / 130 / 5 / 45, v22/recovery-exit.ts). DEFAULT OFF like every other v2.2 sender. */
  recoveryExit: boolean;
  g9: boolean;
  g9DryRun: boolean;
  g9AllowAnyOracleMode: boolean;
  g9DrawCapAtoms: bigint;
  stakeSync: boolean;
  stakeSyncIntervalMs: number;
  /** Stake tag 33 CommitDeployTarget after the tag-32 timelock (default OFF). */
  stakeCommitTarget: boolean;
  earnExit: boolean;
  loneLpCrank: boolean;
  mainnetBuild: boolean;
  /** Longest the keeper leaves the vault LP unsettled while the market is otherwise healthy before a forced paired round (ms). */
  lpMaxUnsettledMs: number;
  /** Market lifecycle: classifier, permissionless stale resolve (default OFF), warn-band fee forcing (default OFF). */
  lifecycle: LifecycleConfig;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Thrown at startup for a v2.2 variable with an unrecognised value (a typo must never silently pick a default). */
export class V22FlagError extends Error {
  constructor(key: string, value: string, expected: string) {
    super(`${key}="${value}" is not recognised (expected ${expected}). Refusing to start: a v2.2 flag is never silently defaulted.`);
    this.name = "V22FlagError";
  }
}

const TRUE_WORDS = ["on", "1", "true", "yes"];
export const FALSE_WORDS: readonly string[] = ["off", "0", "false", "no"];

/** unset / empty -> `def`; on/1/true/yes -> true; off/0/false/no -> false; anything else THROWS. */
export function parseFlag(env: Env, key: string, def: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return def;
  const v = raw.trim().toLowerCase();
  if (TRUE_WORDS.includes(v)) return true;
  if (FALSE_WORDS.includes(v)) return false;
  throw new V22FlagError(key, raw, "on/1/true/yes or off/0/false/no");
}

function posInt(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) throw new V22FlagError(key, raw, "a positive integer");
  return n;
}

/** unset / empty -> `def`; otherwise an integer >= 0 (0 is meaningful: "off"), else THROWS. */
function nonNegInt(env: Env, key: string, def: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0) throw new V22FlagError(key, raw, "a non-negative integer");
  return n;
}

function staleResolveMode(env: Env): StaleResolveMode {
  const raw = env.KEEPER_V22_STALE_RESOLVE;
  if (raw === undefined || raw.trim() === "") return "off";
  const v = raw.trim().toLowerCase();
  if (v === "off" || v === "dry" || v === "on") return v;
  // "1" / "true" are deliberately NOT accepted: an irreversible action is armed by the word "on" only.
  throw new V22FlagError("KEEPER_V22_STALE_RESOLVE", raw, "off | dry | on");
}

function addressList(env: Env, key: string): string[] {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const a = part.trim();
    if (a === "") continue;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) throw new V22FlagError(key, raw, "comma-separated base58 addresses");
    if (!out.includes(a)) out.push(a);
  }
  return out;
}

function lifecycleFromEnv(env: Env): LifecycleConfig {
  const stateRaw = env.KEEPER_V22_LIFECYCLE_STATE_FILE?.trim();
  if (stateRaw && !stateRaw.startsWith("/")) throw new V22FlagError("KEEPER_V22_LIFECYCLE_STATE_FILE", stateRaw, "an absolute path");
  return {
    classify: parseFlag(env, "KEEPER_V22_LIFECYCLE", true),
    staleResolve: staleResolveMode(env),
    minObservationMs: posInt(env, "KEEPER_V22_STALE_RESOLVE_MIN_OBS_MS", LIFECYCLE_DEFAULTS.minObservationMs),
    massThreshold: posInt(env, "KEEPER_V22_STALE_RESOLVE_MASS_THRESHOLD", LIFECYCLE_DEFAULTS.massThreshold),
    maxResolvesPerCycle: posInt(env, "KEEPER_V22_STALE_RESOLVE_MAX_PER_CYCLE", LIFECYCLE_DEFAULTS.maxResolvesPerCycle),
    unregisteredAllow: addressList(env, "KEEPER_V22_STALE_RESOLVE_UNREGISTERED_ALLOW"),
    sourceLossMax: posInt(env, "KEEPER_V22_STALE_RESOLVE_SOURCE_LOSS_MAX", LIFECYCLE_DEFAULTS.sourceLossMax),
    groupLossPct: (() => {
      const v = posInt(env, "KEEPER_V22_STALE_RESOLVE_GROUP_LOSS_PCT", LIFECYCLE_DEFAULTS.groupLossPct);
      if (v > 100) throw new V22FlagError("KEEPER_V22_STALE_RESOLVE_GROUP_LOSS_PCT", String(v), "1..100");
      return v;
    })(),
    sourceLossPct: (() => {
      const v = posInt(env, "KEEPER_V22_STALE_RESOLVE_SOURCE_LOSS_PCT", LIFECYCLE_DEFAULTS.sourceLossPct);
      if (v > 100) throw new V22FlagError("KEEPER_V22_STALE_RESOLVE_SOURCE_LOSS_PCT", String(v), "1..100");
      return v;
    })(),
    resolveRetryMs: posInt(env, "KEEPER_V22_STALE_RESOLVE_RETRY_MS", LIFECYCLE_DEFAULTS.resolveRetryMs),
    maxGapMs: posInt(env, "KEEPER_V22_LIFECYCLE_MAX_GAP_MS", LIFECYCLE_DEFAULTS.maxGapMs),
    neverConnectedGraceSlots: posInt(env, "KEEPER_V22_NEVER_CONNECTED_GRACE_SLOTS", LIFECYCLE_DEFAULTS.neverConnectedGraceSlots),
    deadInterestDays: posInt(env, "KEEPER_V22_DEAD_INTEREST_DAYS", LIFECYCLE_DEFAULTS.deadInterestDays),
    discoveryMs: nonNegInt(env, "KEEPER_V22_LIFECYCLE_DISCOVERY_MS", LIFECYCLE_DEFAULTS.discoveryMs),
    stateFile: stateRaw ? stateRaw : null,
    warnBandFees: parseFlag(env, "KEEPER_V22_WARN_BAND_FEES", false),
    warnBandFeeSpacingMs: posInt(env, "KEEPER_V22_WARN_BAND_FEE_SPACING_MS", LIFECYCLE_DEFAULTS.warnBandFeeSpacingMs),
    warnBandFeeMaxPerTick: posInt(env, "KEEPER_V22_WARN_BAND_FEE_MAX_PER_TICK", LIFECYCLE_DEFAULTS.warnBandFeeMaxPerTick),
  };
}

const U64_MAX = (1n << 64n) - 1n;

/** Every v2.2 flag at its default (OFF; G9 dry-run ON; the lone LP crank ON = today). */
export const V22_FLAG_DEFAULTS: V22Flags = {
  enabled: false, dryRun: false, tickMs: 20_000, feeCrankBond: false, sweep: false, liquidate: false, liquidatePadBps: 500, liquidateMaxPerTx: 4, liquidateMatchVaultLp: false, lpTailAll: false, pairing: "prefer", holdingRent: false,
  rentCadenceSlots: 9_000, dustSweep: false, adlWindDown: false, recoveryExit: false, g9: false, g9DryRun: true, g9AllowAnyOracleMode: false, g9DrawCapAtoms: U64_MAX,
  stakeSync: false, stakeSyncIntervalMs: 60_000, stakeCommitTarget: false, earnExit: false, loneLpCrank: true, mainnetBuild: false, lpMaxUnsettledMs: 300_000, lifecycle: LIFECYCLE_DEFAULTS,
};

export function v22FlagsFromEnv(env: Env = process.env): V22Flags {
  // ALWAYS validated: the master switch and the one flag that is meaningful without it. With KEEPER_V22 off every other
  // KEEPER_V22_* variable is NOT read, so a stray value in a flags-off live environment cannot stop the keeper at boot
  // (security re-review N-6). With KEEPER_V22=on every variable is validated strictly.
  const enabled = parseFlag(env, "KEEPER_V22", false);
  const loneLpCrank = parseFlag(env, "VAULT_LP_LONE_CRANK", true);
  if (!enabled) return { ...V22_FLAG_DEFAULTS, loneLpCrank };
  const pairingRaw = env.KEEPER_V22_SETTLE_PAIRING;
  let pairing: PairingMode = "prefer";
  if (pairingRaw !== undefined && pairingRaw.trim() !== "") {
    const v = pairingRaw.trim().toLowerCase();
    if (v !== "off" && v !== "prefer" && v !== "strict") throw new V22FlagError("KEEPER_V22_SETTLE_PAIRING", pairingRaw, "off | prefer | strict");
    pairing = v;
  }
  let cap = U64_MAX;
  const capRaw = env.KEEPER_V22_G9_DRAW_CAP_ATOMS;
  if (capRaw !== undefined && capRaw.trim() !== "") {
    if (!/^\d+$/.test(capRaw.trim())) throw new V22FlagError("KEEPER_V22_G9_DRAW_CAP_ATOMS", capRaw, "a positive integer of atoms");
    const c = BigInt(capRaw.trim());
    if (c <= 0n || c > U64_MAX) throw new V22FlagError("KEEPER_V22_G9_DRAW_CAP_ATOMS", capRaw, "1..=18446744073709551615");
    cap = c;
  }
  return {
    enabled,
    dryRun: parseFlag(env, "KEEPER_V22_DRY_RUN", false),
    tickMs: posInt(env, "KEEPER_V22_TICK_MS", 20_000),
    feeCrankBond: parseFlag(env, "KEEPER_V22_FEE_CRANK_BOND", false),
    sweep: parseFlag(env, "KEEPER_V22_SWEEP", false),
    liquidate: parseFlag(env, "KEEPER_V22_LIQUIDATE", false),
    liquidatePadBps: posInt(env, "KEEPER_V22_LIQUIDATE_PAD_BPS", 500),
    liquidateMaxPerTx: posInt(env, "KEEPER_V22_LIQUIDATE_MAX_PER_TX", 4),
    liquidateMatchVaultLp: parseFlag(env, "KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP", false),
    lpTailAll: parseFlag(env, "KEEPER_V22_LP_TAIL_ALL", false),
    pairing,
    holdingRent: parseFlag(env, "KEEPER_V22_HOLDING_RENT", false),
    rentCadenceSlots: posInt(env, "KEEPER_V22_RENT_CADENCE_SLOTS", 9_000),
    dustSweep: parseFlag(env, "KEEPER_V22_DUST_SWEEP", false),
    adlWindDown: parseFlag(env, "KEEPER_V22_ADL_WIND_DOWN", false),
    recoveryExit: parseFlag(env, "KEEPER_V22_RECOVERY_EXIT", false),
    g9: parseFlag(env, "KEEPER_V22_G9", false),
    // default ON: only an explicit off arms real G9 sends
    g9DryRun: parseFlag(env, "KEEPER_V22_G9_DRY_RUN", true),
    g9AllowAnyOracleMode: parseFlag(env, "KEEPER_V22_G9_ALLOW_ANY_ORACLE_MODE", false),
    g9DrawCapAtoms: cap,
    stakeSync: parseFlag(env, "KEEPER_V22_STAKE_SYNC", false),
    stakeSyncIntervalMs: posInt(env, "KEEPER_V22_STAKE_SYNC_INTERVAL_MS", 60_000),
    stakeCommitTarget: parseFlag(env, "KEEPER_V22_STAKE_COMMIT_TARGET", false),
    earnExit: parseFlag(env, "KEEPER_V22_EARN_EXIT", false),
    // today's behaviour unless explicitly turned off
    loneLpCrank,
    mainnetBuild: parseFlag(env, "KEEPER_V22_MAINNET_BUILD", false),
    lpMaxUnsettledMs: posInt(env, "KEEPER_V22_LP_MAX_UNSETTLED_MS", 300_000),
    lifecycle: lifecycleFromEnv(env),
  };
}

/** Every flag with its resolved value, for the startup banner and /health. */
export function describeV22Flags(f: V22Flags): Record<string, string | number | boolean> {
  return {
    enabled: f.enabled,
    dryRun: f.dryRun,
    feeCrankBond: f.feeCrankBond,
    sweep: f.sweep,
    liquidate: f.liquidate,
    liquidatePadBps: f.liquidatePadBps,
    liquidateMaxPerTx: f.liquidateMaxPerTx,
    liquidateMatchVaultLp: f.liquidateMatchVaultLp,
    lpTailAll: f.lpTailAll,
    settlePairing: f.pairing,
    holdingRent: f.holdingRent,
    rentCadenceSlots: f.rentCadenceSlots,
    dustSweep: f.dustSweep,
    adlWindDown: f.adlWindDown,
    recoveryExit: f.recoveryExit,
    g9: f.g9,
    g9DryRun: f.g9DryRun,
    stakeSync: f.stakeSync,
    stakeCommitTarget: f.stakeCommitTarget,
    earnExit: f.earnExit,
    loneLpCrank: f.loneLpCrank,
    lpMaxUnsettledMs: f.lpMaxUnsettledMs,
    lifecycle: f.lifecycle.classify,
    staleResolve: f.lifecycle.staleResolve,
    warnBandFees: f.lifecycle.warnBandFees,
  };
}

/** True when the pairing policy is acting: it is part of the sweep, so the sweep flag gates it. */
export function pairingActive(f: Pick<V22Flags, "enabled" | "sweep" | "pairing">): boolean {
  return f.enabled && f.sweep && f.pairing !== "off";
}

/**
 * RC14 2 (engine percolator#431 + wrapper percolator-prog#837, A1-04 / percolator-lean 74d0e1b S1(a); council
 * rc-port74d-r3 note 2). Every v2.2 market runs the S1(a) engine: a solvent liquidation at unit A is admitted ONLY as
 * the matched close against the market's bound vault LP, which the wrapper uses only when the keeper appends that LP
 * (KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP). Without it every such liquidation is refused and a below-maintenance account
 * waits until it is bankrupt (engine spec.md 11.2 S1a-4). So a SENDING v2.2 keeper refuses to start without the flag.
 * A dry run sends nothing and is exempt. Called once at boot (cross-cluster.ts), after the flags parse.
 */
export class V22StartupGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "V22StartupGateError";
  }
}

export function assertV22StartupGates(f: V22Flags, processDryRun: boolean): void {
  if (!f.enabled || f.dryRun || processDryRun) return;
  if (!f.liquidateMatchVaultLp) {
    throw new V22StartupGateError(
      "KEEPER_V22=on requires KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP=on: v2.2 markets run the S1(a) engine (percolator#431), " +
        "where a solvent liquidation at unit A is only the matched close against the bound vault LP. Refusing to start " +
        "(set the flag, or run with KEEPER_V22_DRY_RUN=on).",
    );
  }
}
