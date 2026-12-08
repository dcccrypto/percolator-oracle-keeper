/**
 * cross-cluster/pre-resolve.ts
 *
 * Crank the LP (tag 78) and staker (tag 87 -> stake AccrueFees) fee legs of a
 * market BEFORE anyone sends ResolveMarket, and report what would be lost.
 *
 * Why (fee-flow audit 2026-09-29, F4): tags 78 and 87 are Live-only, so once a
 * market resolves those two legs can never be moved again, and CloseSlab then
 * SPL-burns every unbudgeted insurance atom — which is exactly the sum of the
 * outstanding protocol, creator, LP and staker legs (`handle_close_slab`
 * passes `additional_reserved = 0`). Protocol (84) and creator (90) CAN still
 * be claimed while Resolved, but only before CloseSlab.
 *
 * prog #587 (#644): when asset 0's `asset_admin` was burned AFTER recording a creator-fee payee
 * (tag 125), tag 90 is permissionless and pays only that payee. The drain pays it here
 * (`payCreator`, capped at what tag 90 can pay). CloseSlab refuses (71) while that pot is owed,
 * for the payee's grace; prog #651: 7 days (1,512,000 slots) after resolution CloseSlab re-books
 * an unpaid payee pot to the protocol leg instead (then tag 84 claims it).
 *
 * The keeper itself never sends ResolveMarket. This is the gate for whoever
 * does: `scripts/pre-resolve-drain.ts --market <slab>` runs it and exits
 * non-zero while any Live-only leg is still outstanding, so an operator
 * runbook (or the app's reclaim flow) can refuse to continue.
 */
import { PublicKey } from "@solana/web3.js";
import type { Connection, Keypair } from "@solana/web3.js";
import { readFeeLegs } from "./fee-legs.ts";
import type { FeeLegs } from "./fee-legs.ts";
import { crankLpFeesOnce } from "./lp-fee-cranker.ts";
import { pushStakeFeesOnce } from "./stake-fee-pusher.ts";
import type { StakeFeeConfig, StakeFeeConnection } from "./stake-fee-pusher.ts";
import type { FeeJobOutcome } from "./fee-jobs.ts";
import type { ConfirmOptions } from "./tx-confirm.ts";
import { inspectStakeBoundBudget, TerminalInsuranceState, windDownOnce } from "./terminal-insurance.ts";
import { payCreatorFeeToPayeeOnce } from "./creator-fee-payee.ts";
import type { PayeeClaimConnection, PayeeClaimOutcome } from "./creator-fee-payee.ts";
import type { TerminalConnection, TerminalInsuranceConfig, WindDownStep } from "./terminal-insurance.ts";

export interface PreResolveReport {
  market: string;
  before: FeeLegs;
  after: FeeLegs;
  lp: "cranked" | "no-fees" | "skipped" | "not-needed" | { error: string };
  stake: FeeJobOutcome | { kind: "not-needed" };
  /** prog #587: permissionless tag 90 to asset 0's recorded payee (only on the "Payee" route with a non-zero pot). */
  creator: PayeeClaimOutcome;
  /** Live-only legs still outstanding: lost for good at resolve. */
  blockers: string[];
  /** Claimable after resolve, but burned by CloseSlab if not claimed first. */
  warnings: string[];
  safeToResolve: boolean;
  /** Stake-bound insurance budget (F-9): what tag 29 must recover after resolve. */
  terminal?: { stakeBound: boolean; budget: bigint | null; support: string | null };
}

/** After resolve: the stake tag-29 wind-down result (F-9). */
export interface WindDownReport {
  market: string;
  state: string;
  stakeBound: boolean;
  budget: bigint | null;
  support: string | null;
  steps: WindDownStep[];
  outcome: string;
  /** True when no stake-bound budget remains unbooked. */
  complete: boolean;
}

export type PreResolveConnection = StakeFeeConnection & TerminalConnection & Pick<Connection, "getAccountInfo"> & Partial<PayeeClaimConnection>;

