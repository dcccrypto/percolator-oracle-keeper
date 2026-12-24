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
| Wiped-out side | A side with units but no contracts (after a takeover or a liquidation): the program refuses every new position on it. Everybody on it, the pool too, is refreshed and cleared (Op 10 + 13) from the next round on, 24 portfolios in each, whatever the budget says. |
| Paused market (guardian, FeedRelay `SetHalt`) | Seen within 10 s, however many markets were launched (user markets: five in each read in turn, so within a minute with up to about 50 of them). No crank, no takeover and no liquidation there; everything else goes on. The end is seen within 5 s. |
| Wind-down (Op 14) | Never for a market of the manifest. When the old price of a user's market (served or not) blocks the closing of a trader who is broke on one of ours, it is wound down in the same transaction; anybody else could do that too. |
| RiskController | `Crank` every 2 minutes with positions (15 empty), `SyncRec` for the records that differ (a scan every 5 minutes, and half a minute after a clearing, takeover or liquidation). |

A liquidation whose debt is not covered by the market's buffer makes the program wind the market down. A market with an empty buffer therefore ends with its first broke trader: put money into the buffer.

## Safety

- A trader who can still pay is never closed. The keeper simulates with the vendored client and the program judges again.
- No double takeover: it is written to a journal before it is sent, sent again only as the same bytes, and given up only when its blockhash is provably dead. Without a writable journal no takeover is sent.
- Our markets and users' markets are kept apart, see below.
- Every market is a stranger's. Errors are kept per market; a failing crank gets its own transaction and longer pauses; an empty market has a budget of 12 transactions a minute; at most 200 markets are served. On a user's market we hold at most $1,000 (setting), all portfolios together, and never buy at a mark that is further from the feed than the fee pays, or where the relay accepts too little (feed age under 30 s, confidence under 50 bps).
- One request budget for the whole keeper. Prices of markets with positions, takeovers and liquidations never wait for it; everything else does, but nothing for ever.

## Who comes first

Urgent work is sorted by one number, `atStake` (`plan.ts`): what the buffers of our markets would pay for this trader if the price went another 10 % against him. It is his loss that is not booked yet and 10 % of the value of his positions there, less the lock of each of these positions, less his free money. Nothing else has a part in the order: not how often he was refused, not how many others there are, not what he does in other markets.

