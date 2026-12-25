# Keeper for the rewritten Core (coreRules "rewrite-v1")

`src/lean-keeper.ts` starts the code in `src/lean/rewrite` when the stack manifest says `coreRules: "rewrite-v1"`. Any other manifest gets the older keeper, unchanged.
One process does everything. It needs no market list: launched markets are found on chain.

## What each duty is now

| duty | rule |
|---|---|
| Find markets | The launcher cfg's `marketCount` is part of the read of every round. When it grows, the launcher records are scanned at once; a full scan every 5 minutes finds what was missed. A market is served only with one of our launcher cfgs, our dex, FeedRelay mode 1 and the protocol owner as guardian. |
| Price crank | Positions open: when the feed is 10 bps away, once a minute for funding, and before the price is too old. Empty: 25 bps, and before it is too old. One crank moves the mark by at most `maxMoveBps` (6), so a large move takes many. Funding is index units, computed by the program. |
| Refresh (Op 10) | A portfolio is refreshed with all its markets, in ascending order. Those with a loss come first, because a gain is paid whole or not at all from what losers paid in. A trader in trouble who is owed a gain that would save him waits up to 40 slots for it, once in 150 slots, and not when he has 40 slots or less left. The losers and he are refreshed in the same transaction as far as they fit. Somebody who is above his margins only because a gain that no refresh has booked pays his loss on another market is refreshed when the price could take that gain away within 60 slots: without it he is broke at once, though his other positions have money. |
| Takeover (Op 15) | A position below its maintenance margin goes to one of our portfolios at the mark. The program gives only what is needed at that price, so a long fall takes several. He is taken over when 5 % of his margin is missing (3.3 % while there is no crowd), after 20 slots, when he has 40 slots or less left, or at once when no portfolio of ours has that side yet: nobody else can be taken over there until the first one has landed. When less is missing he is served as well, but only in places that nobody else needs: in transactions that are not full, and in more of them while over half of the budget is saved up. A node that refuses requests gets as few transactions as possible: they are filled up, and none is opened for those who miss little. All his positions that are short go in one transaction, and up to 16 traders share one. |
| Liquidation (Op 12) | Only when the trader owes more than he has free; the program refuses anybody else (116). |
| Dead positions (Op 13), resolve (Op 16), claims (Op 17) | When the budget has room. A market is resolved only when its pool covers every gain; otherwise a person decides (alarm). |
| Wiped-out side | A side with units but no contracts (after a takeover or a liquidation): the program refuses every new position on it. Everybody on it, the pool too, is refreshed and cleared (Op 10 + 13) from the next round on, 24 portfolios in each, whatever the budget says. |
| Paused market (guardian, FeedRelay `SetHalt`) | Seen within 10 s, however many markets were launched (user markets: five in each read in turn, so within a minute with up to about 50 of them). No crank, no takeover and no liquidation there; everything else goes on. The end is seen within 5 s. |
| Wind-down (Op 14) | Never for a market of the manifest. When the old price of a user's market (served or not) blocks the closing of a trader who is broke on one of ours, it is wound down in the same transaction; anybody else could do that too. |
| RiskController | `Crank` every 2 minutes with positions (15 empty), `SyncRec` for the records that differ (a scan every 5 minutes, and half a minute after a clearing, takeover or liquidation). |

A liquidation whose debt is not covered by the market's buffer makes the program wind the market down. A market with an empty buffer therefore ends with its first broke trader: put money into the buffer.

## Safety

