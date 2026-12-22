# Lean keeper (`src/lean-keeper.ts`)

Keeper for Toly's **percolator-lean** Core + `oracle_adapter` (pinned deployed rev `d8dee78` / lean-svm `4adb202`; see
`~/orch-lab/kb/lean/README.md` UP-011). A separate process from the v2.2 `cross-cluster` keeper: it shares only the RPC
failover (`src/rpc-failover.ts`, keeper#548), the health-file writer and the alerting conventions.

## Why a keeper is mandatory

* A **bankrupt liquidation (mode 0) pays the liquidator 0**, so nobody has a profit motive to run it.
* A market whose oracle has not been cranked for `maxStaleness` slots (1..9000, about 1 h) can be wound down by anyone (Op 14).
  While it is stale, only mode-1 reduces work; opens, liquidations and hand-offs need a fresh oracle.
* A winner's `RefreshLeg` is paid from the market's realized pool (or fronted by insurance); losers must be refreshed while
  they can still pay.

## What runs

| loop | code | what it does |
|---|---|---|
| price, one per market | vendored `QuoteKeeper` (Toly) | spot sources -> `SpotGuard` -> `decidePush` (gap >= `LEAN_THRESHOLD_BPS`, liveness heartbeat at `LEAN_HEARTBEAT_FRACTION` x `maxStaleness`, feed age) -> `AdapterPushHook.push` = [feed post, `oracle_adapter` Crank]. The core clamps each push to `maxMoveBps`; big moves go out as capped steps back to back. |
| crank, one for all markets | `src/lean/liquidation.ts` around Toly's vendored `planTick` / `planTakeoverSlice` | discover portfolios with a leg on a served market, evaluate every leg with the exact port of the program's settlement, `RefreshLeg` of losing legs, `Liquidate` mode 1 (solvent takeover, slices) and mode 0 (bankrupt), simulate-then-send, per-action backoff |
| stale oracle | `LeanLiquidator.checkStale` + health | ALARM per market once an ACTIVE market's oracle age passes `maxStaleness` (or the market is not ACTIVE). The price loop's liveness push is what prevents it; the keeper never winds a market down. |

Price sources: `LEAN_PRICE_SOURCE=pyth` (default) = real Pyth through Hermes, cross-checked against Coinbase/Kraken, posted
and cranked by Toly's `PythAdapterPusher` (needs a Pyth-receiver-owned feed account, i.e. a real-Pyth deployment).
`LEAN_PRICE_SOURCE=mock` = **test fixture**: prices from a JSON file, written into Toly's `mock_pyth` devnet feed account
(or, on a local simnet, with the surfpool cheatcode), then the real adapter crank. Refused on mainnet in `config.ts`.

Long-tail markets (our own DexScreener/Jupiter sources + mark smoothing) plug in as another `SpotSource`; **not wired in
this PR** (see "Not covered").

## Roles

`LEAN_ROLE=all` (default) runs the price loops, the crank (and the relay crank when configured). `price` runs only the oracle
pushes, `crank` only refresh/liquidate: two independent processes (as the v2.2 keeper's `KEEPER_ROLE=pusher`), so a crank
outage cannot stop the oracle and vice versa. `relay` runs only the FeedRelay crank below.

## FeedRelay markets (`src/lean/relay.ts`)

A launcher market whose `oracleAuth` is the FeedRelay PDA (mode 1, companion `Companions/FeedRelay.lean`) is moved by the
relay's permissionless `Crank` (op 3): price step by Toly's `computeCrankStep`, premium funding from Core's own `premiumEwma`,
one CPI into Core `UpdateOracle`. Nobody pays for that crank, so the keeper does. `LEAN_RELAY_FILE` (or `manifest.feedRelay`) =
`{ "program": "<relay program>", "markets": [{ "name", "symbol", "cfg", "market" }] }`. Per tick ONE `getMultipleAccounts`
reads every relay's cfg + market + source; a market is cranked when its price gap passes `LEAN_THRESHOLD_BPS`, its oracle age
passes `LEAN_HEARTBEAT_FRACTION` x `maxStaleness`, or funding is due (open interest on both sides, funding enabled,
`LEAN_RELAY_FUND_MS` since the last crank; up to `LEAN_RELAY_CONCURRENCY` (4) markets are cranked at the same time; funding accrues only when a crank lands, in chunks >= the relay's `minFundDt`).
Mock source (`LEAN_PRICE_SOURCE=mock`, prices from `LEAN_RELAY_TARGETS_FILE`): the source price account is written in the same
transaction. A halted relay (guardian `SetHalt`) is reported, never cranked; the log line of every crank shows the relay's own
`cumFundE6` / `crankCount` before and after. The relay client is vendored from the companions repo
(`src/lean/vendor/companions/PROVENANCE.json`, sha256-pinned by a unit test).

## Free public RPC (devnet): what the endpoints really do

Measured on 14 Dec 2026 from one IP (response headers `x-ratelimit-*`): `api.devnet.solana.com` and `devnet.rpcpool.com` are ONE
limiter (the per-method counter continues across the two hosts), metered per method per ~10 s window (getSignatureStatuses 10,
sendTransaction 20, getProgramAccounts 10, getAccountInfo / getMultipleAccounts 50, getLatestBlockhash 100, getSlot /
simulateTransaction / getBalance 150, whole IP 250) and per new connection (40), and they shed 15-30 % of requests with
`429 Retry-After: 10` in short bursts even far below those limits. The public OnFinality endpoint answers 429 to everything,
Tatum's gateway allows 5 requests per minute, dRPC / Ankr / Alchemy need a key. So "rotating free endpoints" adds resilience to
one host's outage, not quota. What the keeper does about it (all on by default for devnet/mainnet, off for a local simnet):

* `lean/rpc-pacer.ts` under the failover: per-method sliding windows at `LEAN_RPC_SHARE` (0.6) of the limits, shared limiter
  groups, Retry-After holds, and jittered retries of a transient 429 (3 x, 0.7 s doubling) so the failover is not asked to park
  the endpoint for 10 s because of one shed request. A spent quota (not transient) is never retried.
* `lean/keepalive-fetch.ts`: at most `LEAN_RPC_SOCKETS` (3) long-lived TLS connections instead of undici's 4 s keep-alive.
* One `getMultipleAccounts` per crank tick: after a full read every `LEAN_DISCOVER_MS`, only portfolios with an open leg (plus the
  takeover portfolios, the payer and the markets) are read (`LEAN_SNAPSHOT=active`, default with `LEAN_DISCOVERY=dex`); the slot
  is the call's context slot. `LEAN_SNAPSHOT=full` reads everything each tick.
* `LEAN_CONFIRM_POLL_MS` (1500 on devnet) for the signature-status poll (it was 400 ms = 25 calls per 10 s against a limit of 10).
* The stats line prints the calls per method, delayed calls, 429s seen and absorbed.

## Run

```
LEAN_MANIFEST=<lean-v2-deploy manifest.json>  LEAN_CLUSTER=local|devnet   LEAN_RPC_URL=...  LEAN_RPC_FALLBACKS=url1,url2|off
LEAN_KEYPAIR=<liquidator key: fee payer, takeover-portfolio owner, receives the liquidation fee>
pnpm lean-keeper            # DRY: every transaction is simulated, nothing is signed or sent
pnpm lean-keeper --live
```

Other env: `LEAN_SYMBOLS`, `LEAN_TARGETS_FILE` + `LEAN_FEED_KEYPAIR` + `LEAN_LOCAL_ADMIN_RPC` (mock), `LEAN_POLL_MS` (2000),
`LEAN_PRICE_POLL_MS` (1000), `LEAN_THRESHOLD_BPS` (10), `LEAN_MIN_INTERVAL_MS` (10000), `LEAN_HEARTBEAT_FRACTION` (0.4),
`LEAN_MAX_PUSHES_PER_HOUR` (600; Toly's default 120 stops a >6 % move halfway at a 5 bps clamp), `LEAN_HEALTH_FILE`.
The cluster is asserted by genesis hash before anything is signed (`local` = loopback + a genesis that is neither
devnet nor mainnet). **Mainnet needs `LEAN_CLUSTER=mainnet-beta` and `CONFIRM_MAINNET=yes` (and `--live` to sign; default is DRY); see `lean-keeper-mainnet.md`. This branch was proven on local/devnet only.**

## Health

`LEAN_HEALTH_FILE` gets `{ writtenAt, source, health }` every 5 s: `code` 0 ok / 1 degraded / 2 failing / 3 blind. Degraded
reasons: an at-risk leg nobody can serve, actions backing off, a stale or non-ACTIVE market, a held taken-over slice. Code 2
= three crank ticks in a row failed or no success for `max(60 s, 10 polls)`; the price loops report 3 when the Market cannot
be read for 10 s. `rpc` carries the failover snapshot (active endpoint, switches).

## Clean-up ops (`src/lean/cleanup.ts`, off by default)

Two permissionless ops nothing sent before. `LEAN_CLEANUP=off` (default) | `deadleg` | `vault9` | `deadleg,vault9`; roles `all`, `crank`, `relay`.
Both are rate limited (`LEAN_CLEANUP_MAX_PER_TICK` 2, `LEAN_CLEANUP_MAX_PER_HOUR` 12, per-target cooldown `LEAN_CLEANUP_COOLDOWN_MS` 10 min, doubling after a
failure), each send is exactly the simulated instruction list, and a failed simulation is never sent. A duplicate is harmless on chain and costs a fee.
Run it in ONE process per cluster (two processes only waste fees).

* `deadleg`: **Core Op 13 ClearDeadLeg** for a leg of an ACTIVE market whose side has no open interest, or whose close cap is 0 after an ADL
  (`legCloseCap = floor(rawB * oi / raw)`, the program's own `oi == 0 || cap == 0`; percolator-lean#45 / Toly #236, #237, #192). The leg is settled at the market's K as it stands (frozen only while the side's oi is 0);
  a loss beyond the owner's capital and locked margin goes to the market's buffer, no fee. A clear that would empty the buffer (the program then winds the market
  down) is **held and raised**, never sent: this keeper does not wind markets down. The buffer is judged clear by clear in send order (two legs that fit alone but not together are one clear and one hold) and at most one clear that charges the buffer is sent per market per tick, so the next tick reads the chain again; a charge by another party between the read and the send is not seen (simulation cannot see a wind-down: it is a successful instruction). Op 13 on a cap-0 leg is accepted by the a653dcf Core already (`closeSingleLegSide`), so `deadleg` needs no program upgrade. Wind-down closes (WINDDOWN markets) are not this loop's.
* `vault9`: **PercolatorVault Op 9 SettleMaturedWithdrawVault** (percolator-lean#44 / Toly #194) for a receipt whose unlock slot and lockup have passed, paid to the
  receipt owner's ATA of the quote mint (missing or foreign account: the receipt is reported, nothing is created), only while the vault's portfolio is flat and only for a vault with `withdrawDelaySlots > 0`: Op 9 always pays `min(live, request-time exit cap)`, which on a delay-0 vault is less than Op 3 pays and lets a caller who moves NAV profit (percolator-lean#44 council r1), so delay-0 vaults are reported (`vault-delay-0`), not served.
  `LEAN_CLEANUP_VAULTS` is a JSON file `[{"program": "<vault program>", "vault": "<vault>", "matcherCtx": "<OracleAmm ctx, optional>"}]`. With `matcherCtx`, after the
  last queued share was settled the loop simulates **Op 8 CancelVaultAmmExit** and sends it only if it passes (no armed exit = quiet no-op).
  Needs the Op 9 vault program (percolator-lean#44 adopted); against the release vault (593c60c7) every Op 9 fails in simulation and is not sent.
  Known limit (Toly percolator-lean#367, ours): Op 9 does not unblock Op 8 if the LP keeps topping up the receipt (lockup restarts) or cancels and re-queues
  (timer restarts), about every `lockupSlots` / `withdrawDelaySlots`; this loop can only settle what has matured.

The hourly send cap lives in the process: a restart, or a second keeper process, starts a new budget. Receipts are tried least-recently-tried first, so a few that keep reappearing cannot take the whole budget.

Health: a hold, a skipped receipt (open legs, delay-0 vault, no payout account) or a target that keeps failing gives code 1 (`cleanup ...` reason).

## Vendored code

`src/lean/vendor/percolator-cli/` is `aeyakovenko/percolator-cli` `src/lean` at `e522b98`, byte for byte (sha256 per file in
`UPSTREAM.json`; same pin and same bytes as the lean-sdk lane's `@percolator/lean`, so this directory can later be replaced by
that package). `pnpm lean:vendor-check` (also a unit test) fails on any local edit; behaviour changes go in `src/lean/*.ts`.
Re-sync: `node scripts/sync-lean-upstream.mjs --from <percolator-cli clone>`.

## Not covered

* Unloading a taken-over slice (Toly's `UNLOAD` to the OracleAmm), capital recycling and funder top-ups: a taken-over slice
  stays in the takeover portfolio, no further slice is taken on that market meanwhile, health says HOLDING. Mode 0 is unaffected.
* Wind-down completion / resolved-market claims (ClearDeadLeg of ACTIVE dead legs is the opt-in clean-up loop above).
* Spend budget governor (Toly's `SpendLedger`); the per-tick caps and the hourly push brake are the only limits.
* Long-tail price sources and the mark smoothing standing rule (a `SpotSource` per long-tail source; the relay crank above takes its price
  from the relay's source account).
* FeedRelay mode-0 relays (Push + the oracle adapter crank), SetHalt/unhalt (guardian only), choosing a relay source.
* Mainnet.
