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

## Vendored code

`src/lean/vendor/percolator-cli/` is `aeyakovenko/percolator-cli` `src/lean` at `e522b98`, byte for byte (sha256 per file in
`UPSTREAM.json`; same pin and same bytes as the lean-sdk lane's `@percolator/lean`, so this directory can later be replaced by
that package). `pnpm lean:vendor-check` (also a unit test) fails on any local edit; behaviour changes go in `src/lean/*.ts`.
Re-sync: `node scripts/sync-lean-upstream.mjs --from <percolator-cli clone>`.

## Takeover portfolios: sides, pool, what happens when it is exhausted

Liquidate mode 1 credits the victim's side to the takeover portfolio and the program refuses a portfolio that holds the opposite side on that market
(`TradeAndLiqOps.lean:324`, `liqSide == FLAT || liqSide == side`): there is no netting. A portfolio that took a short slice of market M can never take a long of M
until that leg is closed, and this keeper never closes it. So the pool is split by side. A second slice of the SAME side stacks onto the leg the portfolio already holds (the program credits the same slot) as long as the capital fits:

* `LIQ_PORTFOLIO_LONG` / `LIQ_PORTFOLIOS_LONG` (comma list): portfolios that only take over LONG legs (they hold longs). `LIQ_PORTFOLIO_SHORT` / `LIQ_PORTFOLIOS_SHORT`: SHORT legs only.
  Manifest `liquidator.portfolios.long` / `.short` do the same when no `LIQ_PORTFOLIO*` env is set. A key named both ways is refused at start.
* `LIQ_PORTFOLIO` / `LIQ_PORTFOLIOS` / `LIQ_PORTFOLIO_FILE` (manifest `shared`): untagged. An untagged portfolio serves either side wherever the program accepts it (the program refuses only the opposite side on a market the
  portfolio already holds), after the tagged ones: first one that holds only this side, then a flat one, last one that holds the other side on another market. Untagged pools work but give no isolation:
  they can all fill with one side of a market, so tag the pool when both sides can be at risk (the singular `LIQ_PORTFOLIO_LONG` / `_SHORT` are read by older keepers too, as plain portfolios).
