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

`LEAN_ROLE=all` (default) runs both loops. `price` runs only the oracle pushes, `crank` only refresh/liquidate: two
independent processes (as the v2.2 keeper's `KEEPER_ROLE=pusher`), so a crank outage cannot stop the oracle and vice versa.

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
devnet nor mainnet). **Mainnet needs `--live` and `CONFIRM_MAINNET=yes`; this branch was proven on local/devnet only.**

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

## Not covered

* Unloading a taken-over slice (Toly's `UNLOAD` to the OracleAmm), capital recycling and funder top-ups: a taken-over slice
  stays in the takeover portfolio, no further slice is taken on that market meanwhile, health says HOLDING. Mode 0 is unaffected.
* ClearDeadLeg / wind-down completion / resolved-market claims.
* Spend budget governor (Toly's `SpendLedger`); the per-tick caps and the hourly push brake are the only limits.
* Long-tail price sources and the mark smoothing standing rule (needs the FeedRelay companion and a `SpotSource` per source).
* Mainnet.
