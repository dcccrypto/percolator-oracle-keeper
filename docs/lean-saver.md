# The keeper of the public launch: saver, helper, outsider

Three small processes (`src/lean/saver`), started with `LEAN_KEEPER=saver|helper|outsider`. For the closed dex of the launch: every position sits in a seat against its market's pool.

| | does | if it stands still |
|---|---|---|
| **saver** | marks of markets with positions, seats under their line (op 22, Core Op 12), the stop of a pool (ops 21, 16, 23) | pools and seats lose money. Two of them run, on two machines |
| **helper** | first prices, prices of empty markets, closes that owners ask for on the chain, losses that somebody's gain waits for, ended markets, records, fees | nobody loses money |
| **outsider** | reads the chain through nodes of its own, sends nothing, asks no keeper; its health file says whether the savers do their work | nobody is told: one runs on each machine, and the watch on the Mac says when its file is old |

They share no node, no key and no memory. Give each its own `LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS` and `LEAN_KEYPAIR`, and at least three nodes to a saver.

## One worker for each node
Inside a saver there is one worker for each of its nodes (`lanes.ts`), and nothing between them: each reads its own node, at its own pace, and sends what follows from that, through its own node first. So no node has to be believed, compared or outvoted, and one good node is enough, whatever the others say or do. The programs check everything themselves: a wrong picture costs a fee, not acting costs a buffer.

A worker whose node shows nothing newer for a minute is replaced by a new one that remembers nothing. The helper has a single worker; when its node stops, the next one takes over. The outsider has one for each node, and they are judged together (below).

Only what does not have to be believed is asked of the other nodes too: a transaction is given to them when it had no effect, a blockhash and the list of whom to look at when the own node gives none.

## The rules of the saver
1. **The chain decides.** What is due comes from the last answer alone (`work.ts`, pure). Whoever is due is sent for in every look that still shows it. Nobody is put off for what happened to him or to others, and there is no question whether the budget allows it.
2. **Nobody waits for another.** A look does not wait for what is on its way. One seat, or one pair, in a transaction, except where the refusal names who is at fault (marks, refreshes, op 22 for several pools) and in one op 22, which leaves out who is well. There the company is drawn anew each time and gets smaller when it did not work twice.
3. **An answer counts only when it is complete.** Positions that we know have to add up to what the market counts itself; an account that is gone while its market still counts it is a wrong answer; the slot is the one in the bank's own clock, which is part of each answer. Else the node is asked again, and all seats are listed again. If it refuses a request with several markets in it, each half is asked for alone, so that an account that nobody may read hides its own market and no other.
4. **When there is more to do than places**, they are drawn by lot, each with the chance of the money that stands on it. So nobody can take all places, and nobody has none.
5. **The fee goes up only for what was sent and still shows**: 4 times every 12 slots, up to `LEAN_FEE_MAX`. All that goes above the lowest fee may cost a tenth of a SOL at once and one more SOL a day for each worker; after that the lowest fee is offered. It keeps nobody waiting, and is the only allowance in here.
6. **Nothing goes out in a heap.** What is sent in one look follows the draw, the heaviest first, one after another at twice the rate the saver may ask at. A node that counts seconds refuses a heap, and the repeats would use up the room of the next look. What was sent twice and shows no effect is given to the next node as well, the same bytes: a node that says yes and forwards nothing holds nobody up. While more is due than there are places, a look reads fewer of the seats: who waits is due already. Marks are drawn by the money behind them and by how far the mark is from the price; from 40 % on, or when it is old, all the money counts.

Two savers, and the workers of one, do the same work several times; the program refuses or leaves out all but the first. That costs fees and nothing else (see "What it costs").

## What it promises
> Whatever strangers do, and whatever all nodes of a saver but one do, a pool past its stop has one of its winners marked or closed within **75 slots**, always, and seats under their line are closed.

`e2e/machine.ts` tries to break this sentence, on the real programs, with a clock of its own. A seed makes a world: 1 to 3 pools close to their stop, 1 to 11 winners each, losers, a crowd that opens and closes all the time, strangers who mark first, pushers that agree seldom, slots of 200 to 400 ms, transactions that land late, one or two savers, restarts, and nodes: one that is within the limits, and up to three more that are dead, stand still, forge their clock, hide accounts and lists, lose every transaction, or are bad in smaller ways. `e2e/cases.test.ts` has every way in which a keeper of ours failed before.

