# What the rewrite-v1 keeper remembers from one round to the next

Every field of every class in `src/lean/rewrite`, who can change it, and what it decides. `fields.test.ts` fails when a field is missing here or a row names one that does not exist.
"Ours" = the markets of the manifest, "users'" = launched markets. "Stranger" = anybody with a wallet: he can send tokens to a portfolio, trade, crank, launch markets.
The order of urgent work (`schedule.ts`) is made of what the chain says about the trader himself (`plan.ts`: `weightOf`, `slotsLeft`) and of the number of transactions and the length of a round. Nothing that was refused or lost is part of it.

## Can delay or shape urgent work on ours

| field | who can change it | what it decides | what limits it |
|---|---|---|---|
| `Flights.list` | our own sends; whether a leader takes them | a trader with something under way is left alone on that class of market; what is on its way into a portfolio of ours; what may still arrive on a user's market | until the accounts show it, or 10 to 40 slots, then he is planned again |
| `Flights.marks` | whoever makes a transaction fail | how many he travels with: 4, 2, alone; for those who failed because of others 16, 8, 4, 2, 1. Marked ones get half of a round at most while others wait | by class of market; one landing takes a step back; gone after 300 slots. Never his place in the order |
| `Flights.faults` | whoever makes a transaction fail | three different traders refused: from then on the first refusal counts, and only those of like weight travel together | 150 slots after each one's last refusal. Never anybody's place in the order |
| `Flights.pieces` | whoever serves one of his positions just before us (a rival, or he himself) | his other positions go without it, and it is tried alone in every second transaction | 150 slots after the last such refusal, or until it has landed |
| `Flights.served`, `Flights.changed` | our own landings; refusals | an account from before it is not acted on, it is read first in the next round | 25 slots; `changed` by class of market |
| `Flights.lostMixed` | whoever keeps the account of a user's market from being written; the network | two lost transactions with traders of both kinds: those who have only our markets travel by themselves | 150 slots |
| `Flights.lag` | the leaders, the node | after how many slots something is "not seen". One that was given up and landed after all raises it | 10 to 40 slots |
| `Flights.lastLanded` | the node, whoever keeps an account from being written | whether others of ours landed while one was lost: then those in it travel with half as many, until something of theirs lands | |
| `Flights.poor` | prices | 10 % instead of 3 % of a portfolio's money is left out of the plans after it was not enough | 300 slots |
| `Flights.asking`, `Liquidator.beside` | the node | one question about what is open at a time; what runs beside the rounds, waited for only at the end | time limit of the request |
| `Liquidator.vain` | who has unpaid gains | he was found to need more than his gains: not worked out again, he is taken over | 25 slots |
| `Liquidator.waits` | who owes a gain, or is owed one | whether he waits for the gain that saves him | 40 slots, once in 150, never with 40 slots or less left |
| `Liquidator.next` | who is in trouble | who was left over in the last round and is read first in this one | whoever was not read for 25 slots comes in too |
| `Liquidator.turn` | whoever makes a transaction fail | with one transaction in a round: every other one for those who made some fail | only while both kinds wait |
| `Liquidator.crowd`, `Keeper.meanSlots`, `Keeper.actSlot` | who is in trouble | rounds of 6 requests, 4 s at most, when there is more work than transactions; how long a round is in the plan | 1 to 50 slots |
| `Keeper.failures` | the node | rounds in a row that failed: the next one comes sooner than usual, twice as late after each | the usual pause |
| `Keeper.actMs`, `Chain.mean` | our own requests | what the budget has earned since the last round, and what a round usually asks | 10 s |
| `Liquidator.flights`, `Liquidator.tidy` | | the two parts, see their own fields | |
| `Batcher.marks` | refusals | work that is not urgent, and cranks, pause after refusals, 5 s to 10 min | urgent work is not sent through it |
| `Loads.list`, `Loads.done`, `Loads.planned`, `Loads.opening`, `Loads.places`, `Loads.env`, `Loads.tries`, `Loads.started`, `Loads.over`, `Pack.head`, `Pack.headCu`, `Pack.parts`, `TakeBatch.taker`, `TakeBatch.opens`, `TakeBatch.why` | | the transactions of one round while they are filled | gone with the round. 4,000 tries and 250 ms for each part of the work |
| `Chain.crowds` | the node, and whoever shares its limit | (launch keeper) after a 429 the closings that were not sent yet wait for the next round | |
| `Chain.limit`, `Chain.answers`, `Chain.refusals` | the node, and whoever shares its limit | how many requests a round may ask, so how many takeovers share a transaction | never less than 5 a round; gone after 60 s without a refusal; not less than what the node did answer |
| `Chain.roundMs`, `Chain.left_`, `Chain.count` | our own requests | the same: requests since the last round, left in this one, asked in the last ones | the same |
| `Chain.slack` | the node | how long an answer is waited for, 1 to 3 times 8 s | one quick answer brings it back |
| `Chain.bh`, `Chain.asking`, `Chain.askedMs` | the node | the blockhash, for 20 s; up to 45 s it serves when the new one takes more than 1.5 s; one question at a time | |
| `Chain.slotMs`, `Chain.leaps` | the node | an answer from a bank more than 1,000 slots ahead of the clock is not used | the third in a row is believed |
| `Chain.pace`, `Chain.tightMs` | the node | transactions of the next round: what the node itself has in store, for 10 minutes after a 429 | never less than one a round |
| `Chain.own`, `Bucket.tokens`, `Bucket.atMs` | our own requests, for ours only | shared transactions in a round (2 to 10), what is not urgent, the pace | urgent work never waits for it |
| `Keeper.stats` | the node | `rounds`: users' requests in one of four at least | |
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
| `Prices.asked`, `Prices.helped`, `Prices.tried`, `Prices.scarce` | whoever cranks | a mark that somebody else moved in the last two slots is not cranked by us; tried out once in 100 slots while requests are scarce | a mark that is three slots old is cranked, whatever was seen before |
| `Prices.feeds` | the feed | the feed's price and age, for users' takeovers | |
| `Liquidator.hot`, `Liquidator.waiting` | who is in trouble | the pace; how many requests the next round needs on a crowded node | |

