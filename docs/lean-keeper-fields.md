# What the rewrite-v1 keeper remembers from one round to the next

Every field of every class in `src/lean/rewrite`, who can change it, and what it decides. `fields.test.ts` fails when a field is missing here or a row names one that does not exist.
"Ours" = the markets of the manifest, "users'" = launched markets. "Stranger" = anybody with a wallet: he can send tokens to a portfolio, trade, crank, launch markets.
Nothing in this table is part of the order of urgent work except the marks and speeds of our markets, and what the chain says about the trader himself (`plan.ts`: `atStake`, `roundsLeft`, `inTime`).

## Can delay or shape urgent work on ours

| field | who can change it | what it decides | what limits it |
|---|---|---|---|
| `Liquidator.speeds` | whoever cranks: a stranger's crank moves the mark as the program allows | rounds left, so the order among those in trouble; never who is in it | the same for all traders of a market; falls back by a fifth in a round |
| `Liquidator.apart`, `Liquidator.turn` | whoever makes the program refuse somebody's takeover in a shared transaction (a gift) | for 60 s he shares transactions only with others who were refused. `turn`: with one shared transaction in a round, which of the two groups has it | his rank and his place alone stay; neither group can take the last transaction of the other |
| `Liquidator.sent`, `Batcher.marks` | our own sends; refusals | the same kind of work on that trader is not sent twice for 8 slots (closing) or 15 (save); users' work and refreshes pause after refusals, 5 s to 10 min | urgent work of ours never pauses after a refusal |
| `Liquidator.saving`, `Liquidator.paid` | who owes a gain, or is owed one | whether he waits up to 15 slots for a gain that saves him, once in 150 slots | only when the refresh really went out; else he is taken over in the same round |
| `Outbox.recs` | our own sends; whether a leader takes them | a victim is left alone while a takeover of him may still land; the portfolio while a new position of it is not seen; more money left out after an error on chain | until its blockhash is dead (60 to 90 s). Filling blocks can bring that about |
| `Outbox.dropped` | our own sends | a read from before the newest forgotten takeover decides nothing | only a node 512 slots behind |
| `Outbox.blockedUntilMs`, `Outbox.journalError` | the disk | no takeover for 180 s after a journal that cannot be read, or while none can be written | an alarm (health code 2) |
| `Outbox.settling` | the node | the question about our takeovers never runs twice at once, separately for ours and users' | time limit of the request |
| `Chain.crowds` | the node, and whoever shares its limit | after a 429 the closings that were not sent yet wait for the next round | |
| `Chain.limit`, `Chain.answers`, `Chain.refusals` | the node, and whoever shares its limit | how many requests a round may ask, so how many takeovers share a transaction | never less than 5 a round; gone after 60 s without a refusal; not less than what the node did answer |
| `Chain.roundMs`, `Chain.left_`, `Chain.count`, `Chain.asked` | our own requests | the same: requests since the last round, left in this one, asked in the last ones | the same |
| `Chain.slack` | the node | how long an answer is waited for, 1 to 3 times 8 s | one quick answer brings it back |
| `Chain.bh`, `Chain.asking` | the node | the blockhash, for 20 s, up to 25 s when no new one is to be had; one question at a time | |
| `Chain.own`, `Bucket.tokens`, `Bucket.atMs` | our own requests, for ours only | shared transactions in a round (2 to 10), what is not urgent, the pace | urgent work never waits for it |
| `Keeper.stats` | the node | `roundMs`: after a round over 5 s fewer places; `rounds`: users' requests in one of four at least | |
| `Keeper.markets`, `Keeper.slots` | the chain | the newest answer about each market; an older one is not used | |
| `Book.rows` | the chain | the newest answer about each portfolio; one with positions is only forgotten when its own read says so | |
| `Keeper.lamports` | everybody who causes work | below `LEAN_PAYER_CRIT_SOL` nothing for users' markets | work for users is limited by `userPurse` |
| `Keeper.foreignMs` | who holds positions in markets that we do not serve | which 60 of those are read in this round: by dollars on ours times the time since the last read | nobody waits for ever |
| `Keeper.gone` | the node | a market that does not show for 2 minutes is dropped; ours come back by themselves | |
| `Keeper.unixSeen`, `Keeper.clockMs` | the chain | the time of the last block, for the age of prices | the program judges it again |
| `Registry.launches`, `Registry.served` | the chain; strangers add launches | which markets are served | ours are always in, first in every read |
| `Registry.cfgs` | the owner of our launcher | the guardian that a relay must have | a launch needs the owner of its own launcher cfg |
| `Prices.behind` | the feed | the pace: a round a second while a mark of ours follows its feed | |
| `Prices.seen`, `Prices.fundMs` | whoever cranks | whether our last crank showed; a crank for funding once a minute | |
| `Prices.feeds` | the feed | the feed's price and age, for users' takeovers | |
| `Prices.readAt`, `Prices.unsure` | our own reads; the feed | a feed that one answer did not bring keeps its price for 10 s, and gets older meanwhile; a feed with too wide a range gets no price, and that is no alarm of ours | |
| `Liquidator.hot`, `Liquidator.waiting` | who is in trouble | the pace; how many requests the next round needs on a crowded node | |

