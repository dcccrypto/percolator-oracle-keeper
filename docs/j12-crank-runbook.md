# Crank / commit runbook (J12, devnet keeper `com.percolator.oracle-keeper-v22fresh1106`)

## What runs
- **Commit on push** (`KEEPER_COMMIT_ON_PUSH=on`): a push that changes a market's committed mark goes in its OWN tx, `[ComputeBudget, PushAuthMark, PermissionlessCrank on the market's keeper-owned flat anchor]` (`KEEPER_V22_ACCRUE_ANCHORS`). The mark is committed in the push's own slot. A push of the mark the engine already holds (chain read, or our own push of it still in flight, < 4 s) carries no crank and batches with the other crank-less pushes exactly as before J12.
- **One target change per market per slot.** The engine refuses a second K/F move at the same `slot_last` (`kernel_mark_kf_stale_cohorts`, engine v16.rs:1293; upstream has the same rule) with Custom(14). The keeper's preflight runs on the RPC's `confirmed` bank, which can be the slot where that market's previous commit landed. So a crank refused in preflight is re-simulated once on a LATER bank (`minContextSlot` = refused slot + 1, `processed`, up to 3 × 400 ms) and sent with its crank if clean (`commit.sameSlotRetryOk`). Only if that is refused too does the push go without the crank: the market's commit cools down 15 s (doubling per repeat to 300 s, reset by a clean commit) and the clock keeper is woken 800 ms later to commit it.
- **A failing crank costs only its own market's push.** A commit crank that lands and reverts (`[push] LANDED COMMIT-CRANK REVERT`) reverts that one tx; it is counted (`commit.landedReverts`, Custom 22 = `commit.landedNonProgress`, benign) and cools that market's commit down. It is never a push quarantine strike.
- **Clock keeper** (`KEEPER_CLOCK_KEEPER=on`, every 2 s): one `getMultipleAccounts` over the anchored markets. Up to 29 catch-up cranks in one tx for a market whose engine clock trails by more than 60 slots or whose mark is uncommitted. Raises the lag alerts; on a committed-price move it triggers the v2.2 liquidation watch. A tick that runs over 10 s is abandoned as failed; failing ticks back off 2 s .. 60 s (401/429 included).
- **Crank loop** (`CRANK_ENABLED=true`, every 30 s): the v2.2 paired round on markets with a vault LP. LP discovery on LP-less markets backs off 20 s × 2^misses (10 min cap).
- **Vault-LP tail** (`KEEPER_V22_LP_TAIL_ALL=on`, needs `KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP=on`): the bound vault LP rides on every counterparty crank of a round (observing crank, refreshes, counterparty accrue, merged round, probes, backoff accrue), so the wrapper's F1 follow-on liquidates matched, never ADL; 400k CU (one full matched liquidation) reserved per round tx. Appended only when the vault_lp_state LP equals the LP the wrapper reads as bound (AssetVaultLpV18 record); otherwise a one-time `[v22][WARN] ... is not the wrapper's bound LP` and no tail. Off = the pre-J12 round tx.
- **Liquidation watch**: on a committed-price move, a market's round runs now if a counterparty is inside the liquidation pad or the price moved at least pad/2 since the last round. Positioned-set reads (getProgramAccounts) from the watch: at most one per 5 s per market; a candidate-only round on unchanged margins is not repeated within 10 s; a liquidatable account or a price move always runs.
- **Supervision**: launchd `KeepAlive` plus the watchdog (HTTP). A clock-keeper loop that has not started a tick for 15 s raises `clock-keeper-stalled`; a whole-process hang stops /health answering, which the watchdog restarts.

