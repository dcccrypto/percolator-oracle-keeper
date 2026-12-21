# Persistent Lean keeper service (devnet)

What it is: `scripts/lean-service.sh` keeps the Lean keeper running for a hosted devnet stack, so an ordinary user's market works without anyone starting a keeper.

Loop (every `DISCOVER_SECS`, default 180):
1. `scripts/lean-discover.ts` reads the stack manifest (public one: programs, dex, genesis hash), lists every FeedRelay v3 mode-1 cfg of the stack's relay program (`getProgramAccounts`, dataSize 352), reads their Markets, and keeps the ones that are Active, on the stack's dex, and either have open interest or moved their oracle within `LEAN_DISCOVER_RECENT_DAYS` (3), at most `LEAN_DISCOVER_MAX` (25), open-interest markets first (rule + tests: `src/lean/discover.ts`). RC cfgs (dataSize 552) that bind a served market are served too. Output: `relay.json`, `rc.json`, `manifest.json` in `$SVC_DIR/run`.
2. When the served set changed (or a child died) the two keepers restart on the new files: `LEAN_ROLE=relay` (FeedRelay crank, premium funding, liquidations on those markets, takeover portfolio from `LIQ_PORTFOLIO_FILE`) and `LEAN_ROLE=rc` (RiskController crank / drain / syncRec). Both run `--live`; the cluster is asserted by genesis hash (mainnet cannot start: `LEAN_CLUSTER=devnet` is fixed here and `lean-discover` checks the stack's genesis).
3. A market a user created appears in the served set within one discovery interval; a market nobody touched for 3 days and with no open interest drops out.

Health: `scripts/lean-health.sh $SVC_DIR` prints one JSON line, exit 0 ok / 1 degraded / 2 down. Down = discover loop silent > 10 min, a keeper health file older than 90 s, or keeper health code 2 / 3. Degraded = keeper health code 1 (for example an ALARM for a market whose Pyth feed is stale: only the BTC sponsored feed is refreshed on devnet).

Env: `LEAN_STACK_MANIFEST`, `LEAN_KEYPAIR` (devnet payer / liquidator key file), `SVC_DIR`; optional `LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS`, `LEAN_RPC_FALLBACK_FILE` (a file holding one more url; never logged), `LIQ_PORTFOLIO_FILE`, `DISCOVER_SECS`, `LEAN_RELAY_RPC_SHARE` / `LEAN_RC_RPC_SHARE` (share of the free-RPC method limits each process may use; defaults 0.35 / 0.2 so the two together stay under the pacer's budget).
Not covered (unchanged from lean-keeper.md): unloading taken-over slices, ClearDeadLeg / wind-down, mainnet. launchd units and the run book are in the hosted-devnet lane RESULT.