export interface PreResolveDeps {
  crankLp: typeof crankLpFeesOnce;
  pushStake: typeof pushStakeFeesOnce;
  inspectTerminal?: typeof inspectStakeBoundBudget;
  /** prog #587: pays asset 0's creator pot to its recorded payee. Omitted = never sent (the report says so). */
  payCreator?: typeof payCreatorFeeToPayeeOnce;
}

/** The drain's default senders (exported so a test pins that the payee payout is wired in by default). */
export const defaultDeps: PreResolveDeps = {
  crankLp: crankLpFeesOnce,
  pushStake: pushStakeFeesOnce,
  inspectTerminal: inspectStakeBoundBudget,
  payCreator: payCreatorFeeToPayeeOnce,
};

async function legsOf(conn: PreResolveConnection, market: PublicKey): Promise<FeeLegs> {
  const info = await conn.getAccountInfo(market, "confirmed");
  if (!info) throw new Error(`market ${market.toBase58()} not found`);
  return readFeeLegs(new Uint8Array(info.data));
}

/**
 * Drain what can be drained, then re-read and judge. `dryRun` simulates only
 * (both cranks build and simulate; nothing is sent).
 */
export async function drainFeeLegsBeforeResolve(
  conn: PreResolveConnection,
  keeper: Keypair,
  marketAddress: string,
  dryRun: boolean,
  stakeCfg: StakeFeeConfig,
  confirmOpts?: ConfirmOptions,
  deps: PreResolveDeps = defaultDeps,
  terminalCfg?: TerminalInsuranceConfig,
): Promise<PreResolveReport> {
  const market = new PublicKey(marketAddress);
  const before = await legsOf(conn, market);

  // Order: LP first, then stake. Both clamp to the same shared pool
  // (insurance − reserved − domain budgets); the order does not change what
  // either may take, it only makes the report read top to bottom.
  const lp = before.lpOwed > 0n
    ? await deps.crankLp(conn, keeper, marketAddress, dryRun, confirmOpts)
    : ("not-needed" as const);
  const stake = before.stakeOwed > 0n
    ? await deps.pushStake(conn, keeper, marketAddress, dryRun, { ...stakeCfg, confirm: confirmOpts ?? stakeCfg.confirm })
    : ({ kind: "not-needed" } as const);

  // prog #587: the payee pot. Permissionless; it blocks CloseSlab (71) until paid, so pay it now.
  const creator: PayeeClaimOutcome =
    before.creatorRoute === "Payee" && before.creatorClaimable !== null && before.creatorClaimable > 0n
      ? deps.payCreator
        ? await deps.payCreator(conn as PayeeClaimConnection, keeper, marketAddress, dryRun, confirmOpts)
        : { error: "no payee sender configured" }
      : "not-needed";

  const after = dryRun ? before : await legsOf(conn, market);

  const blockers: string[] = [];
  if (after.lpOwed > 0n) {
    const why = typeof lp === "string" ? lp : `error: ${lp.error}`;
    blockers.push(`LP leg ${after.lpOwed} atoms still owed (tag 78 ${why}); Live-only — lost at resolve`);
  }
  if (after.stakeOwed > 0n) {
    const why =
      stake.kind === "skipped" || stake.kind === "blocked" ? stake.reason
        : stake.kind === "failed" ? stake.error
          : stake.kind;
    blockers.push(`staker leg ${after.stakeOwed} atoms still owed (tag 87: ${why}); Live-only — lost at resolve`);
  }
  const warnings: string[] = [];
  if (after.protocolOwed > 0n) {
    warnings.push(`protocol leg ${after.protocolOwed} atoms: claim with tag 84 before CloseSlab (it is burned there)`);
  }
  if (after.creatorClaimable !== null && after.creatorClaimable > 0n) {
    if (after.creatorRoute === "Payee") {
      const why = typeof creator === "string" ? creator : `error: ${creator.error}`;
      warnings.push(
        `creator leg ${after.creatorClaimable} atoms is owed to the recorded payee (tag 90 payee route ${why}); anyone can send it. ` +
          `After resolution CloseSlab refuses (71) until it is paid, for up to 7 days; then CloseSlab re-books it to the protocol leg (prog #651) — rerun this before CloseSlab`,
      );
    } else if (after.creatorRoute === "Refused") {
      warnings.push(
        `creator leg ${after.creatorClaimable} atoms has no claimant (asset_admin burned, no payee recorded): CloseSlab re-books it ` +
          `to the protocol leg — claim that with tag 84 afterwards`,
      );
    } else {
      warnings.push(
        `creator leg ${after.creatorClaimable} atoms: the live asset_admin must claim it with tag 90 before CloseSlab (CloseSlab refuses 71 while it is owed)`,
      );
    }
  }
  if (after.creatorClaimable === null) {
    warnings.push("creator leg unreadable (unknown account VERSION) — check it by hand before CloseSlab");
  }
  // F-9: a stake-bound market's insurance budget can only leave through stake
  // tag 29 after resolve. Without tag 29 in the deployed stake, resolving
  // strands it (and CloseSlab then refuses with 21).
  let terminal: PreResolveReport["terminal"];
  if (terminalCfg && deps.inspectTerminal) {
    const t = await deps.inspectTerminal(conn, keeper, marketAddress, terminalCfg, new TerminalInsuranceState());
    terminal = { stakeBound: t.stakeBound, budget: t.budget, support: t.support };
    // Fail closed: if the view could not be read (RPC error swallowed by inspect, undecodable
    // layout) or a stake-bound market has no readable budget, the stranding check never ran.
    if (t.state === null || (t.stakeBound && t.budget === null)) {
      blockers.push(
        `insurance budget / stake-binding could not be read (${t.state === null ? "market terminal state unreadable" : "budget unknown"}): ` +
          "the F-9 stranding check did not run — fix the read and rerun before resolving",
      );
    }
    if (t.stakeBound && t.budget !== null && t.budget > 0n && t.state && t.state.kind !== "closed" && t.state.materializedPortfolios > 0n) {
      warnings.push(
        `stake-bound insurance budget ${t.budget} atoms: tag 29 can only recover it once ALL ${t.state.materializedPortfolios} materialized portfolio(s) are closed by their owners (wrapper tag 41 needs 0 after resolve; E2E B12) — get owners to close, or recover while Live (tag 23 → 24)`,
      );
    }
    if (t.stakeBound && t.budget !== null && t.budget > 0n) {
      if (t.support === "supported") {
        warnings.push(`stake-bound insurance budget ${t.budget} atoms: after resolve, run this again to wind down (stake tag 29 RecoverTerminalInsurance)`);
      } else {
        blockers.push(
          `stake-bound insurance budget ${t.budget} atoms would be STRANDED at resolve: the deployed stake program ` +
            `${t.support === "unsupported" ? "has no tag 29 (pre-F-9)" : "could not be probed for tag 29"} — recover it while Live (stake tag 23, then 24) or upgrade stake first`,
        );
      }
    }
  }
  return { market: marketAddress, before, after, lp, stake, creator, blockers, warnings, safeToResolve: blockers.length === 0, terminal };
}

/** Run the post-resolve stake tag-29 wind-down once (the CLI does this on a Resolved/Closed market). */
export async function windDownAfterResolve(
  conn: PreResolveConnection,
  keeper: Keypair,
  marketAddress: string,
  dryRun: boolean,
  cfg: TerminalInsuranceConfig,
  run: typeof windDownOnce = windDownOnce,
): Promise<WindDownReport> {
  const r = await run(conn, keeper, marketAddress, dryRun, cfg, new TerminalInsuranceState());
  const budgetLeft = r.stakeBound && r.budget !== null && r.budget > 0n && r.outcome.kind !== "done";
  // Unknown is not complete: unreadable state, or a stake-bound non-tombstone market with no readable budget.
  const unknown = r.state === null || (r.stakeBound && r.budget === null && r.state.kind !== "closed");
  return {
    market: marketAddress,
    state: r.state?.kind ?? "unknown",
    stakeBound: r.stakeBound,
    budget: r.budget,
    support: r.support,
    steps: r.steps,
    outcome: JSON.stringify(r.outcome),
    complete: !budgetLeft && !unknown && r.outcome.kind !== "failed",
  };
}