## Decides only work for users' markets, or what is not urgent

| field | who can change it | what it decides |
|---|---|---|
| `Liquidator.front` | who is in trouble on ours | users' work leaves those traders alone |
| `Liquidator.hotUser`, `Prices.behindUser`, `Keeper.heated` | users' markets | the pace while the budget is at least half full, paid by them |
| `Liquidator.refreshed` | our own sends | a loser is refreshed once a minute |
| `Keeper.userPurse`, `Chain.bucket`, `Chain.had` | everything that is sent | what users' markets may use; what is not urgent, once in 10 minutes all the same |
| `Keeper.budgets`, `MarketBudgets.of` | who trades in a user's market | transactions a minute for that one market |
| `Keeper.late` | the node | answers for users' markets that came after their round, used in the next |
| `Keeper.busy`, `Keeper.background` | the node | one scan of each kind, and one lot of users' work, at a time |
| `Keeper.served`, `Keeper.cut`, `Keeper.unseen` | strangers' launches | the markets of this round; what is over the limit; a new one brings the next round soon |
| `Keeper.moved`, `Controllers.soonMs`, `Controllers.scanMs`, `Controllers.stale`, `Controllers.rcs` | our own work; controllers of launched markets | cranks of controllers and records that say too much |
| `Keeper.told`, `Keeper.wake`, `Watch.ids` | whoever posts a price | a crank now instead of in the next round, and the next round at once. By the same rules, budgets and marks as in a round |
| `Book.lastMs`, `Book.ownMs`, `Book.failMs`, `Book.badSinceMs`, `Book.shape`, `Book.changed`, `Book.changedUser`, `Book.soon`, `Book.seen`, `Book.gap` | whoever trades | when all portfolios are listed again. Trades on users' markets do not delay the list for ours, but one list at a time: one under way for users delays ours by at most 20 s |
| `Registry.counts`, `Registry.scanned`, `Registry.lastScanMs`, `Registry.failMs`, `Registry.fails`, `Registry.short` | strangers' launches; the node | when the launcher records are listed again |
| `Payouts.nextMs`, `Payouts.ways`, `Payouts.stuck`, `Payouts.list` | who collects fees | the fees of launched markets, 2 transactions a round at most |

## The launch keeper (`launch.ts`, [lean-keeper-launch.md](lean-keeper-launch.md))

There every market counts the same. Its order of closings uses nothing of this but what the chain says about the trader and his market.