* What a portfolio holds is read from the chain every tick (a restart forgets nothing). The keeper never plans on a read older than its own last landed transaction: every account read, simulation and preflight carries `minContextSlot` = the slot a confirmed/finalized status of one of its own transactions reported (floor), simulations and preflights at least the slot of the snapshot they plan on. A node behind the floor answers -32016: it is retried every 120 ms for `behindWaitMs` (1.5 s), then the tick is skipped (`behindSkips`, `ALARM no node has reached slot ...` in health; nothing is planned or signed, so nothing stale is ever acted on; a floor that no node reaches stalls the liquidator loudly instead of letting it plan blind). The floor is kept in the restart journal. A signed transaction of unknown fate gives no floor (it has no landing slot) and holds only its own victim leg; when it settles confirmed its status slot becomes the floor before the next plan. Consequence: a leg that was taken over is never seen again at its old size, so there is no second signature to refuse and no per-tick slot wasted.
  With more than one RPC endpoint (`LEAN_RPC_FALLBACKS`; mainnet will have two providers), a floored read or simulation that one node answers -32016 is asked of the next endpoint in the same call (`src/rpc-failover.ts`): nothing is parked, no failure is counted, `active` does not move; when every endpoint that answered is behind (another endpoint's HTTP 429/5xx does not hide that), the caller gets the -32016 error and the wait-then-skip above applies. While a node is behind, each 120 ms retry asks every endpoint once; all requests go through the same pacer (`LEAN_RPC_PACE`, default on for devnet and mainnet), so rotation does not raise the request rate above the pacer's share. On devnet behind the rpc-gateway the keeper sees one URL, so rotation helps only if direct endpoints are listed in `LEAN_RPC_FALLBACKS`.
  **Operator alarm.** `/health` (liquidator, code 1) carries `ALARM no node has reached slot <S> (our own last landed transaction): <n> tick(s) skipped in a row, nothing planned on an older read`; a log line `BEHIND ...` is written at most every 30 s; the counters are `behindSkips` (total), `behindStreak` (in a row now) and `behindRetries` (-32016 answers waited out). It means every endpoint the keeper reads from is behind the slot where the keeper's own last transaction landed, so the keeper deliberately plans nothing. A streak of 1-2 is ordinary node lag; a longer streak means check the endpoints' slot lag and add a provider.
  **Cost, stated plainly.** Skipping a tick serves nobody that tick, including victims our transaction never touched. When every node lags our own last transaction by 2 s (one tick) or more AND the price moves about 1.25% per 2 s AND many legs are at risk at once, the takeover buffer can pay more than a keeper that kept planning on the older read. Measured (E5, price 125 bps per tick, node lag in ticks; buffer paid, this change vs the previous head 30333f5 vs the round-3 head, which planned on stale reads): 16 legs at lag 1/2/3: $6.64/$24.53/$53.55 vs $6.64/$24.53/$53.55 vs $0; 24 legs at lag 1/2/3: $53.40/$93.31/$144.01 vs $38.94/$73.36/$118.64 vs $24.48 (worse than 30333f5); 8 legs at lag 3: $6.69 vs $6.69 vs $0. With no lag the three are equal. At 62 bps per tick the buffer pays $0 in every row, but every lag tick adds 2 s before the last leg is served. The trade was chosen on purpose: the cheaper numbers came from acting on stale plans (refused second signatures, taken-over legs planned again), and an alarmed stall is visible where a stale plan is not.
* Capacity: a portfolio holds 8 legs (markets) in all, each leg stacked while its capital lasts. A side can hold a slice on at most (8 x portfolios of that side) markets, and on one market it can take
  slices until the capital of its portfolios is used. Capital per portfolio: the initial margin of all the slices it holds (`sliceReachBps` in `vendor/.../liquidator.ts` gives the adverse move a given capital covers).
* Per tick the keeper liquidates at most `maxLiquidationsPerTick` legs, one per victim, the largest deficit first. A leg nothing can be signed for (unserved, or backing off after a failure) does not use a slot and
  does not hide a servable leg: the tick is planned again without it. A leg whose send fails (simulation or chain) backs off for 1-8 s (a leg in backoff takes no slot) and takes a slot again at each retry. A leg whose earlier send is still in flight uses none; nothing new is signed for that victim until it settles.
* POOL EXHAUSTED for a side (every portfolio of that side is out of capital for another slice, is the other side's, holds the other side on that market, is full, or is of another dex): the leg stays unliquidated, the log says
  `ALARM UNSERVED ... no <side> takeover portfolio can take this <market> leg (the <side> pool is exhausted: add capital to a <side> takeover portfolio or a funded portfolio as LIQ_PORTFOLIOS_<SIDE>)`, health is code 1
  (`N at-risk leg(s) unserved`), the legs of the other side and of other markets are still served in the same tick. The deficit grows with the price until the leg is bankrupt; then mode 0 liquidates it (zero liquidator fee, ADL of the counterparty).
  The remedy is a new funded portfolio (owner = the liquidator key) in the list and a keeper restart; closing a held leg needs an unload, which this keeper does not do.

## Not covered

* Unloading a taken-over slice (Toly's `UNLOAD` to the OracleAmm), capital recycling and funder top-ups: a taken-over slice
  stays in the takeover portfolio (further slices of the same side stack onto it while the capital lasts), health says HOLDING. Mode 0 is unaffected.
* ClearDeadLeg / wind-down completion / resolved-market claims.
* Spend budget governor (Toly's `SpendLedger`); the per-tick caps and the hourly push brake are the only limits.
* Long-tail price sources and the mark smoothing standing rule (a `SpotSource` per long-tail source; the relay crank above takes its price
  from the relay's source account).
* FeedRelay mode-0 relays (Push + the oracle adapter crank), SetHalt/unhalt (guardian only), choosing a relay source.
* Mainnet.
