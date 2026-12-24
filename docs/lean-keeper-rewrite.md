# Keeper for the rewritten Core (coreRules "rewrite-v1")

`src/lean-keeper.ts` starts the code in `src/lean/rewrite` when the stack manifest says `coreRules: "rewrite-v1"`. Any other manifest gets the older keeper, unchanged.
One process does everything. It needs no market list: launched markets are found on chain.

## What each duty is now

| duty | rule |
|---|---|
| Find markets | The launcher cfg's `marketCount` is part of the read of every round. When it grows, the launcher records are scanned at once; a full scan every 5 minutes finds what was missed. A market is served only with one of our launcher cfgs, our dex, FeedRelay mode 1 and the protocol owner as guardian. |
| Price crank | Positions open: when the feed is 10 bps away, once a minute for funding, and before the price is too old. Empty: 25 bps, and before it is too old. One crank moves the mark by at most `maxMoveBps` (6), so a large move takes many. Funding is index units, computed by the program. |
| Refresh (Op 10) | A portfolio is refreshed with all its markets, in ascending order. Those with a loss come first, because a gain is paid whole or not at all from what losers paid in. When a trader in trouble is owed a gain, the losers and he are refreshed in ONE transaction. |
| Takeover (Op 15) | A position below its maintenance margin goes to one of our portfolios at the mark. The program gives only what is needed at that price, so a long fall takes several. The transaction refreshes both portfolios first. |
| Liquidation (Op 12) | Only when the trader owes more than he has free; the program refuses anybody else (116). |
| Dead positions (Op 13), resolve (Op 16), claims (Op 17) | When the budget has room. A market is resolved only when its pool covers every gain; otherwise a person decides (alarm). |
| Wiped-out side | A side with units but no contracts (after a takeover or a liquidation): the program refuses every new position on it. Everybody on it, the pool too, is refreshed and cleared (Op 10 + 13) in the next round, whatever the budget says. |
| Paused market (guardian, FeedRelay `SetHalt`) | Seen within 10 s (user markets 60 s). No crank, no takeover and no liquidation there; everything else goes on. The end is seen within 5 s. |
| Wind-down (Op 14) | Never for a market we serve. A dead market that nobody serves, whose old price blocks the closing of a broke trader, is wound down in the same transaction. |
| RiskController | `Crank` every 2 minutes with positions (15 empty), `SyncRec` for the records that differ (a scan every 5 minutes, and half a minute after a clearing, takeover or liquidation). |

A liquidation whose debt is not covered by the market's buffer makes the program wind the market down. A market with an empty buffer therefore ends with its first broke trader: put money into the buffer.

## Safety

- A trader who can still pay is never closed. The keeper simulates with the vendored client and the program judges again.
- No double takeover: it is written to a journal before it is sent, sent again only as the same bytes, and given up only when its blockhash is provably dead. Without a writable journal no takeover is sent.
- Every market is a stranger's. Errors are kept per market; a failing crank gets its own transaction and longer pauses; an empty market has a budget of 12 transactions a minute; at most 200 markets are served. On a user's market we hold at most $1,000 (setting) and never buy at a mark that is further from the feed than the fee pays.
- One request budget for the whole keeper. Prices of markets with positions, takeovers and liquidations never wait for it; everything else does, but nothing for ever.

## Size and cost (measured on the real programs)

8 markets in one portfolio: a takeover with its refreshes is at most 680 bytes and 64,000 CU.
Requests per minute: 12 with no launched market, 15 with 10 and 20 with 50 empty ones; 26 and 38 when all have positions. A price that is far behind costs about 2 requests per step.

## Service

`scripts/lean-rewrite.sh` (settings in its head and in `src/lean/rewrite/config.ts`). It writes `run/health-keeper.json` (code 0 well, 1 look, 2 not working), `run/takeovers.json` (the journal, never delete it while a takeover is open) and `logs/keeper.log`, and restarts a keeper that ended or hangs.
Takeover portfolios: `scripts/lean-rewrite-portfolio.ts` opens them for the keeper key and prints their addresses.

## Tests

`npm test` runs the unit tests. The end-to-end tests in `src/lean/rewrite/e2e` need the program files and litesvm and are skipped without them:

    LEAN_ELF_CORE=<folder> LEAN_ELF_OURS=<folder> LITESVM_DIR=<folder with litesvm in node_modules> node --import tsx/esm --test src/lean/rewrite/e2e/*.test.ts

`e2e/stack-run.ts` runs the installed service through every duty against a stack deployed on a local surfpool; `e2e/stack-rates.ts` counts its requests with 3 and 6 markets, also through a copy of the RPC gateway (settings in `e2e/stack.ts`).
