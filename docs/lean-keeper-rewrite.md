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
| Paused market (guardian, FeedRelay `SetHalt`) | Seen within 10 s, however many markets were launched (user markets 60 s). No crank, no takeover and no liquidation there; everything else goes on. The end is seen within 5 s. |
| Wind-down (Op 14) | Never for a market of the manifest. When the old price of a user's market (served or not) blocks the closing of a trader who is broke on one of ours, it is wound down in the same transaction; anybody else could do that too. |
| RiskController | `Crank` every 2 minutes with positions (15 empty), `SyncRec` for the records that differ (a scan every 5 minutes, and half a minute after a clearing, takeover or liquidation). |

A liquidation whose debt is not covered by the market's buffer makes the program wind the market down. A market with an empty buffer therefore ends with its first broke trader: put money into the buffer.

## Safety

- A trader who can still pay is never closed. The keeper simulates with the vendored client and the program judges again.
- No double takeover: it is written to a journal before it is sent, sent again only as the same bytes, and given up only when its blockhash is provably dead. Without a writable journal no takeover is sent.
- Our markets and users' markets are kept apart, see below.
- Every market is a stranger's. Errors are kept per market; a failing crank gets its own transaction and longer pauses; an empty market has a budget of 12 transactions a minute; at most 200 markets are served. On a user's market we hold at most $1,000 (setting), all portfolios together, and never buy at a mark that is further from the feed than the fee pays, or where the relay accepts too little (feed age under 30 s, confidence under 50 bps).
- One request budget for the whole keeper. Prices of markets with positions, takeovers and liquidations never wait for it; everything else does, but nothing for ever.

## Two classes of markets

Anybody can launch a market, stop its price, or leave dust positions in it. None of that may change what the keeper does in BTC, SOL and ETH (the markets of the manifest). The program refuses a takeover while ANY position of the TAKING portfolio is in an active market with an old price, and a portfolio has 8 places. So:

- A takeover portfolio serves one class: official or user. Only a position of its own class goes into it.
- A trader with both kinds: each position goes to its own class. His own stale market does not stop the takeover of his BTC position, because only the taker needs young prices.
- Dust fills the 8 places of user portfolios only. Then no further user market gets takeovers until a place is free. A position goes to a portfolio that has that market on that side already, if there is one.
- An official portfolio that still holds a user position (from before) is used last, and the health file names it (`holds a position in a user's market`).
- A trader who is broke on one of ours is closed even if a user market of his is paused or has an old price (then that market is wound down).
- What users' markets may use: half of the requests and transactions, 6 takeovers of our markets go before 3 of theirs, their transactions are sent separately, and below `LEAN_PAYER_CRIT_SOL` nothing is sent for them. Trouble in them is a warning (code 1), never code 2.
- What the keeper remembers about a trader (what is on its way, the pause after a refusal, how often he was refused, since when he is in trouble) is kept apart for each class and each kind of work. A refresh that fails because of a user's market pauses only such refreshes; a takeover of his on a user's market does not hold back one on BTC; a takeover never waits for a refresh. Work for a user's market is paid from their share also when the trader holds BTC too.
- If a trader changed his list of markets after our read, the program refuses (125). For our own markets that is no reason to pause: he is tried again in the next round. He cannot do it for long: below the initial margin the program lets him open nothing.
- The limit of $1,000 counts what we hold, what was sent and is not seen yet, and what this round sends, each at the most it can bring. The amount asked for is never open-ended.

What remains possible: a stranger can stop takeovers in OTHER users' markets, and then their broke traders are closed and their buffers pay. A pause of one of our own markets for more than 4 minutes blocks the portfolios that hold it: two official portfolios for each of our markets avoid that. A trader's own losses in a user market count against his BTC position, as the program says. Takeover money can run out in a long fall.

## Markets of tokens without a Pyth feed

Launched on a feed of our own pushers (FeedRelay source type 4). They are user markets in every rule above. What is different:

- **Which are served.** Only if the relay's guardian is the relay root's registrar and its feed belongs to our PushFeed program and one of our pusher sets. The stack manifest names them: `programs.push_feed.id`, `singletons.pushSet` (or a list, `pushSets`), `singletons.relayRegistrar`. Without these three no such market is served.
- **Price.** The keeper cranks towards the feed's limited price, which moves at most 10 % in 150 slots. After a jump the mark is behind for minutes, and that is meant.
- **No purchase behind the price.** Takeovers are judged at the pushers' own price, not at the limited one. While the mark is behind, a position that would lose us money is not taken over; it is closed by a liquidation once its trader is broke. In a crash that empties the market's buffer, and a market with an empty buffer ends at its first broke trader.
- **Silent pushers.** No agreed price for 60 s is a health alarm that names the feed. There is no crank and no takeover until it is back.

## Size and cost (measured on the real programs)

8 markets in one portfolio: a takeover with its refreshes is at most 680 bytes and 64,000 CU.
Requests per minute: 12 with no launched market, 15 with 10 and 20 with 50 empty ones; 26 and 38 when all have positions. A price that is far behind costs about 2 requests per step.

## Service

`scripts/lean-rewrite.sh` (settings in its head and in `src/lean/rewrite/config.ts`). It writes `run/health-keeper.json` (code 0 well, 1 look, 2 not working), `run/takeovers.json` (the journal, never delete it while a takeover is open) and `logs/keeper.log`, and restarts a keeper that ended or hangs.
Takeover portfolios: `scripts/lean-rewrite-portfolio.ts` opens them for the keeper key and prints their lines for `LIQ_PORTFOLIO_FILE`:

    <address>          serves the markets of the manifest (as before)
    <address> user     serves users' markets (`--user`)

No `user` line = no takeovers in users' markets, only broke traders are closed there. Any other word stops the start. A version before this one does not start with a `user` line in the file.

## Tests

`npm test` runs the unit tests. The end-to-end tests in `src/lean/rewrite/e2e` need the program files and litesvm and are skipped without them:

    LEAN_ELF_CORE=<folder> LEAN_ELF_OURS=<folder> LITESVM_DIR=<folder with litesvm in node_modules> node --import tsx/esm --test src/lean/rewrite/e2e/*.test.ts

`e2e/stack-run.ts` runs the installed service through every duty against a stack deployed on a local surfpool; `e2e/stack-pause.ts` pauses two markets while a BTC trader goes under; `e2e/stack-rates.ts` counts its requests with 3 and 6 markets, also through a copy of the RPC gateway (settings in `e2e/stack.ts`).