- A trader who can still pay is never closed. The keeper simulates with the vendored client and the program judges again.
- A transaction that the chain does not know after the usual time and three slots is planned again at once. When others of ours landed meanwhile, those in it travel with half as many until something of theirs lands. After two such losses in 150 slots those who have only our markets travel by themselves: whoever launched a market can keep its account from being written. When two in a row are lost for a market, or three of its last ten, the next ones for it (takeovers, closings, refreshes, prices) offer four times the priority fee, up to `LEAN_FEE_MAX`, and a quarter of it after each minute without a loss. So somebody who fills up what a market can take in a block has to pay more than that. Only what lands is paid. The health file names the markets. Not tried on a cluster with full blocks.
- Two takeovers for one need do no harm: at the moment it lands the program gives only what the trader lacks then, and refuses the second one (116) when he lacks nothing. So there is no journal, and a restart or a second keeper needs no agreement. What does add up is what we hold on a user's market: there everything counts that may still land.
- Our markets and users' markets are kept apart, see below.
- Every market is a stranger's. Errors are kept per market; a failing crank gets its own transaction and longer pauses; an empty market has a budget of 12 transactions a minute; at most 200 markets are served. On a user's market we hold at most $1,000 (setting), all portfolios together, and never buy at a mark that is further from the feed than the fee pays, or where the relay accepts too little (feed age under 30 s, confidence under 50 bps).
- One request budget for the whole keeper. Prices of markets with positions, takeovers and liquidations never wait for it; everything else does, but nothing for ever.

## Many at once

One round: read (one request) -> decide -> hand over, without waiting. What it did shows in the accounts of the next reads; only for what they leave open the chain is asked, one request for all (`flights.ts`).

**A new market in one of our portfolios.** The program wants the list of all markets of a portfolio, so nothing else may be on its way into it when it gets a new one. When all are in use, some take nothing more until what is on its way there has shown, and then get all the new markets that are asked for at once. At most half of them; whoever has 40 slots or less left is served all the same; whoever was refused a moment ago cannot ask for it. Whoever gets only a part of what he needs asks for the rest.

**Both sides stay open.** The program does not let a portfolio take a long and a short on one market. So on our own markets the last portfolio that can still take one side of a market never opens a place for the other side: not in this round, not beside what is on its way. Without that a few crumbs of a stranger, or an ordinary move in one direction, leave all portfolios on one side, and after the turn nobody on the other side can be taken over (`takers.test.ts`, `e2e/outsiders.test.ts` ONE_SIDE, EACH). The last empty portfolio stays empty as long as another one can take him: with two portfolios one gets what the move brings, the other one the opposite sides, and the positions of one trader do not end up in two. The exceptions: those that have the wanted side have no money left for him, or hold a position whose price is too old, so that they can take nobody. One without money for his position is left out of the choice while another one with money could take him, so that he waits for that one and it is kept clear for him. When a side has no portfolio any more, or none with $100 free, the health file says so: add one. (When most of our money is used up a crumb on the other side can still get the last portfolio with money for its side.) With a single portfolio only one side of each market can be served.

**A trader with several positions** gets first what is nearest to broke, that is where the largest part of the margin is missing. When no portfolio can take all of them the one goes that covers most of that. A small position that always stood behind a large one of the same trader went broke.

**One transaction for many** (`pack.ts`). 16 traders with one market fit into one, 5 with three markets that all fall, one with seven. A takeover covers what is missing on its own position only, so a trader gets one for each position that is short, with a refresh between them (the program refuses the second one otherwise). Every transaction is run through the program's arithmetic as a whole before it is sent, and by the node once more: one request each. When the program refuses one trader it names him; he is left out and the rest goes again at once, at most 3 requests one after the other. When the node needed more than a second for its no, and over half of the budget is saved up, the rest goes on in two halves at the same time (at most 7 requests in all): with a node that answers after 1.5 s and six traders who are refused every time, the seventh waits 6 s instead of 15.

**Who comes first** (`schedule.ts`). Each trader has a time after which the buffers begin to pay (`slotsLeft`: all his markets go against him as fast as the program allows) and a weight (`weightOf`: what the buffers of our markets pay for him if the price goes on another 10 %).

- While all can be served in their time, they all are, and none of this matters.
- Otherwise the program chooses who can be saved: one after the other, the largest weight for its share of a transaction first; and once more the largest weight first. The answer that saves more holds.
- Of those, whoever has less than 80 slots left goes first, and among them who loses most by waiting one more round. A trader can go under within 167 slots of reaching his margin at the earliest, so 80 leave time for several tries.
- Then those who cannot be saved in time. Then the others, who all have time: by what each has lost by waiting so far, for his share of a transaction, and much more after 20 slots without a turn. So among those who have time a large one is served more often than a small one. That cannot make a small one late: below 80 slots he goes first, whatever their sizes.
- A new transaction is opened by whoever comes first in this order.