## /health (`curl -s 127.0.0.1:18799/health`)
- `commitCrank.status`: `ok` | `commit-lagging` | `catching-up` | `degraded` (last tick failed) | `stalled` (no tick started for max(10 s, 5 ticks)) | `starting`.
- `commitCrank.markets[m]`: `clockLagSlots`, `pendingCommitSlots` (age of an uncommitted push; 0 when committed == pushed), `committedVsPushedBps`, `lastCatchup`.
- `commitCrank.commit`: `appended`, `refused`, `sameSlotRetried` / `sameSlotRetryOk`, `inFlightSameMark`, `landedReverts`, `landedNonProgress`, `nonProgress`, `cooldowns`.
- `v22.liquidationWatch`: `rounds`, `byCandidate` / `byMove`, `positionedReads` (EVERY positioned read of the v2.2 loop), `watchReads`, `candidateRepeatsSkipped`, `targets.open`, `targets.oldestAgeMs`.

## Alerts
Ops channel only by default: `[ALERT]` lines in `~/wt-fresh-1105/logs/keeper-v22fresh1106.err.log` and /health. The four J12 kinds are NOT sent to a configured webhook / Telegram unless `KEEPER_J12_ALERTS_EXTERNAL=on` (`off`, `0`, `false`, empty = not sent). Liquidation-target ages are checked every clock-keeper tick (2 s): the alert fires at about 31-33 s.
| alert | threshold | meaning | do |
|---|---|---|---|
| `commit-lag` (warn) | pushed mark uncommitted > 25 slots (~6 s) | commit-on-push is not landing for that market and the clock keeper has not caught it | check `commit.cooldowns`, `[commit-crank]` / `[clock-keeper]` lines; verify the anchor exists and is flat (step 2) |
| `engine-clock-lag` (critical) | engine clock > 150 slots behind | nothing is cranking the market (fires once briefly after every keeper restart, while the 2 s catch-up runs) | if it persists: `commitCrank.status` / `lastError`, `rpcFailover`; restart (step 1) |
| `liquidation-target-stale` (critical) | a liquidatable account not liquidated for > 30 s | under strict S1a-4 it walks to bankruptcy and insurance pays | `v22.liquidationWatch.targets.open[].last`; check the LP is bound and rounds run (`[v22][sweep]`); a refused program code: escalate |
| `clock-keeper-stalled` (critical) | no clock-keeper tick started for 15 s | commits fall back to the 30 s loop | restart (step 1) |

Why 25 slots: with commit on push the lag is 0; the fallback (clock keeper woken 800 ms after the push) commits within ~4 slots. 25 slots never fires on a healthy keeper and catches a broken commit path within one 10 s heartbeat. 150 slots is #831's open bound and far below the app ticket's catching-up line (3,520 slots).

## Recovery
1. Restart: `launchctl kickstart -k gui/$(id -u)/com.percolator.oracle-keeper-v22fresh1106`. The clock keeper catches up on its own.
2. Anchor missing / not flat: `KEEPER_V22_CREATE_ANCHOR=on KEEPER_V22_CREATE_ANCHOR_DRY_RUN=off DEVNET_RPC_URL=... KEEPER_KEYPAIR_PATH=... node --import tsx/esm src/v22-create-anchor.ts <market>` (10,607 B, 0.0276 devnet SOL rent, owner = keeper), add `market:anchor` to `KEEPER_V22_ACCRUE_ANCHORS` in `run-v22fresh1106.sh`, restart.
3. New market in the registry: create its anchor (step 2). Without one the market is pushed but committed only by the 30 s crank loop, and only if it has a vault LP.
4. Turn J12 off, keep the code: in `run-v22fresh1106.sh` set `KEEPER_COMMIT_ON_PUSH=off KEEPER_CLOCK_KEEPER=off KEEPER_V22_LP_TAIL_ALL=off KEEPER_V22_POSITIONED_FRESH_READ=off` and remove the `KEEPER_V22_ACCRUE_ANCHORS` line (the v2.2 round reads it: with it set, the accrue uses the flat anchor), restart. Push and round txs are then the pre-J12 bytes (tests `push-commit-crank.test.ts` "flag off", `lp-tail-flag-r3.test.ts`). With `KEEPER_V22_POSITIONED_FRESH_READ=off` the positioned set is classified on the getProgramAccounts bytes again (no getMultipleAccounts re-read; test `positioned-fresh-r3.test.ts` "=off"). What still differs from base: LP discovery backs off on LP-less markets (no tx change), and `CRANK_ENABLED=true`. Do NOT set `CRANK_ENABLED=false`: that is the 8-9 Dec outage state (nothing commits, the clock drifts).
5. Remove J12 entirely (devnet keeper worktree `~/wt-fresh-1105/keeper`, whose non-J12 source equals base `d0d691c6`): `git -C ~/jobs-1209/wt-j12-keeper archive d0d691c6 src | tar -x -C ~/wt-fresh-1105/keeper` restores every base source file, then remove the J12-only files (`git -C ~/jobs-1209/wt-j12-keeper diff --name-only --diff-filter=A d0d691c6 <head> -- src`), keep the run script with step 4's flags off and `CRANK_ENABLED=true`, restart. Same caveat as step 4 for `CRANK_ENABLED`.
6. Measure commit lag from chain truth (every landed push, exact slots): `node --import tsx/esm scripts/j12/commit-lag-chain.ts <registry> <startISO> <endISO> out.jsonl` then `python3 -I scripts/j12/chain-summary.py out.jsonl`. Clock lag and committed-vs-pushed bps: `scripts/j12/commit-lag-probe.ts <registry> out.jsonl <secs> 1000` then `python3 -I scripts/j12/lag-summary.py out.jsonl`.

