# Lean keeper on mainnet-beta

The same code runs on devnet and mainnet-beta. A mainnet run differs by environment and manifest only; every mis-pointed run fails closed at start-up, before any key file is read and before anything is signed.
Nothing here has been run on mainnet. Env template (no values): `.env.mainnet.example`.

## What refuses to start (src/lean/mainnet-guard.ts, payer-balance.ts, rpc.ts; tests: src/lean/mainnet-guard.test.ts, mainnet-entry.test.ts, mainnet-fixes.test.ts)

| guard | rule |
|---|---|
| cluster is explicit | `LEAN_CLUSTER=mainnet-beta` (alias `mainnet`) must be set; a manifest alone never selects mainnet |
| confirmation | `CONFIRM_MAINNET=yes` for any mainnet run |
| dry by default | the keeper only simulates unless `--live` is on its command line; on mainnet an inherited `LEAN_LIVE=1` is ignored (logged as a warning), on devnet / local it still works. The service (`scripts/lean-service.sh`) is dry on mainnet unless `LEAN_SERVICE_LIVE=1`: it unsets `LEAN_LIVE` for the keepers otherwise, and `LEAN_SERVICE_CHECK_ONLY=1` prints the effective mode (devnet keeps `--live`) |
| manifest vs cluster | the manifest's `cluster` / `network` must equal `LEAN_CLUSTER` (both directions) |
| genesis, three-way | the manifest's `genesisHash`, the cluster's genesis hash and the RPC's `getGenesisHash` must agree; mainnet manifests MUST carry `genesisHash`. Checked at boot before the key is read, and by the RPC failover on each endpoint when it is first vetted (see Known limits: not re-checked on every call) |
| complete manifest | on mainnet no `UNSET` / `<placeholder>` value anywhere in `LEAN_MANIFEST` and in `LEAN_STACK_MANIFEST`; `lean-discover` applies the same rule to the stack manifest (and writes `genesisHash` into the keeper manifest) |
| no mock | `LEAN_PRICE_SOURCE=mock`, `LEAN_TARGETS_FILE`, `LEAN_RELAY_TARGETS_FILE`, `LEAN_FEED_KEYPAIR`, `LEAN_LOCAL_ADMIN_RPC` are refused; a manifest carrying a `mock` mode is refused |
| Hermes credential | pyth source needs `HERMES_KEY_FILE` (or `PYTH_KEY`, or a non-default `HERMES_URL`) |
| key files | `LEAN_KEYPAIR`, `LEAN_FEED_KEYPAIR`, `HERMES_KEY_FILE` must be owned by the user running the keeper, mode 0600 or tighter, and (macOS, checked with `ls -led`) carry no extended ACL: a macOS ACL such as `everyone allow read` does not show in the mode bits The path is resolved with `realpath` first, so a symlink is judged by its target. All refused on mainnet; only a warning on devnet / local. A bad key file reports its path and the problem, never its content (`JSON.parse` messages quote the input, so they are not used) |
| RPC | `LEAN_RPC_URL` is required (`need()`); on mainnet every endpoint must be https, or plain http to `127.0.0.1` / `localhost` only (the keeper parses the host: `http://localhost.example.com` is refused; `lean-service.sh` matches exact loopback prefixes and refuses any http url with `user@` in the authority) for the primary and every fallback (`LEAN_RPC_FALLBACKS`, `LEAN_RPC_FALLBACK_FILE`), `buildLeanRpc` checks them again for a direct keeper run. No default endpoint or fallback on mainnet. On mainnet every endpoint is logged as origin + `/***` only (rpc-failover lines, health labels, `lean-discover`), so a short path token never reaches those lines; keeper log and FATAL lines on mainnet are also scrubbed of the path, query and password of the configured endpoints |
| fee payer balance | alarm below `LEAN_PAYER_WARN_SOL` (default 0.5) -> health code 1, below `LEAN_PAYER_CRIT_SOL` (default 0.1) -> health code 2 + `ALARM` log line every 10 min while low; polled every `LEAN_PAYER_BALANCE_MS` (60 s). On when live on mainnet, off elsewhere unless a threshold is set; `0` = off. In the health snapshot: `payerBalance` |

A release may leave RiskController out (`programs.risk_controller.id = NOT_DEPLOYED`): `lean-discover` then writes an empty `rc.json` and no RC keeper runs.