The limits for the one: it answers 2 requests a second, is at most 35 slots late, leaves no account out, and none of its other troubles (it refuses, hangs, fails, loses half of what it gets) lasts longer than 4 s at a time.

| last run (`machine.yml`) | median | 95 % | 99 % | worst |
|---|---|---|---|---|
| slots until a winner of a pool past its stop is served | 4 | 16 | 31 | 60 |
| slots until a seat under its line is closed | 1 | 10 | 24 | 78 |
| slots that a mark stands half a percent or more from its price | 8 | 24 | 36 | 61 |

9,922 worlds, each with other nodes: the pools kept 96.5 % or more of their money, no buffer paid anything, nobody went broke. A worker makes a full turn about every 1 to 5 s, by `LEAN_RPC_PER_MIN`.

**What it can not do.**
- All its nodes are bad at once: dead, late, or hiding the same seat. Three nodes of three providers are the least for a saver. When all hide the same seat, nobody closes him; the saver says that the market does not add up, and the outsider, with other nodes, says it too (`R2_F3`).
- Fewer than 2 requests a second from its best node for more than a few seconds. The bench (`bench/README.md`) says how many seats fit into a rate: 200 seats that fall together are out after 27 s at 2 a second, 1.2 s at 25.
- A market whose pushers agree on nothing for 150 slots: no program takes a price then (`HISTORY_02`).
- A key without SOL. The outsider watches it (`LEAN_WATCH_KEYS`).

## How many requests it needs
One pool of $50,000 past its stop, one saver, one node that refuses everything above the rate, slots of 240 ms. "Served": the longest time without one of the winners being marked or closed. "Over": slots until the pool was well again.

| requests a minute | 5 winners | 20 winners | 60 winners | 20 winners and 100 other seats |
|---|---|---|---|---|
| 60 | served 14, over 51 | 12, 150 | 30, 546 | 38, 351 |
| 120 | 5, 21 | 6, 60 | 24, 194 | 8, 114 |
| 240 | 4, 10 | 6, 30 | 6, 77 | 15, 51 |

The pool kept 97.4 % of its money in all of them, because its mark waits. So: 120 is the least for a node of a saver, 240 is what it should have. A pool with more winners needs more time, not more money.

## Two copies
One on the Mac and one on AWS, each with a key and nodes of its own. 30 seats get under their line one after another while the price falls by 60 % (`COPIES`). The longest time that one of them stayed under it, slots of 240 ms:

| | slots |
|---|---|
| both well | 5 |
| one hangs for good, the other is well | 4 |
| one hangs, the other may ask 2 times a second | 6 |
| one hangs, the other has a node 35 slots behind | 39 |
| both have a node 35 slots behind | 38 |
| one says a wrong slot and hides accounts, the other loses half of what it sends | 25 |

