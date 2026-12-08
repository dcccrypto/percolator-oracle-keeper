#!/usr/bin/env tsx
/**
 * pre-resolve-drain.ts — run BEFORE any ResolveMarket (fee-flow audit F4).
 *
 *   npm run pre-resolve -- --market <slab> [--dry-run]
 *
 * Cranks the market's LP fee leg (tag 78) and staker fee leg (tag 87 ->
 * stake AccrueFees), re-reads the slab, and prints what is still owed.
 * Exit codes (Live market — before ResolveMarket):
 *   0  safe to resolve: no Live-only leg outstanding (protocol/creator
 *      warnings may still print — claim those before CloseSlab)
 *   2  NOT safe: a Live-only leg is still owed and would be lost at resolve,
 *      or a stake-bound insurance budget would be stranded (no stake tag 29)
 *   1  error (bad args, RPC failure, market account missing or unreadable layout — never treated as Live)
 *
 * On a market that is already Resolved (or a CloseSlab tombstone) it runs the
 * post-resolve wind-down instead (stake F-9): tag 29 with the insurance budget,
 * then tag 29 with amount 0 (book third-party tag-41 pushes, sweep a stray).
 * It also pays asset 0's creator pot to its recorded payee when the admin was burned after
 * recording one (prog #587, permissionless tag 90): CloseSlab refuses (71) until that is paid.
 *   0  wind-down complete (no stake-bound budget left unbooked, no payee pot left unpaid)
 *   2  budget still unbooked (cooldown, pre-F-9 stake, or a failure), or the payee pot is
 *      still unpaid inside its grace — rerun later. After the grace (prog #651, 7 days past
 *      resolution) an unpaid payee pot is reported as re-bookable by CloseSlab, not as a blocker.
 *
 * Env: DEVNET_RPC_URL (required), DEVNET_RPC_ORIGIN (optional Origin header),
 * KEEPER_KEYPAIR_PATH / KEEPER_KEYPAIR (any funded signer — both cranks are
 * permissionless), WRAPPER_PROGRAM_ID / STAKE_PROGRAM_ID (see program-ids.ts).
 */
import { failoverFromEnv, parseFallbackUrls } from "./rpc-failover.ts";
import { Connection, Keypair } from "@solana/web3.js";
import fs from "fs";
import { drainFeeLegsBeforeResolve, windDownAfterResolve } from "./cross-cluster/pre-resolve.ts";
import { payCreatorFeeToPayeeOnce, payeeGrace, payeeWindDownVerdict, readCreatorFeeState } from "./cross-cluster/creator-fee-payee.ts";
import { decodeTerminalState, terminalInsuranceConfigFromEnv } from "./cross-cluster/terminal-insurance.ts";
import { PublicKey } from "@solana/web3.js";
import { stakeFeeConfigFromEnv } from "./cross-cluster/stake-fee-pusher.ts";
import { describeProgramIds } from "./program-ids.ts";
import { devnetConnectionConfig } from "./rpc-headers.ts";
import { loadSecretKey } from "./env-utils.ts";
import { applyKeeperRpcEnv } from "./keeper-rpc-env.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v === undefined || v.startsWith("--") ? undefined : v; // a following flag is not a value
}

function loadKeypair(): Keypair {
  const p = process.env.KEEPER_KEYPAIR_PATH ?? `${process.env.HOME}/.config/solana/id.json`;
  return Keypair.fromSecretKey(loadSecretKey(process.env.KEEPER_KEYPAIR, p));
}