**How much** (`Keeper.most`). A round has as many transactions as the request budget earned since the last one, less its reads and prices, and an eighth of what is saved up; at least one, and at most 12 or what the budget has in a second (nodes count by the second), 200 at the most. What users' markets cost counts, too; only our own traders who have to be served in this round go beyond it. Up to one minute of the budget is saved up, so the first minute of a crash may use twice the budget. With more work than that rounds are longer (6 requests each, up to 4 s), so that the reads cost less of it.

**Who makes others fail.** Anybody can change his own account, or pay into somebody else's, just before a transaction lands; then all of it fails. That never changes his place in the order, only with whom he travels:

- Other markets than we read (122, 125): from now on he shares only with others like him, 4 together, then 2, then alone. A landing takes one step back, once he has caused no refusal for 150 slots.
- Well again (116) or broke by now: the first time it means nothing, then the same. When his next read shows a smaller position, somebody served him before us, and the refusal is struck off. The position that was called healthy stays out of his next transaction, or his other positions would never be served while somebody fills up that one each time just before us; it is tried alone in every second one, for 150 slots or until it has landed.
- When three traders or more were refused in this way within 150 slots, it counts on an account that was read long before, too, and only those of like weight (16 times at most) travel together: with $2 nobody can hold back somebody with $1,000. After a refusal on a crowded node that has nothing in store the rest waits for the next round, or it would take the place of the next read.
- Nobody waits for a portfolio of ours only because a transaction with such traders alone has no answer yet.
- Transactions with such traders get at most half of a round while others wait, and choose their takeover portfolio after the others. Among them they take turns: whoever had the last one, refused or landed, goes last.
- Those who failed on chain because of somebody else: at most half as many together as were in it (16, 8, 4, 2, 1), until one lands. A failure counts as well when we hear of it after the transaction was given up. While anybody makes transactions fail, the chain is asked about those on their way by the clock, not one round later.
- A plan on an account that was read more than 4 slots before is our own mistake, and so is our own portfolio that changed or has too little money. Nobody is blamed for it, unless it happens all the time (see above).
- Traders whose need may be over three price steps on or back travel apart from the others, 4 at most.

**Not seen** after 3 usual landing times (10 to 40 slots, sooner for whoever has little time left): planned again. On a user's market only after the chain was asked, because there its dollars count until the chain's word is final. The chain is still asked about what was given up: if it landed, landing takes longer than we thought.

**No answer.** A transaction without an answer after 3 s counts as sent. A refusal that comes later is still heard. When it never comes, the transaction is not seen and others have landed meanwhile, those in it travel with half as many. A blockhash that is still good is used when a new one takes more than 1.5 s. Cranks and other work beside the rounds have four lanes: one request that hangs holds up only what it carries.

**Lists.** Some nodes leave accounts out of a list of portfolios without saying so. Nobody with a place in a market is forgotten because a list does not name him, only when his own read says that he is gone. When the book has fewer units of a market than the market itself, somebody is missing whom the keeper does not know: the list is asked for again after 8 and then every 10 s (markets of users only: 8, 16, 32, then every 60 s), and after three such lists the health file names the market.

The first request of a round has everything that our markets need and is asked twice when it fails or takes longer than 1.5 s, and a third time 3 s after the second when that one gets no answer (never after a 429). Any other request may fail or come late: the round goes on, and what comes late is used in the next one.

What stays possible: above the limit in "Size and cost" the lightest traders are lost. Traders with $1,000 each who pay into their own accounts at the right moment every time cost one request each time: on a node that answers 2 requests a second, 60 of them among 260 are enough to get honest ones closed (ten are not). A trader whose money is all in a large position can be broke on a small one the moment he is first in trouble. Whoever holds both sides of a market in two portfolios pays little for a position, so somebody with money can fill the queue, and is served by the same rule as everybody. Another liquidator who sees each of our transactions and takes one trader of it first every time stops all of ours: then only his takeovers count. At most 40 traders a round have their unpaid gains looked at; in a larger crowd somebody whose gain would have saved him may be taken over. One of our own takeover portfolios below its margin is an alarm (add money to it), and until then another one of ours takes over from it as from anybody; the only one of its class is closed when it is broke.