All were closed, no buffer paid, and no transaction landed for nothing. A seat is broke some 190 slots after its line in a crash (c40's own measurement).

Each copy has one node here. With a second or third good node the lines with a late or hanging node become the first one (`AW6_F1A`, `AW6_F5`).

## What it costs
A transaction costs 0.000007 SOL at the lowest fee. Four markets whose prices change by up to 0.2 % every second, all day (up to eight marks fit into one transaction):

| | transactions a minute | SOL a day |
|---|---|---|
| one saver, one node | 53 | 0.5 |
| two savers, one node each | 84 | 0.8 |
| one saver, three nodes | 133 | 1.3 |
| two savers, three nodes each | 196 | 2.0 |

`LEAN_RPC_PER_MIN` is the ceiling: 120 a minute for a node are 1.2 SOL a day for its worker, and never more than one more SOL for higher fees. That is also what a node can make us pay that invents work all day (`LIAR`: 2.1 SOL). On devnet this is nothing; for mainnet marks could be sent by one worker in turn.

## Which programs
The tests run on the certified files of c40 (RiskController 9db90da0, FeedRelay 142a4e0b, PushFeed c4316960; percolator-lean#103). There the mark waits while a pool is past its stop, so being late costs the pool nothing, and the 75 slots are no condition for its money. What stays is the time for seats under their line.

The same code ran on c38 before (every case and test, 7cc864e): each mark names the pool's accounts, which the FeedRelay of c38 does not look at. On c38 the price goes on while the pool waits; it kept 94 % or more there.

The FeedRelay of c40 has to be told once which RiskController it belongs to (`setControl`, after `initRelayRoot`), else it refuses every mark of a market with positions (984). It also refuses them in a market that has positions and no pool; the closed dex of the launch has none.

## What strangers can cost us
Small markets: with 60 markets of $5 each whose prices never rest, at 120 requests a minute, the large pool is served within 20 slots instead of 5 (`TINY` has 40 of them). Each market with a position takes 6 of the 100 places of a request in every look, so 150 of them already take the whole rate of 120 a minute. A limit on the number of markets at the launch keeps that away.

Everything the helper does is paid with 0.000005 SOL a transaction, and never more often than its rate allows. A stranger who wants to cause work pays more himself: a launch, a trade, or the fee of his own wish. A creator who closes his token account after each payout gets a new one only when $5 of fees wait.

## Settings
`LEAN_KEEPER`, `LEAN_MANIFEST`, `LEAN_CLUSTER`, `LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS`, `LEAN_RPC_PER_MIN` (for each node; saver: 120 or more), `LEAN_KEYPAIR`, `LEAN_LIVE` or `--live` (else it only says what it would do), `LEAN_FEE_MAX`, `LEAN_HEALTH_FILE`; outsider: `LEAN_WATCH_KEYS`, `LEAN_PAYER_WARN_SOL`, `LEAN_PAYER_CRIT_SOL`.

The outsider's verdict:
- **0** only when one of its nodes showed it everything within the last minute, at a slot that had grown, and nothing was wrong.
- **2**, somebody has to come now: nobody saw everything for a minute (the node is dead, stands still, gives no list or an empty one); a market with positions can not be read; a pool past its stop, a seat broke or under his margin, or a mark far from its price for longer than a saver needs. What a stranger can do, pay something in, mark a seat, close a small one, does not start that time again.
- **1**: one of its nodes shows nothing (which and why), prices are old, the seats do not add up, a key runs low or its balance can not be read, or money leaves a loss buffer.

Saver and helper write facts about themselves, no verdict. `nodes` in their health file has a line for each worker.

## What they remember
Nothing here decides whether somebody is served. A restart loses nothing.

| field | what for |
|---|---|
| `Reader.rows`, `Reader.marks`, `Reader.pools` | the newest answer about each portfolio, seat and market; never an older one |
| `Reader.places` | where the accounts of a market are: they never change |
| `Reader.slot`, `Reader.slotMs`, `Reader.moved` | the newest slot of its node, when that grew last, and whether it ever did |
| `Reader.foreign` | markets that somebody launched under a launcher config that is not ours |
| `Reader.listed`, `Reader.listMs`, `Reader.listing`, `Reader.more` | when all seats were listed; one list at a time; a market whose price has to be asked for in a second look |
| `Reader.said`, `Reader.lookMs`, `Reader.stats` | one line of the log a minute for each thing; facts |
| `Saver.due` | since when each thing is due, when it was sent first and last, and how often: for the fee, the company in op 22, and so that its effect is seen before it is sent again. Gone when the chain does not show it any more |
| `Saver.hash`, `Saver.asking`, `Saver.count`, `Saver.sends` | the blockhash, for 10 s, and one question for it at a time; no two transactions have the same bytes; facts |
| `Saver.purse`, `Saver.purseMs`, `Saver.short` | what may still be paid above the lowest fee; whether more was due than fitted |
| `Nodes.calls`, `Nodes.asked` | how many requests were made |
| `Lanes.is`, `Lanes.at`, `Lanes.each` | the workers of now, the node of the helper, and how to end each |
| `Helper.records`, `Helper.counts`, `Helper.stale`, `Helper.pays` | the launcher's records, how many it counts, records that say too much, payouts: all read anew in each round |
| `Outsider.seen`, `Outsider.oddMs`, `Outsider.sol`, `Outsider.beganMs`, `Bench.seenMs` | what is wrong and since when; the balances of the keys; when one of its nodes last showed everything |
| `Outsider.launched` | how many markets the launcher counts while its node shows no account at all |
| `Outsider.keys`, `Outsider.warn`, `Outsider.crit`, `Outsider.drains`, `Drains.had`, `Drains.bare`, `Drains.falling`, `Drains.unlocked` | settings; how much each loss buffer had within the last hour, and who has a position and next to nothing locked for it |
