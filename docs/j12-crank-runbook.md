# Crank / commit runbook (J12, devnet keeper `com.percolator.oracle-keeper-v22fresh1106`)

## What runs
- **Commit on push** (`KEEPER_COMMIT_ON_PUSH=on`): every PushAuthMark tx also carries one PermissionlessCrank on the market's keeper-owned flat anchor (`KEEPER_V22_ACCRUE_ANCHORS`). The pushed mark is committed in the same slot. If the program refuses the crank in preflight, the push goes without it and that market's commit is cooled down for 5 min (log `[commit-crank] ... refused`).
- **Clock keeper** (`KEEPER_CLOCK_KEEPER=on`, every 2 s): reads all anchored markets in one call. It sends up to 29 catch-up cranks in one tx to any market whose engine clock trails by more than 60 slots, or whose mark is uncommitted. It raises the lag alerts. On a committed-price move it triggers the v2.2 liquidation watch.
- **Crank loop** (`CRANK_ENABLED=true`, every 30 s): the v2.2 paired round on markets with a vault LP (refresh, Stage-B measure, liquidation matched against the vault LP). Markets without an LP back off LP discovery up to 10 min.
- **Supervision**: launchd `KeepAlive` plus the watchdog. Inside the process, the clock keeper and crank loop restart themselves. A failing tick backs off 2 s .. 60 s (rate-limit errors such as 401/429 included). Devnet RPC fails over Helius → public devnet → OnFinality.

## /health (`curl -s 127.0.0.1:18799/health`)
- `commitCrank.status`: `ok` | `commit-lagging` | `catching-up` | `degraded` (last tick failed) | `stalled` (no tick started for max(10 s, 5 ticks): hung RPC / blocked loop) | `starting`.
- `commitCrank.markets[m]`: `clockLagSlots` (chain slot − engine `slot_last`), `pendingCommitSlots` (age of an uncommitted push, 0 when committed == pushed), `committedVsPushedBps`, `lastCatchup`.
- `commitCrank.commit`: `appended` (commit cranks sent with pushes), `refused`, `cooldowns`.
- `v22.liquidationWatch`: `rounds` triggered by price moves; `targets.open` (liquidatable accounts and their age), `targets.oldestAgeMs`.
- `crankStatus` per market (crank loop): non-null once the loop has cranked the market.

## Alerts
Ops channel only by default: `[ALERT]` lines in `~/wt-fresh-1105/logs/keeper-v22fresh1106.err.log` and /health. The three J12 kinds below are NOT sent to a configured webhook / Telegram unless `KEEPER_J12_ALERTS_EXTERNAL=on`. Liquidation-target ages are checked every clock-keeper tick (2 s), so the alert fires at about 31-33 s of age.
| alert | threshold | meaning | do |
|---|---|---|---|
| `commit-lag` (warn) | pushed mark uncommitted > 25 slots (~10 s, one push heartbeat) | commit-on-push is not landing for that market (cooldown, refused crank, anchor gone) and the clock keeper has not caught it | check `commit.cooldowns` and `[commit-crank]` / `[clock-keeper]` log lines; verify the anchor exists and is flat (see below) |
| `engine-clock-lag` (critical) | engine clock > 150 slots behind | nothing is cranking the market: trades refuse with 19/21, the app ticket shows "catching up" above `max_accrual_dt × 32` | check `commitCrank.status`/`lastError`; if `degraded`, RPC: check `rpcFailover`; restart the keeper (below) |
| `liquidation-target-stale` (critical) | a liquidatable account not liquidated for > 30 s | under strict S1a-4 it walks to bankruptcy and insurance pays | check `v22.liquidationWatch.targets.open[].last` (refused code / deferred); check the vault LP is bound and the round runs (`[v22][sweep]` lines); a refused code is a program-side stop — escalate |

Why 25 slots for commit lag: with commit-on-push the lag is 0; the clock-keeper fallback commits within a 2 s tick (≤ ~8 slots), so 25 slots (one 10 s push heartbeat) never fires on a healthy keeper and catches a broken commit path within one heartbeat. 150 slots matches the 150-slot open bound of prog #831 and is far below the ticket's catching-up threshold.

## Recovery
1. `launchctl kickstart -k gui/$(id -u)/com.percolator.oracle-keeper-v22fresh1106` (restarts the keeper; the clock keeper catches up on its own at ~3,200 slots per 110-slot market per tick).
2. An anchor is missing / not flat: create a new one (`KEEPER_V22_CREATE_ANCHOR=on KEEPER_V22_CREATE_ANCHOR_DRY_RUN=off DEVNET_RPC_URL=... KEEPER_KEYPAIR_PATH=... node --import tsx/esm src/v22-create-anchor.ts <market>`), put `market:anchor` in `KEEPER_V22_ACCRUE_ANCHORS` in `run-v22fresh1106.sh`, restart.
3. New market in the registry: create its anchor (step 2) — without it the market is pushed but only committed by the 30 s crank loop if it has an LP.
4. Rollback J12 (devnet keeper worktree `~/wt-fresh-1105/keeper`): `cp run-v22fresh1106.sh.bak-pre-j12-1209 run-v22fresh1106.sh`, then undo the source patches newest first from `~/jobs-1209/j12/`: `git apply -R j12-src-6811fec-8976e4e.patch`, `git apply -R j12-src-146fb00-6811fec.patch`, `git apply -R j12-src-858f582-146fb00.patch`, `git apply -R j12-src-858f582.patch`; then `launchctl kickstart -k gui/$(id -u)/com.percolator.oracle-keeper-v22fresh1106`. Or keep the code and set `KEEPER_COMMIT_ON_PUSH=off KEEPER_CLOCK_KEEPER=off CRANK_ENABLED=false` in the run script (flags off = the pre-J12 push and round transactions, byte for byte).
5. Measure: `node --import tsx/esm scripts/j12/commit-lag-probe.ts <registry> out.jsonl 1800 1000` then `python3 -I scripts/j12/lag-summary.py out.jsonl`.

## Measured on devnet (9 Dec 2026; raw data in ~/jobs-1209/j12/data, report ~/jobs-1209/job12-REPORT.md)
- Before (crank off): 0 commits; engine clock 55k (SOL) to 479k slots behind; committed price 95-550 bps off the pushed one.
- After (31 min, 6 markets, 1 s samples): commit lag per push p95 0 slots on all 6 (max 3); committed == pushed (0 bps) at p95 on all 6; engine clock lag p95 60-66 slots (max 78); alerts never fired.
- Liquidation, forced-underwater test accounts on 2 side markets, vault-LP match ON: see the report for the distribution (p50 10 slots, p95 16 slots pooled over the first 32 samples).
- App ticket: shows "catching up" only above max_accrual_dt x 32 = 3,520 slots on a 110-slot market (useEngineFreshness); lag stays under 80.