## Two classes of markets

Anybody can launch a market, stop its price, or leave dust positions in it. None of that may change what the keeper does in BTC, SOL and ETH (the markets of the manifest). The program refuses a takeover while ANY position of the TAKING portfolio is in an active market with an old price, and a portfolio has 8 places. So:

- A takeover portfolio serves one class: official or user. Only a position of its own class goes into it.
- A trader with both kinds: each position goes to its own class. His own stale market does not stop the takeover of his BTC position, because only the taker needs young prices.
- Dust fills the 8 places of user portfolios only. Then no further user market gets takeovers until a place is free. A position goes to a portfolio that has that market on that side already, if there is one.
- An official portfolio that still holds a user position (from before) is used last, and the health file names it (`holds a position in a user's market`).
- A trader who is broke on one of ours is closed even if a user market of his is paused or has an old price (then that market is wound down).
- Whoever is in trouble on ours and on a user's market is served on ours first. When something was refused for him on ours meanwhile, or nothing can be done for him there, his position on the user's market waits for that 40 slots at most, then it goes out with the others: a rival, or his own second account, could otherwise have every takeover on ours refused and keep us from the other one until he is broke. Whoever only stands in the queue goes on waiting; two places for him would cost others theirs.
- What users' markets may use: one transaction in eight of a round in any case (saved up when a round has fewer), and up to half of what ours can put off without being late. They are paid from a purse of their own (it fills with `LEAN_USER_SHARE` percent of `LEAN_RPC_PER_MIN` a minute, 50 if not set). Requests that only read for them are made while the budget is at least half full, or in one round of four; they are not counted against ours. Below `LEAN_PAYER_CRIT_SOL` nothing is sent for them. Trouble in them is a warning (code 1), never code 2.
- Whose work is it? A takeover: the market's. A closing or a refresh is ours when at least $1 of the loss is on one of our markets, or the trader has nothing elsewhere. A refresh that pays a gain is ours when it is a gain of $1 or more on one of ours that keeps him above his margin. A little BTC in a stranger's portfolio makes nothing ours.
- What the keeper remembers about a trader (what is on its way, whether he made transactions fail, since when he waits for a gain) is kept apart for each class. A takeover on a user's market that is refused or on its way does not hold back one on BTC.
- The limit of $1,000 counts what we hold, what was sent and may still land (300 slots), and what this round sends, each at the most it can bring. The amount asked for is never open-ended. What is on its way is never more than half of the room, and an eighth in the first 300 slots after a start: a keeper that was just started, or a second one, does not know what the other has sent.
- A market gets one place for each side: a second one only when the portfolio that holds it has no money. The fuller our places for users' markets are, the more a position has to be worth to get a new one: $1 when a quarter is taken, $16 at half, $80 at three quarters, about $190 for the last one.
- One portfolio has 8 places. With more users' markets (counted by side) than places the rest get no takeovers and are only closed when broke (`no free place` in the log): one portfolio for every 8 of them.

What remains possible: a stranger can stop takeovers in OTHER users' markets, and then their broke traders are closed and their buffers pay. A pause of one of our own markets for more than 4 minutes blocks the portfolios that hold it: two official portfolios for each of our markets avoid that. A trader's own losses in a user market count against his BTC position, as the program says. Takeover money can run out in a long fall.

## Markets of tokens without a Pyth feed

Launched on a feed of our own pushers (FeedRelay source type 4). They are user markets in every rule above. What is different:

- **Which are served.** Only if the relay's guardian is the relay root's registrar and its feed belongs to our PushFeed program and one of our pusher sets. The stack manifest names them: `programs.push_feed.id`, `singletons.pushSet` (or a list, `pushSets`), `singletons.relayRegistrar`. Without these three no such market is served.
- **Price.** The keeper cranks towards the feed's limited price, which moves at most 10 % in 150 slots. After a jump the mark is behind for minutes, and that is meant.
- **No purchase behind the price.** Takeovers are judged at the pushers' own price, not at the limited one. While the mark is behind, a position that would lose us money is not taken over; it is closed by a liquidation once its trader is broke. In a crash that empties the market's buffer, and a market with an empty buffer ends at its first broke trader.
- **Silent pushers.** No agreed price for 60 s is a health alarm that names the feed. There is no crank and no takeover until it is back.