| field | who can change it | what it decides | what limits it |
|---|---|---|---|
| `LaunchKeeper.sent` | our own sends | whose effect is looked for in the next read | gone when a read shows it |
| `LaunchKeeper.asked` | who is below his margin; a refusal | op 22 for him again after 10 slots, from the third time on twice as long, 80 at most, and after 10 again once the price has moved 0.1 % against him; after a refusal in threes, then by himself (the first two times in the next round), and then behind those who were not refused alone | he is closed by Op 12 all the same when he is broke |
| `LaunchKeeper.falls` | a price that falls so far that a buffer would pay | the rounds keep their normal pace | without it they are as slow as the budget needs, 8 s at most |
| `LaunchKeeper.turn` | who has positions in many markets | which markets move after those where a buffer would pay: the 8 largest and those that waited longest in turn (of the tiny ones 6 in a round) | only a crank that was sent uses up the turn, so every one gets it |
| `LaunchKeeper.leases` | who has many empty markets | prices of empty markets that will soon be too old, while less than three quarters of the budget are left: a twentieth of it | those with the longest terms go first, so that many with short ones do not keep the others out |
| `LaunchKeeper.crumbs` | who has many small markets | prices of tiny markets while less than three quarters of the budget are left: a twentieth of it | where a buffer would pay the price moves without it |
| `LaunchKeeper.mute`, `LaunchKeeper.muteMs` | the node | after a failed question nobody asks what became of a transaction for 2 s, then 4 and so on, 30 at most: it is sent again meanwhile, at the same fee | 2 s again after an answer; 30 s at once when the node does not know the question |
| `Winners.marked` | the chain, our own sends | which seats are read in every round until their forced close is filled, and the wish of the owner that it leaves behind | the seat itself says whether it is marked; gone 25 slots after a mark that does not show, and when the position or the market is gone |
| `Winners.turn`, `Winners.busy` | who trades against many pools | which pools get the places that do not go to the largest: those that waited longest; and whether the next round comes at once | only a transaction that was sent uses up the turn |
| `Winners.books` | the pools' accounts | how much each pool lost; read again every 30 s, in every round when the pool is half way to its line; and whether it is another one since the seats were read | |
| `Winners.near` | the books and how far each pool is from its line | pools that are half way to their line, or whose book says that they were: when their book changes the seats are read again, every 10 s at most, because somebody else may have marked one | 150 slots after the last time |
| `Wishes.of`, `Wishes.seen`, `Wishes.since`, `Wishes.lookMs`, `Wishes.readMs`, `Wishes.eyes`, `Wishes.hears`, `Wishes.trusts`, `Wishes.from`, `Watch.seats`, `Watch.bornMs`, `LaunchKeeper.asks` | the owners of seats, for next to nothing each | which closes that owners asked for are filled; whose seat is read next, and when; what health says about those who wait for a read; whether the websocket is believed (a wish that it did not name ends that until it names one); what these reads and the closes of all of them together may use | a list of its own, last in every round: nothing that the pool closes or that is below its margin waits for it. As new with each read of the seat |
| `Wishes.served` | whoever asks for his own close: refused by the program, gone after we sent for him, or sent for three times without any effect | he comes after those who were not served in the last 10 minutes, and alone, so that he spoils nobody's transaction | gone after 10 minutes. He is still served when there is room |
| `Wishes.tried` | the owner of a seat; and a stranger, who can fill his own wish just before our transaction lands, so that it fails for all in it | how often we sent for the wish that is there now: from the first time on he goes alone, after three times he counts as served | gone with the wish |
| `Wishes.open`, `Wishes.ended` | the owners of seats: first closes that could be filled and were not | nothing: health code 1 when one waits for more than 12 s, or ended in the last minute without anybody filling it | |
| `LaunchKeeper.calm` | the owners of seats, while nobody has to be closed | how many transactions a round their own closes may take: half of the budget, as long as the bucket stays three quarters full | with a fall, a winner that is due or less in the bucket only `asks` counts, a twentieth |
| `Prices.held` | how old the pushers' price is | the mark of this market waits (since when: after a minute that is code 2), and that is no work that nobody did | looked at anew in every round |
| `LaunchKeeper.blindMs` | our pushers, or how we see the chain | nothing: health code 2 after 10 s | one market of size with a young price ends it |
| `LaunchKeeper.unread` | the node: accounts that this round needs and no answer has | nothing: health code 2 when one is missing for 12 s | made anew in every round |
| `LaunchKeeper.shut` | the pool's program; an old price | op 22 is not sent to a pool for 3 s after an old price, 10 minutes when its program does not know it | Op 12 goes on |
| `LaunchKeeper.seats`, `Seats.of`, `Seats.asked` | the chain | which seat a portfolio sits in; asked once for each owner of the portfolio, those never asked first, after 60 s again when there was none | |
| `LaunchKeeper.markets`, `LaunchKeeper.slots`, `LaunchKeeper.gone`, `LaunchKeeper.served`, `LaunchKeeper.over` | the chain, launches | the newest answer about each market; one that does not show for 2 minutes is dropped. `over`: the markets above `LEAN_MAX_MARKETS`, the least important ones, an alarm | |
| `LaunchKeeper.late`, `LaunchKeeper.none`, `LaunchKeeper.told` | the node; whoever posts a price | the block of an answer that does not know an account, until the end of the round; answers that came after their round, used in the next; prices told in the last 50 ms, whose cranks go out together | |
| `LaunchKeeper.hot`, `LaunchKeeper.fresh` | who has to be closed; launches | the pace | the budget |
| `LaunchKeeper.ice` | the chain: a side whose units are worth no contract | since when a market refuses every order; an alarm after 12 s | gone when Op 13 has cleared them |
| `LaunchKeeper.looks`, `LaunchKeeper.lateLooks` | who can make a round long; the node | the bank in which each pool past its stop was seen last, and when; and which looks came more than 25 slots after the one before | which ten of these pools are in the first request: those seen longest ago; and health: code 2, also while no look comes at all; gone when the pool is well, after a minute |
| `LaunchKeeper.guard` | only our own closes, and rounds while a pool is past its stop or a seat under its line | how many of these still go out when the budget is gone or the nodes refuse: a quarter of the budget, kept for them | nothing else takes from it, a refusal does not empty it; it fills up by the clock |
| `LaunchKeeper.denied` | the node, when it says that an account does not exist | nothing by itself: the bank of the first such answer. When his market, read in that bank or later, still counts his contracts, he stays in the book, is closed like the others, and after 12 s health says code 2 | gone with the first answer that has him, or when the book forgets him |
| `LaunchKeeper.lookMs` | who launches markets | which of the empty markets without a pool are read in this round: 48 to 144 of them, those read longest ago first | markets with positions or a pool, and new ones, are in every round |
| `Controllers.pools` | the chain | markets whose pool was seen are read in every round, and served before others without one when there are more than `LEAN_MAX_MARKETS` | a pool can not go away |
| `Chain.fees`, `Fees.of`, `Fees.lost` | who pays more for a place in the block; the network | what our transactions for a market offer as priority fee: four times as much after a loss, a quarter after a minute without one | `LEAN_FEE_MAX`; only what lands is paid |
| `Chain.unsure` | our own sends; the network | transactions without an effect: in the next round the node is asked once whether they landed | 1,000 at most, emptied in every round |
| `Winners.filled` | the chain | who was closed is not marked again before his portfolio was read anew | gone with that read |
| `Winners.wideAt` | who has seats on both sides of a pool | op 22 waits for op 23 where the pool would take a place over | 10 slots after the last pair that was closed (the open contracts fell by a hundredth), counted from the first op 23 that was sent there; 60 in all, and a pool that is well for a moment does not start again from 0 |
| `Prices.stuck` | who can make a token fall by 99 % | a mark of so few atoms that no step is possible: no crank is sent there, health says it (code 1) | looked at anew in every round |
| `Winners.pools` | the pools' records | which market a marked seat belongs to: its losers are settled first | made anew in every round |
| `LaunchKeeper.known` | our nodes | an older answer about a price account, a pool, a seat or a config never takes the place of a newer one | portfolios and markets have the same rule of their own; gone after 10 minutes without a read |
| `Chain.slotMs`, `Chain.odd`, `Chain.votes`, `Chain.resets`, `LaunchKeeper.resets` | a broken node; another cluster behind the same gateway | an answer from a slot that can not be there yet is not used. It is believed when for 2 s nearly half of the last answers (12 s, at least 60) say so, or all; when most of 10 s are far below the newest slot, that one is given up, and what was remembered by it with it | a node that answers seldom changes nothing |
| `Chain.patient`, `Chain.doubt` | how late the node shows what landed | for each market after how many slots a transaction counts as lost (8, at most 40), and which of those are asked for once more: when all that raised a fee landed after all, it is the first one again | 8 again after 10 minutes |
| `Fees.last` | our own price updates | the fee rises when two in a row were lost, or three of the last ten | closings: with every loss |
| `Chain.askedMs`, `Chain.once` | the node | an open question for a blockhash is waited for 1.5 s, then the old one serves; when there is none any more a new question goes out, up to three times | 25 s at most |
| `Payouts.ended` | a market that has ended | it stays served until its fees are paid out | 10 minutes at most |
| `LaunchKeeper.closedDex` | nobody: it is fixed when the dex is made | a warning in the log and health when the dex is open | |
| `LaunchKeeper.lamports` | everybody who causes work | below `LEAN_PAYER_CRIT_SOL` only prices of markets with positions, and closings | |
| `LaunchKeeper.unix`, `LaunchKeeper.clockMs` | the chain | the time of the last block, for the age of prices | |
| `LaunchKeeper.refreshMs` | our own sends | a loser is refreshed once a minute | |
| `LaunchKeeper.flights` | the node | sends whose answer takes longer than a second go on beside the next rounds | each has its own time limit, 3 or 8 s |
| `LaunchKeeper.busy`, `LaunchKeeper.wake` | the node; whoever posts a price | one scan of each kind at a time; the next round at once | |