async function main(): Promise<number> {
  const market = arg("--market");
  const dryRun = process.argv.includes("--dry-run");
  applyKeeperRpcEnv(process.env); // keeper-only names win (keeper-rpc-env.ts); throws, names only, in strict mode
  const rpc = process.env.DEVNET_RPC_URL;
  if (!market || !rpc) {
    console.error("usage: DEVNET_RPC_URL=… npm run pre-resolve -- --market <slab> [--dry-run]");
    return 1;
  }
  const failover = failoverFromEnv("devnet", rpc, parseFallbackUrls(process.env.DEVNET_RPC_FALLBACK_URLS ?? process.env.RPC_FALLBACK_URLS), process.env, (i, init) => fetch(i, init));
  const conn = new Connection(rpc, { ...devnetConnectionConfig(process.env), ...(failover ? { fetch: failover.fetch } : {}) });
  const keeper = loadKeypair();
  console.log(`[pre-resolve] ${describeProgramIds().join("  ")}`);
  console.log(`[pre-resolve] market=${market} signer=${keeper.publicKey.toBase58()} mode=${dryRun ? "DRY-RUN" : "LIVE"}`);
  const tcfg = terminalInsuranceConfigFromEnv(process.env);
  const info = await conn.getAccountInfo(new PublicKey(market), "confirmed");
  const ts = info ? decodeTerminalState(new Uint8Array(info.data)) : null;
  if (!ts) {
    // Fail closed: a missing account or an undecodable layout is unknown, not Live.
    console.error(`[pre-resolve][fatal] market ${market} ${info ? "has an unreadable/unsupported layout" : "account not found"}; refusing to treat it as Live`);
    return 1;
  }
  if (ts.kind !== "live") {
    const w = await windDownAfterResolve(conn, keeper, market, dryRun, tcfg);
    console.log(`[wind-down] market is ${w.state}; stake-bound=${w.stakeBound} budget=${w.budget ?? "?"} tag29=${w.support ?? "n/a"}`);
    for (const s of w.steps) console.log(`[wind-down] tag 29(amount=${s.amount}): ${s.outcome} — ${s.detail}`);
    console.log(`[wind-down] outcome ${w.outcome}`);
    const payee = ts.kind === "resolved" ? await payCreatorFeeToPayeeOnce(conn, keeper, market, dryRun) : "skipped";
    // prog #651: after the payee grace a failing claim is reported as re-bookable (CloseSlab takes it), not "rerun for ever".
    const slot = typeof payee === "string" ? null : await conn.getSlot("confirmed").then((x) => BigInt(x), () => null);
    const fresh = typeof payee === "string" ? null : await conn.getAccountInfo(new PublicKey(market), "confirmed");
    const grace = fresh ? payeeGrace(new Uint8Array(fresh.data), slot) : null;
    const owed = fresh ? (readCreatorFeeState(new Uint8Array(fresh.data))?.owed ?? null) : null;
    const verdict = payeeWindDownVerdict(payee, grace, owed);
    console.log(`[wind-down] creator payee (tag 90): ${verdict.line}`);
    const complete = w.complete && verdict.ok;
    console.log(`[wind-down] ${complete ? "COMPLETE" : "NOT complete — rerun later"}`);
    return complete ? 0 : 2;
  }
  const r = await drainFeeLegsBeforeResolve(conn, keeper, market, dryRun, stakeFeeConfigFromEnv(process.env), undefined, undefined, tcfg);
  const fmt = (l: typeof r.before) =>
    `protocol=${l.protocolOwed} lp=${l.lpOwed} stake=${l.stakeOwed} creator=${l.creatorClaimable ?? "?"} (${l.creatorRoute ?? "?"})`;
  console.log(`[pre-resolve] before: ${fmt(r.before)}`);
  console.log(`[pre-resolve] tag 78: ${typeof r.lp === "string" ? r.lp : `error ${r.lp.error}`}`);
  console.log(`[pre-resolve] tag 87+12: ${JSON.stringify(r.stake)}`);
  console.log(`[pre-resolve] tag 90 (creator payee): ${typeof r.creator === "string" ? r.creator : `error ${r.creator.error}`}`);
  console.log(`[pre-resolve] after:  ${fmt(r.after)}`);
  for (const w of r.warnings) console.warn(`[pre-resolve][warn] ${w}`);
  for (const b of r.blockers) console.error(`[pre-resolve][BLOCKER] ${b}`);
  console.log(`[pre-resolve] ${r.safeToResolve ? "SAFE to resolve" : "NOT safe to resolve"}`);
  return r.safeToResolve ? 0 : 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`[pre-resolve][fatal] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
