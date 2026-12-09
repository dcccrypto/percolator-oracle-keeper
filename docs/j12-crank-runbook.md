# Crank / commit runbook (J12, devnet keeper `com.percolator.oracle-keeper-v22fresh1106`)

## What runs
- **Commit on push** (`KEEPER_COMMIT_ON_PUSH=on`): every PushAuthMark tx also carries one PermissionlessCrank on the market's keeper-owned flat anchor (`KEEPER_V22_ACCRUE_ANCHORS`). The pushed mark is committed in the same slot. If the program refuses the crank in preflight, the push goes without it and that market's commit is cooled down for 5 min (log `[commit-crank] ... refused`).
- **Clock keeper** (`KEEPER_CLOCK_KEEPER=on`, every 2 s): reads all anchored markets in one call. It sends up to 29 catch-up cranks in one tx to any market whose engine clock trails by more than 60 slots, or whose mark is uncommitted. It raises the lag alerts. On a committed-price move it triggers the v2.2 liquidation watch.
- **Crank loop** (`CRANK_ENABLED=true`, every 30 s): the v2.2 paired round on markets with a vault LP (refresh, Stage-B measure, liquidation matched against the vault LP). Markets without an LP back off LP discovery up to 10 min.
- **Supervision**: launchd `KeepAlive` plus the watchdog. Inside the process, the clock keeper and crank loop restart themselves. A failing tick backs off 2 s .. 60 s (rate-limit errors such as 401/429 included). Devnet RPC fails over Helius → public devnet → OnFinality.

## /health (`curl -s 127.0.0.1:18799/health`)
- `commitCrank.status`: `ok` | `commit-lagging` | `catching-up` | `degraded` (last tick failed) | `starting`.
- `commitCrank.markets[m]`: `clockLagSlots` (chain slot − engine `slot_last`), `pendingCommitSlots` (age of an uncommitted push, 0 when committed == pushed), `committedVsPushedBps`, `lastCatchup`.
- `commitCrank.commit`: `appended` (commit cranks sent with pushes), `refused`, `cooldowns`.
- `v22.liquidationWatch`: `rounds` triggered by price moves; `targets.open` (liquidatable accounts and their age), `targets.oldestAgeMs`.
- `crankStatus` per market (crank loop): non-null once the loop has cranked the market.

## Alerts (ops channel: `[ALERT]` lines in `~/wt-fresh-1105/logs/keeper-v22fresh1106.out.log` and /health; webhook/Telegram only if configured)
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
4. Rollback J12: `cp run-v22fresh1106.sh.bak-pre-j12-1209 run-v22fresh1106.sh`, `git apply -R ~/jobs-1209/j12/j12-src-858f582.patch`, restart. Or keep the code and set `KEEPER_COMMIT_ON_PUSH=off KEEPER_CLOCK_KEEPER=off`.
5. Measure: `node --import tsx/esm scripts/j12/commit-lag-probe.ts <registry> out.jsonl 1800 1000` then `python3 -I scripts/j12/lag-summary.py out.jsonl`.