Only for the log and health: `LaunchKeeper.drains`, `Drains.had` (the most of each buffer in each minute of the last hour), `Drains.bare`, `Drains.falling`, `Drains.unlocked`, `Winners.stats`, `Winners.over`, `Wishes.stats`, `LaunchKeeper.stats`, `LaunchKeeper.waits`, `LaunchKeeper.undone`, `Undone.since`, `Undone.last` (what is due, and since when; the last read), `LaunchKeeper.dumb` (markets that get no price now: nothing is due there), `Chain.failed` (what the node said since it last took a transaction), `LaunchKeeper.said`, `LaunchKeeper.alarms`. Its parts: `LaunchKeeper.chain`, `LaunchKeeper.registry`, `LaunchKeeper.book`, `LaunchKeeper.cranks`, `LaunchKeeper.closer`, `LaunchKeeper.work`, `LaunchKeeper.prices`, `LaunchKeeper.controllers`, `LaunchKeeper.payouts`, `LaunchKeeper.winners`, `LaunchKeeper.wishes`, `LaunchKeeper.budgets`, `LaunchKeeper.watch`, `LaunchKeeper.now`.

## Only for the log and the health file

`Liquidator.stats`, `Liquidator.risk` (since when each is in trouble; also: read again in the next round, and after 30 s without anything to do no faster rounds for him), `Liquidator.alarms`, `Liquidator.userAlarms`, `Liquidator.said`, `Prices.alarms`, `Batcher.stats`, `Outbox.stats`, `Controllers.stats`, `Payouts.stats`, `Registry.stats`, `Watch.stats`, `Chain.calls`, `Chain.recent`.

## Fixed at the start, or only a number that goes up

`Liquidator.their`, `Liquidator.manifest`, `Liquidator.mine`, `Keeper.takers`, `Keeper.now`, `Keeper.o`, `Registry.VERSION`, `Chain.nonce` (no two transactions have the same bytes), `Chain.slot` (newest bank seen).
Parts of the keeper: `Keeper.chain`, `Keeper.registry`, `Keeper.book`, `Keeper.batch`, `Keeper.work`, `Keeper.prices`, `Keeper.liquidator`, `Keeper.outbox`, `Keeper.controllers`, `Keeper.payouts`, `Keeper.watch`.