## Decides only work for users' markets, or what is not urgent

| field | who can change it | what it decides |
|---|---|---|
| `Liquidator.owed` | our own work | what users' markets have saved up of their one transaction in eight |
| `Liquidator.moneyOf` | prices | what our portfolios have free after their own losses | worked out in every round |
| `Liquidator.start`, `Flights.gone` | a restart; what was given up on its way | dollars that may still arrive on a user's market: nothing more is bought there for them until the chain's word is final (it is asked every 32 slots) or their blockhash is dead (300 slots), and only an eighth of the room is used just after a start |
| `Tidy.refreshed` | our own sends | a loser is refreshed for somebody else's gain once a minute |
| `Tidy.sent` | our own sends | the same work is not sent twice while its effect is not seen |
| `Liquidator.front` | who is in trouble on ours | users' work leaves those traders alone, one round; not longer than 40 slots for whoever is refused on ours |
| `Liquidator.aside` | who lacks margin on a user's market, since when, or when something for him landed there last | after 40 slots he no longer waits for ours, if something was refused for him there or nothing can be done; as long as he lacks it |
| `Liquidator.clear`, `Liquidator.asks` | who needs a place in a new market while all our portfolios are in use | which portfolios take nothing more until what is on its way there has shown; one round; whoever is refused again and again does not count, at most half of a class |
| `Liquidator.hotUser`, `Prices.behindUser`, `Keeper.heated` | users' markets | the pace while the budget is at least half full, paid by them |
| `Keeper.userPurse`, `Chain.bucket`, `Chain.had` | everything that is sent | what users' markets may use; what is not urgent, once in 10 minutes all the same |
| `Keeper.budgets`, `MarketBudgets.of` | who trades in a user's market | transactions a minute for that one market |
| `Keeper.late` | the node | answers for users' markets that came after their round, used in the next |
| `Keeper.busy`, `Keeper.background` | the node | one scan of each kind, and one lot of users' work, at a time |
| `Keeper.served`, `Keeper.over`, `Keeper.unseen` | strangers' launches | the markets of this round; those over the limit, a warning that says how many have positions; a new one brings the next round soon |
| `Keeper.moved`, `Controllers.soonMs`, `Controllers.scanMs`, `Controllers.stale`, `Controllers.rcs` | our own work; controllers of launched markets | cranks of controllers and records that say too much |
| `Keeper.told`, `Keeper.wake`, `Watch.ids` | whoever posts a price | a crank now instead of in the next round, and the next round at once. By the same rules, budgets and marks as in a round |
| `Book.lastMs`, `Book.ownMs`, `Book.failMs`, `Book.badSinceMs`, `Book.shape`, `Book.changed`, `Book.changedUser`, `Book.soon`, `Book.seen`, `Book.gap`, `Book.lists` | whoever trades | when all portfolios are listed again. Trades on users' markets do not delay the list for ours, but one list at a time: one under way for users delays ours by at most 20 s |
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
| `LaunchKeeper.crumbs` | who has many small markets | prices of tiny markets while less than three quarters of the budget are left: a twentieth of it | where a buffer would pay the price moves without it |
| `LaunchKeeper.mute` | the node | for 30 s after a failed question nobody asks what became of a transaction: it counts as lost and is sent again | |
| `Winners.marked` | the chain, our own sends | which seats are read in every round until their forced close is filled | the seat itself says whether it is marked; gone 25 slots after a mark that does not show, and when the position or the market is gone |
| `Winners.turn`, `Winners.busy` | who trades against many pools | which pools get the places that do not go to the largest: those that waited longest; and whether the next round comes at once | only a transaction that was sent uses up the turn |
| `Winners.books` | the pools' accounts | how much each pool lost; read again every 30 s, in every round when the pool is half way to its line | |
| `LaunchKeeper.shut` | the pool's program; an old price | op 22 is not sent to a pool for 3 s after an old price, 10 minutes when its program does not know it | Op 12 goes on |
| `LaunchKeeper.seats`, `Seats.of`, `Seats.asked` | the chain | which seat a portfolio sits in; asked once for each owner of the portfolio, those never asked first, after 60 s again when there was none | |
| `LaunchKeeper.markets`, `LaunchKeeper.slots`, `LaunchKeeper.gone`, `LaunchKeeper.served`, `LaunchKeeper.over` | the chain, launches | the newest answer about each market; one that does not show for 2 minutes is dropped. `over`: the markets above `LEAN_MAX_MARKETS`, the least important ones, an alarm | |
| `LaunchKeeper.late`, `LaunchKeeper.none`, `LaunchKeeper.told` | the node; whoever posts a price | the block of an answer that does not know an account, until the end of the round; answers that came after their round, used in the next; prices told in the last 50 ms, whose cranks go out together | |
| `LaunchKeeper.hot`, `LaunchKeeper.fresh` | who has to be closed; launches | the pace | the budget |
| `LaunchKeeper.ice` | the chain: a side whose units are worth no contract | since when a market refuses every order; an alarm after 12 s | gone when Op 13 has cleared them |
| `LaunchKeeper.lookMs` | who launches markets | which of the empty markets without a pool are read in this round: 48 to 144 of them, those read longest ago first | markets with positions or a pool, and new ones, are in every round |
| `Controllers.pools` | the chain | markets whose pool was seen are read in every round, and served before others without one when there are more than `LEAN_MAX_MARKETS` | a pool can not go away |
| `Chain.fees`, `Fees.of`, `Fees.lost` | who pays more for a place in the block; the network | what our transactions for a market offer as priority fee: four times as much after a loss, a quarter after a minute without one | `LEAN_FEE_MAX`; only what lands is paid |
| `Fees.last` | who fills up what a market can take in a block; the network | keeper.ts: what became of the last ten for each market. More is offered after two in a row were lost, or three of ten | ten for each market |
| `Chain.unsure` | our own sends; the network | transactions without an effect: in the next round the node is asked once whether they landed | 1,000 at most; launch.ts empties it in every round, keeper.ts takes 256 with the next question about its own transactions, or when over half of the budget is there |
| `Winners.filled` | the chain | who was closed is not marked again before his portfolio was read anew | gone with that read |
| `Winners.wideAt` | who has seats on both sides of a pool | op 22 waits for op 23 where the pool would take a place over | 10 slots after the last pair that was closed (the open contracts fell by a hundredth), 60 in all |
| `LaunchKeeper.closedDex` | nobody: it is fixed when the dex is made | a warning in the log and health when the dex is open | |
| `LaunchKeeper.lamports` | everybody who causes work | below `LEAN_PAYER_CRIT_SOL` only prices of markets with positions, and closings | |
| `LaunchKeeper.unix`, `LaunchKeeper.clockMs` | the chain | the time of the last block, for the age of prices | |
| `LaunchKeeper.refreshMs` | our own sends | a loser is refreshed once a minute | |
| `LaunchKeeper.flights` | the node | sends whose answer takes longer than a second go on beside the next rounds | each has its own time limit, 3 or 8 s |
| `LaunchKeeper.busy`, `LaunchKeeper.wake` | the node; whoever posts a price | one scan of each kind at a time; the next round at once | |