## Hermes is a real mainnet dependency
Public `https://hermes.pyth.network` answers HTTP 401 without an API key (checked 2026-12-21 with a plain GET; same finding as the hosted-devnet lane: all Hermes price endpoints 401). The keeper's price loop (`PythAdapterPusher` + `pythCheckedSource`) reads Hermes, so on mainnet the keeper cannot post prices without one of:
1. a keyed Hermes endpoint: `HERMES_KEY_FILE` (0600 file, first line = key; sent as `Authorization: Bearer`, scrubbed from logs by `maskSecrets`), or `PYTH_KEY` in the environment;
2. `HERMES_URL` of a provider's or self-hosted Hermes.
Without one the keeper refuses to start on mainnet. Who provides the key (Pyth direct, or a node provider's Hermes) is a decision for Khubair, see STACK-OPTIONS.md (percolator-lean `deploy/config/`). The Coinbase / Kraken cross-check inside the price source stays on, and Pyth's sponsored push feeds (SOL / BTC / ETH, shard 0) exist on mainnet; the keeper's job is the adapter crank and the liveness push.

## RPC failover list
`LEAN_RPC_URL` primary, `LEAN_RPC_FALLBACKS` (comma list) and `LEAN_RPC_FALLBACK_FILE` (one url on the first line, never logged). Recommended order on mainnet: provider A (keyed, staked) > provider B (keyed, a different company) > a third. Never the public `api.mainnet-beta.solana.com` as the primary (rate limits, no SLA); as the last fallback it is acceptable only for reads.
Every endpoint is vetted by genesis hash and slot lag by `RpcFailover` (keeper#548) at boot and when it is first used; an endpoint of the wrong cluster is refused ("it will never be used") and never served. The genesis hash is NOT re-checked on every call: see Known limits. Fallbacks must be https on mainnet. `LEAN_RPC_PACE=0` turns client-side pacing off for a paid plan (the default pacing is sized for the public free limits; `LEAN_RPC_SHARE` scales it).

## Float sizing (ASSUMED, from the caps, not measured on mainnet)
The keeper signs with one hot key that pays base fees (5000 lamports per signature) and nothing else in SOL. The price loop is capped at `LEAN_MAX_PUSHES_PER_HOUR` (600) per market, so the worst case is about 0.003 SOL per market per hour (about 0.07 SOL per market per day); 10 markets at the cap use about 0.7 SOL per day. Typical use is far below the cap (liveness push every 0.4 x maxStaleness, plus price moves). Therefore: float 1-2 SOL per host (about 1.4-3 days of the 10-market worst case), alarm at 0.5 and 0.1 SOL, top up from a cold wallet by hand. Never hold more than the float in the keeper key; a second host has its own key and float. Re-measure after the first week and change `LEAN_PAYER_WARN_SOL`.
Token side: relay funding / liquidation takeover may need collateral in the takeover portfolio; size that separately (it is not covered by this alarm).

## Run book (mainnet rehearsal order)
1. `node deploy/config/validate-manifest.mjs --strict <stack manifest>` (percolator-lean).
2. Dry run: `CONFIRM_MAINNET=yes LEAN_CLUSTER=mainnet-beta ... node --import tsx/esm src/lean-keeper.ts` (no `--live`): reads, simulates, signs nothing.
3. Live: add `--live` (or `LEAN_SERVICE_LIVE=1` for the service). Check `health` JSON: `code 0`, `payerBalance.level ok`.

## Paid-stack option (OFF by default)
Free tier now: public RPC + a Hermes key from the free allowance if any. The paid option is a keyed RPC pair + keyed Hermes, wired purely by the variables above (`LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS`, `HERMES_KEY_FILE`). No code change. Providers, prices and the exact switch: percolator-lean `deploy/config/STACK-OPTIONS.md`.

## Known limits
- Genesis is vetted at boot and when an endpoint is first used (`src/rpc-failover.ts`, `genesisOk` is set once and never reset), not re-checked per call or on a timer. An endpoint that changes cluster after it was vetted (a provider re-pointing a URL) keeps being served and no `REFUSED` line appears. Switching to a different, wrong-cluster endpoint is refused. Treat a provider that re-points a URL as an incident. Not changed by this PR (existing behaviour; a periodic re-check after `markDown` / every N minutes is the fix).
- macOS ACL detection uses `ls -led`; Linux POSIX ACLs are caught only through the group bits (the ACL mask) and were reasoned about, not run.
- Hermes: the key goes along in a header, so the Lean keeper takes a `HERMES_URL` only as https, on every cluster (plain http only for `127.0.0.1` / `localhost`; `rewrite-v1` never reads it); the Pyth pusher service takes https only. Neither takes `user:password@` in it. Mock-fixture variables are trimmed in the guard but not where used (no effect for those read only for `mock`; `LEAN_FEED_KEYPAIR` is loaded whenever it is non-empty).

## Not covered
- Real mainnet behaviour (rate limits, priority fees: the keeper sets no priority fee; congestion handling is untested on mainnet).
- Takeover-portfolio funding, key rotation procedure, multi-host leader election (two hosts crank the same markets twice; run one live host per market set).
- The v2.2 cross-cluster keeper (`src/cross-cluster.ts`) is not part of this change.
