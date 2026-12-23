# User-token markets

A user-token market is one anybody launched on a token that has no Pyth feed: Launcher oracle class 0, Toly's OracleAdapter reading a PushFeed feed. The rules that admit one are in `src/lean/user-market.ts`.

## Its own service
Strangers choose the token, move its price, open the legs and close the market. So these markets run in a second instance of the same service and share nothing with the Pyth markets.

| | relay instance (default) | user instance |
|---|---|---|
| start | `lean-service.sh` | `LEAN_SERVICE_SET=user lean-service.sh` |
| serves | Launcher class 1, FeedRelay | Launcher class 0, OracleAdapter + PushFeed. Needs `userFeeds { program, set }` in the stack manifest |
| keepers | `LEAN_ROLE=relay`, `rc` | `LEAN_ROLE=user`, `rc` |
| market file | `relay.json` | `adapter.json` |
| cap | `LEAN_DISCOVER_MAX` (40) | `LEAN_USER_MARKETS_MAX` (200) |
| takeover capital | `LIQ_PORTFOLIO_FILE` | none, whatever the environment names |

Give the user instance its own `SVC_DIR`, `LEAN_KEYPAIR` and `LEAN_RPC_URL`. The key matters: with one payer for both, user market cranks (up to 0.44 SOL a day) could empty the account that pays for relay liquidations. The low-balance alarm is on by default for the user keeper (0.5 / 0.1 SOL).

## The invariant
> A leg that can be liquidated is signed within a time that depends only on the other legs of its own service that can be liquidated.

1. **Relay keeper.** What it asks, plans and signs is the same with 0 or 200 user markets. A config with both kinds is refused.
2. **User keeper.** The places of a tick (4) go round by market. With K markets that have a bankrupt leg, each gets a place within K / 4 ticks. A closed market is left out of the read. Solvent legs under their margin are left alone and take no place; `stats.left` counts them.

`src/lean/sim/isolation.test.ts` checks both on random worlds with the real config, wiring and liquidator loop. `src/lean/sim/isolation.ts` runs the same worlds on older revisions: the two earlier designs, with one process for both kinds, delay relay legs in 23 and 20 of 30 worlds.

## Known limits
- With `LEAN_DISCOVERY=dex` (the mainnet default) one scan returns every portfolio of the dex, so the relay keeper reads portfolios that hold only user legs once per discovery. With `legs` (devnet) it does not. Use `legs` for the relay instance, or have the scan return the leg markets, before mainnet.
- A solvent leg under its margin stays open until it is closed or bankrupt; then the market's own LP pays what is missing. Relay markets and other user markets do not.
- The two instances may act on one portfolio in the same slot (a trader with both kinds of leg). One transaction then fails and is planned again.