## When launched markets are all there is
Set `LEAN_USER_SHARE=90`. The purse of launched markets is their share of the requests; our own markets have no work then, so all of a round is theirs. One market may use a third of the share in a minute, so a crash on one market leaves the others their part. It may use more when a round has transactions left that nobody else needs, until the purse is half empty. There is no list and no fixed small number of markets: `LEAN_MAX_MARKETS` is 200, up to 2,000.

Measured with the real programs (`e2e/longtail.test.ts`):
| | 600 requests a minute | 60 (shared gateway) |
|---|---|---|
| a burst of launches, all priced | 60 in 5 s | 30 in 4 s |
| 24 traders with $400 each break in the same minute (95 % down), paid by the buffer for each | $0.37, as for one alone | $20 |
| one breaks while 60 larger ones break on another market | closed after 6 s | 4 s |

## Size and cost (measured on the real programs)

One transaction (1,232 bytes): 16 takeovers of traders with one market, 5 of traders with three that all fall; 24 closings; 24 refreshes. A takeover costs about 10,000 CU.

How many traders can cross their margin in the same second and all be saved, when the price falls as fast as the program allows (a stranger moves it in every slot, 240 ms slots, 14 %, `e2e/many.test.ts`):

| requests a minute | with one market each | with BTC, ETH and SOL each |
|---|---|---|
| 120 (also on a node that refuses everything above that) | 320 | 100 |
| 60 (the setting if `LEAN_RPC_PER_MIN` is not given) | about half | about half |

The old keeper: about 7. Above that the health file says `more traders in trouble than this request budget can serve in time`.
What it needs besides: money. A trader with 11.3 % margin whose market falls 14 % sells nearly his whole position to us, and we need 10 % of what we take, and the loss of the fall after that.
Requests per minute when nothing happens: 12 with no launched market, 15 with 10 and 20 with 50 empty ones; 26 and 38 when all have positions. A price that is far behind costs about 2 requests per step.

## Service

`scripts/lean-rewrite.sh` (settings in its head and in `src/lean/rewrite/config.ts`). It writes `run/health-keeper.json` (code 0 well, 1 look, 2 not working) and `logs/keeper.log`, and restarts a keeper that ended or hangs.
Takeover portfolios: `scripts/lean-rewrite-portfolio.ts` opens them for the keeper key and prints their lines for `LIQ_PORTFOLIO_FILE`:

    <address>          serves the markets of the manifest (as before)
    <address> user     serves users' markets (`--user`)

No `user` line = no takeovers in users' markets, only broke traders are closed there. Any other word stops the start. A version before this one does not start with a `user` line in the file.

## Tests

`npm test` runs the unit tests. The end-to-end tests in `src/lean/rewrite/e2e` run on the program files in `e2e/programs` (percolator-lean#78 at 747ec414 for FeedRelay, RiskController and PushFeed, the others as on devnet since 24 Dec 2026) in LiteSVM, in CI in 10 parts:

    LEAN_REAL_PROGRAMS=1 [SHARD=0/8] [CASE=GIFT,PAUSE] node --import tsx/esm --test src/lean/rewrite/e2e/*.test.ts

`LEAN_ELF_CORE`, `LEAN_ELF_OURS` and `LITESVM_DIR` name other program files. Without any of these the tests are skipped. `WORLDS=40 WORLD_FROM=100 CASE=RANDOM` runs more of the random crowds (`crowds.test.ts`). `SLOT_MS=240` makes the slots as fast as devnet's (default 400): `e2e/many.test.ts` is meant for that, and it is what the numbers above come from.

`e2e/stack-run.ts` runs the installed service through every duty against a stack deployed on a local surfpool; `e2e/stack-pause.ts` pauses two markets while a BTC trader goes under; `e2e/stack-rates.ts` counts its requests with 3 and 6 markets, also through a copy of the RPC gateway (settings in `e2e/stack.ts`).