Only for the log and health: `LaunchKeeper.drains`, `Drains.had` (the most of each buffer in each minute of the last hour), `Drains.bare`, `Drains.falling`, `Drains.unlocked`, `Winners.stats`, `Winners.over`, `LaunchKeeper.stats`, `LaunchKeeper.waits`, `LaunchKeeper.undone`, `Undone.since`, `Undone.last` (what is due, and since when; the last read), `LaunchKeeper.dumb` (markets that get no price now: nothing is due there), `Chain.failed` (what the node said since it last took a transaction), `LaunchKeeper.said`, `LaunchKeeper.alarms`. Its parts: `LaunchKeeper.chain`, `LaunchKeeper.registry`, `LaunchKeeper.book`, `LaunchKeeper.cranks`, `LaunchKeeper.closer`, `LaunchKeeper.work`, `LaunchKeeper.prices`, `LaunchKeeper.controllers`, `LaunchKeeper.payouts`, `LaunchKeeper.winners`, `LaunchKeeper.budgets`, `LaunchKeeper.watch`, `LaunchKeeper.now`.

## Only for the log and the health file

`Liquidator.stats`, `Liquidator.risk` (since when each is in trouble. It decides three things: who is read again soon, that a trader a little below his margin is taken over after 20 slots, and that after 30 s without anything to do the rounds are no faster for him), `Liquidator.alarms`, `Liquidator.userAlarms`, `Liquidator.said`, `Prices.alarms`, `Batcher.stats`, `Flights.stats`, `Tidy.stats`, `Controllers.stats`, `Payouts.stats`, `Registry.stats`, `Watch.stats`, `Chain.calls`, `Chain.recent`.

## Fixed at the start, or only a number that goes up

, `Liquidator.manifest`, `Liquidator.mine`, `Keeper.takers`, `Keeper.now`, `Keeper.o`, `Registry.VERSION`, `Chain.nonce` (no two transactions have the same bytes), `Chain.slot` (newest bank seen).
Parts of the keeper: `Keeper.chain`, `Keeper.registry`, `Keeper.book`, `Keeper.batch`, `Keeper.work`, `Keeper.prices`, `Keeper.liquidator`, `Keeper.controllers`, `Keeper.payouts`, `Keeper.watch`.