- In one round: 6 takeovers, 6 closings and 6 refreshes that pay somebody a gain he needs; for users' markets 3, 3 and 2. After a round of more than 5 s only 2 of each, so that the next read comes sooner. One gain can need the refreshes of 64 others: all gains on our markets together get 12 transactions in a round (4 after a slow one): first for those in trouble, in the order of the queue, then for those whom a gain keeps.
- A refusal gives the place to the next in the queue, up to 12 traders in all (6 for users' markets).
- A refused takeover is read, planned and asked once more in the same round, before anybody smaller gets the portfolio of its plan. Refused twice, the others go on, and in the next round he is where he was. Urgent work of ours has no pause.
- A takeover that failed on chain is planned again in the next round. One that was never seen landing holds its victim until its blockhash is dead.
- The first request of a round has everything that our markets need and is asked twice when it fails or takes longer than 1.5 s. Any other request may fail or come late: the round goes on, and what comes late is used in the next one.

## Two classes of markets

Anybody can launch a market, stop its price, or leave dust positions in it. None of that may change what the keeper does in BTC, SOL and ETH (the markets of the manifest). The program refuses a takeover while ANY position of the TAKING portfolio is in an active market with an old price, and a portfolio has 8 places. So:

- A takeover portfolio serves one class: official or user. Only a position of its own class goes into it.
- A trader with both kinds: each position goes to its own class. His own stale market does not stop the takeover of his BTC position, because only the taker needs young prices.
- Dust fills the 8 places of user portfolios only. Then no further user market gets takeovers until a place is free. A position goes to a portfolio that has that market on that side already, if there is one.
- An official portfolio that still holds a user position (from before) is used last, and the health file names it (`holds a position in a user's market`).
- A trader who is broke on one of ours is closed even if a user market of his is paused or has an old price (then that market is wound down).
- What users' markets may use: transactions from a purse of their own (it fills with `LEAN_USER_SHARE` percent of `LEAN_RPC_PER_MIN` a minute, 50 if not set), and requests of their own only while the budget is at least half full, or in one round of four. That is no cap on requests: what is read for them is not counted against ours. Their transactions are sent separately and beside the rounds, so no round waits for them. Below `LEAN_PAYER_CRIT_SOL` nothing is sent for them. Trouble in them is a warning (code 1), never code 2.
- Whose work is it? A takeover: the market's. A closing or a refresh is ours when at least $1 of the loss is on one of our markets, or the trader has nothing elsewhere. A refresh that pays a gain is ours when it is a gain of $1 or more on one of ours that keeps him above his margin. A little BTC in a stranger's portfolio makes nothing ours.
- What the keeper remembers about a trader (what is on its way, the pause after a refusal, since when he is in trouble) is kept apart for each class and each kind of work. A refresh that fails because of a user's market pauses only such refreshes; a takeover of his on a user's market does not hold back one on BTC; a takeover waits for a refresh only when that pays the trader the gain that saves him, once in 150 slots for 15 slots.
- If a trader changed his list of markets after our read, the program refuses (125 for one more, 122 for one less). That costs him one question.
- The limit of $1,000 counts what we hold, what was sent and is not seen yet, and what this round sends, each at the most it can bring. The amount asked for is never open-ended.

What remains possible: a stranger can stop takeovers in OTHER users' markets, and then their broke traders are closed and their buffers pay. A pause of one of our own markets for more than 4 minutes blocks the portfolios that hold it: two official portfolios for each of our markets avoid that. A trader's own losses in a user market count against his BTC position, as the program says. Takeover money can run out in a long fall.

## Markets of tokens without a Pyth feed

Launched on a feed of our own pushers (FeedRelay source type 4). They are user markets in every rule above. What is different:

- **Which are served.** Only if the relay's guardian is the relay root's registrar and its feed belongs to our PushFeed program and one of our pusher sets. The stack manifest names them: `programs.push_feed.id`, `singletons.pushSet` (or a list, `pushSets`), `singletons.relayRegistrar`. Without these three no such market is served.
- **Price.** The keeper cranks towards the feed's limited price, which moves at most 10 % in 150 slots. After a jump the mark is behind for minutes, and that is meant.
- **No purchase behind the price.** Takeovers are judged at the pushers' own price, not at the limited one. While the mark is behind, a position that would lose us money is not taken over; it is closed by a liquidation once its trader is broke. In a crash that empties the market's buffer, and a market with an empty buffer ends at its first broke trader.
- **Silent pushers.** No agreed price for 60 s is a health alarm that names the feed. There is no crank and no takeover until it is back.

## When launched markets are all there is
Set `LEAN_USER_SHARE=90`. What launched markets get in one round follows their share of the requests (`userLane` in `budget.ts`): one place for a takeover and one for a closing for every 10 requests a minute, at least 3 and at most 24, and twice as many traders are asked. One market may use a third of the share in a minute, so a crash on one market leaves the others their part. There is no list and no fixed small number of markets: `LEAN_MAX_MARKETS` is 200, up to 2,000.

Measured with the real programs (`e2e/longtail.test.ts`):
| | 600 requests a minute | 60 (shared gateway) |
|---|---|---|
| a burst of launches, all priced | 60 in 5 s | 30 in 4 s |
| 24 traders with $400 each break in the same minute (95 % down), paid by the buffer for each | $0.37, as for one alone | $20 |
| one breaks while 60 larger ones break on another market | closed after 6 s | 4 s |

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

`npm test` runs the unit tests. The end-to-end tests in `src/lean/rewrite/e2e` run on the program files in `e2e/programs` (percolator-lean#78 at 747ec414 for FeedRelay, RiskController and PushFeed, the others as on devnet since 24 Dec 2026) in LiteSVM, in CI in 10 parts:

    LEAN_REAL_PROGRAMS=1 [SHARD=0/8] [CASE=GIFT,PAUSE] node --import tsx/esm --test src/lean/rewrite/e2e/*.test.ts

`LEAN_ELF_CORE`, `LEAN_ELF_OURS` and `LITESVM_DIR` name other program files. Without any of these the tests are skipped. `WORLDS=40 WORLD_FROM=100 CASE=RANDOM` runs more of the random crowds (`crowds.test.ts`). `SLOT_MS=240` makes the slots as fast as devnet's (default 400).

`e2e/stack-run.ts` runs the installed service through every duty against a stack deployed on a local surfpool; `e2e/stack-pause.ts` pauses two markets while a BTC trader goes under; `e2e/stack-rates.ts` counts its requests with 3 and 6 markets, also through a copy of the RPC gateway (settings in `e2e/stack.ts`).