## Measured on devnet
Numbers, build tags and raw files: `~/jobs-1209/job12-REPORT.md` (section "Round 3"). This runbook does not repeat them, so it cannot go stale against the build.

## J1 held-mark withhold: what the keeper rollout turns on (keeper#545)

- `KEEPER_HELD_MARK_WITHHOLD` defaults on (`held-mark-guard.ts` 174-177). Deploying a keeper with #545 starts the D6 withhold at once: holds and frozen sources are not re-pushed, a new clamp edge is pushed once. No wrapper change is needed for this part.
- `KEEPER_V22_PUSH_HELD_FLAG` stays off until the wrapper carries prog#838. Order: wrapper with #838 -> /health `pushHeldFlag.probe` = `supported` -> set the flag on and restart. Devnet is on 4e849bcf (no #838) as of 11 Dec.
- Roll back the withhold: `KEEPER_HELD_MARK_WITHHOLD=off` and restart (read at boot).
- Roll back the HELD flag: set `KEEPER_V22_PUSH_HELD_FLAG=off` and restart (read at boot). Pushes go back to the 35 B unheld form; the withhold is unchanged. The flag has no effect (no HELD sent, no probe, no held-flag alert, no `pushHeldFlag` in /health) while `KEEPER_HELD_MARK_WITHHOLD=off`; boot logs a warning.
- Stale-resolve urgency (the only thing that forces an unheld push) is evaluated per asset: asset 0 from the cfg window or its own profile `last_good_oracle_slot`; every other asset from its own profile only (only asset 0 writes the cfg clock). An aged deadline cache (> 30 s) keeps its last stale-urgent answer until refreshed.

| Alert kind | Severity | Meaning | Action |
|---|---|---|---|
| `held-flag-unsupported` (subject `push`, from a landed or preflight refusal) | critical | The wrapper refused a HELD (36 B) push on the listed markets; those pushes went out unheld. | Deploy the prog#838 D8 wrapper, or roll back with `KEEPER_V22_PUSH_HELD_FLAG=off` and restart. |
| `held-flag-unsupported` (subject `*`, `probe refused`) | critical | The boot / 10 min simulation saw the wrapper refuse HELD while the unheld twin passed. Alert only; HELD is still tried. | Same as above. |
| `held-flag-unsupported` (subject `*`, severity warn, "no definitive answer") | warn | The probe was unknown (RPC errors, no live AUTH_MARK market) for 2 intervals. Alert only. | Check `/health` `pushHeldFlag.detail`; fix the RPC or the market; no push change needed. |
