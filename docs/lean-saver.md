# The keeper of the public launch: saver, helper, outsider

Three small processes (`src/lean/saver`), started with `LEAN_KEEPER=saver|helper|outsider`. For the closed dex of the launch: every position sits in a seat against its market's pool.

| | does | if it stands still |
|---|---|---|
| **saver** | marks of markets with positions, seats under their line (op 22, Core Op 12), the stop of a pool (ops 21, 16, 23, Core Op 13) | pools and seats lose money. Two of them run, on two machines |
| **helper** | first prices, prices of empty markets, closes that owners ask for on the chain, losses that somebody's gain waits for, ended markets, records, fees | nobody loses money |
| **outsider** | reads the chain through nodes of its own, sends nothing, asks no keeper; its health file says whether the savers do their work | nobody is told: one runs on each machine, and the watch on the Mac says when its file is old |

They share no node, no key and no memory. Give each its own `LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS` and `LEAN_KEYPAIR`, and at least three nodes to a saver. No node is taken by itself: without `LEAN_RPC_FALLBACKS` none of them starts (`off`: no others). They can not see each other's settings, so nothing checks that the nodes differ.

## One worker for each node
Inside a saver there is one worker for each of its nodes (`lanes.ts`), and nothing between them: each reads its own node, at its own pace, and sends what follows from that, through its own node first. So no node has to be believed, compared or outvoted, and one good node is enough, whatever the others say or do. The programs check everything themselves: a wrong picture costs a fee, not acting costs a buffer.

A worker whose node shows nothing newer for a minute is replaced by a new one that remembers nothing. The helper has a single worker; when its node stops, the next one takes over. The outsider has one for each node, and they are judged together (below).

Only what does not have to be believed is asked of the other nodes too: a transaction is given to them when it had no effect, a blockhash and the list of whom to look at when the own node gives none.

## The rules of the saver
1. **The chain decides.** What is due comes from the last answer alone (`work.ts`, pure). Whoever is due is sent for in every look that still shows it. Nobody is put off for what happened to him or to others, and there is no question whether the budget allows it.
2. **Nobody waits for another.** A look does not wait for what is on its way. One seat, or one pair, in a transaction, except where the refusal names who is at fault (marks, refreshes, op 22 for several pools) and in one op 22, which leaves out who is well. There the company is drawn anew each time and gets smaller when it did not work twice. When the program refuses an op 22 with several seats it does not say because of whom: each half goes alone at once, so the others lose a request and not a look.
3. **An answer counts only when it is complete.** Positions that we know have to add up to what the market counts itself; an account that is gone while its market still counts it is a wrong answer; the slot is the one in the bank's own clock, which is part of each answer. Else the node is asked again, and all seats are listed again. The pool's own portfolio is known from its config; no list has to show it (`LP_HIDDEN`). If it refuses a request with several markets in it, each half is asked for alone, so that an account that nobody may read hides its own market and no other.
4. **When there is more to do than places**, they are drawn by lot, each with the chance of the money that stands on it. So nobody can take all places, and nobody has none.
5. **The fee follows from one thing: how long this very piece of work has been waiting since it was sent first.** A mark is offered 4 times as much every 12 slots, up to `LEAN_FEE_MAX`; what is about a seat, which is rare and has money on it, is offered at the top when it is sent again. When it has landed or is not needed any more, the next one begins at the bottom. Nothing about fees is remembered, so 12 seconds in which nothing lands cost what they cost and no more (`FEE_FALLS`). What it may cost is rule 6.
6. **While it runs, a process pays at most 1 SOL a day above the lowest fee, whatever the reason** (`purse.ts`, `LEAN_FEE_DAY_SOL`), and never more than half of that at once. Each start gives it a quarter of a SOL anew, so a process that starts again every hour could pay 7; nobody but us starts one. The nodes share it equally. It is taken before anything is sent and never given back, for a node that says that it refused may have sent it. A higher fee is offered only when the purse has all of the difference, else the same work goes at the lowest fee, as often as before. **One half is kept for seats and positions; no mark may use it**, so marks can not use up what is there for somebody's money. With positions of $100 or more in one transaction all of it is theirs, with less only an upper part, with $20 a fifth. What counts is all that a transaction closes together, at the size of the positions and not of the money behind them: seven seats of $15 open all of it. So this keeps out single units, and not a stranger with many small seats; for him the limit is that he needs some 1,200 such transactions on a chain that refuses the lowest fee. Each half gets half of what comes in, and all of it when the other is full. So the most in a day is 1 SOL, half a SOL that was saved up, and the lowest fee for as many transactions as the rate allows: 0.92 SOL for each node at 120 requests a minute.
7. **Nothing goes out in a heap.** What is sent in one look follows the draw, the heaviest first, one after another at twice the rate the saver may ask at. A node that counts seconds refuses a heap, and the repeats would use up the room of the next look. What was sent twice and shows no effect is given to the next node as well, the same bytes: a node that says yes and forwards nothing holds nobody up. While more is due than there are places, a look reads fewer of the seats: who waits is due already. **Read is what may have changed:** the seats for which something was sent, with their owners when it was about their mark, and those near their line, whoever was read longest ago first. A list shows everybody at once and changes nobody's turn. So what has to be read is never more than what was sent, however many seats there are. Marks are drawn by the money behind them and by how far the mark is from the price; from 40 % on, or when it is old, all the money counts.

Two savers, and the workers of one, do the same work several times; the program refuses or leaves out all but the first. That costs fees and nothing else (see "What it costs").

## What it promises
> Whatever strangers do, and whatever all nodes of a saver but one do, a pool past its stop has one of its winners marked or closed within **75 slots**, always, and seats under their line are closed.

For the seats 75 slots is what was measured, and chance has a part in it: with one saver whose only good node loses 44 of 100 transactions, one seat in 1,401 random worlds was under its line for 76, because the saver began anew just then and sends were lost. It was not broke. A second saver, or a second good node, is the answer. In eight runs after that (27 and 28 Dec, this code and the ones before it, 11,729 worlds, 6,644 of them different) three pools waited longer than 75 slots past their stop, 85 (32001075), 83 (31300360) and 76 (31000380), and one held what it held for 121 (31000500), where 110 are allowed. Each kept at least 97.5 % of its money; nobody was broke in any of them and no buffer paid. So one world in 2,000 or so passes a limit, mostly by a few slots. Two more worlds read as past it, with 105 slots (29300534) and 96 (21261080), and were not: the simulator took a mark on a winner that had ended for a new one. Read right they are 48 and 8 slots.

`e2e/machine.ts` tries to break this sentence, on the real programs, with a clock of its own. A seed makes a world: 1 to 3 pools close to their stop, 1 to 11 winners each, losers, a crowd that opens and closes all the time, in every fourth one up to 400 small seats in the first pool and somebody who opens more elsewhere, strangers who mark first, pushers that agree seldom, slots of 200 to 400 ms, transactions that land late, one or two savers, restarts, and nodes: one that is within the limits, and up to three more that are dead, stand still, forge their clock, hide accounts and lists, lose every transaction, or are bad in smaller ways. Whether a pool is past its stop and a seat under its line, the programs are asked themselves after every slot; no function of the saver judges the saver. A mark alone counts as served there, so there is a second measure: how long the pool holds what it holds without that one of its winners gets smaller, 110 slots at most; from seed 28,000,000 on every other world has a pool that gets one unit after the other, and 20 to 80 winners who ask for something as soon as they are marked. An outsider runs beside it: it may not say 2 while a saver works (but for a pool that is handed one unit after the other, see below), and in every sixth world nobody saves, and it has to, also when somebody cranks every 95 slots or marks winners. `e2e/cases.test.ts`, `crowds.test.ts` and `watched.test.ts` have every way in which a keeper of ours failed before.

The limits for the one: it answers 2 requests a second, is at most 35 slots late, leaves no account out, and none of its other troubles (it refuses, hangs, fails, loses half of what it gets) lasts longer than 4 s at a time.

| 4,877 worlds with a saver (27 Dec, programs of c51, the code before rule 6) | median | 95 % | 99 % | worst |
|---|---|---|---|---|
| slots until a winner of a pool past its stop is served | 4 | 16 | 31 | 66 |
| slots until a seat under its line is closed | 0 | 8 | 19 | 46 |
| slots that a mark stands half a percent or more from its price | 14 | 27 | 38 | 59 |

None of all 5,122 broke the promise. Each has other nodes, 1,879 have the crowds: the pools kept 96.5 % or more of their money, no buffer paid anything, nobody went broke. In the 245 where nobody saves the outsider said 2 each time it had to. The run on the last code is in the text of the pull request. A worker makes a full turn about every 1 to 5 s, by `LEAN_RPC_PER_MIN`.

**What it can not do.**
- All its nodes are bad at once: dead, late, or hiding the same seat. (An outsider whose nodes are all late by the same says what was true then.) Three nodes of three providers are the least for a saver. When all hide the same seat, nobody closes him; the saver says that the market does not add up, and the outsider, with other nodes, says it too (`R2_F3`).
- Fewer than 2 requests a second from its best node for more than a few seconds. The bench (`bench/README.md`) says how many seats fit into a rate: 200 seats that fall together are out after 20 s at 2 a second, 4 s at 25.
- **A node that invents answers.** The nodes of a saver are a paid provider and a spare of ours; such a one may hang, be late, refuse or be away. One that shows healthy seats as broke does not keep the others from serving a pool (`LIAR`), but its worker sends for what it is shown and pays for it: 8 SOL a day in that test for as long as its part of the purse lasts (0.08 SOL at a start), then at most 0.33 and the lowest fee, 1.25 in all at 120 requests a minute. When a key loses more than "What it costs" says, take the node out; a small balance on the key and a lower `LEAN_FEE_MAX` keep the loss small.
- A best node that leaves half of its lists out can hide the record of a new market for a while: its first mark came after 93 slots in one of 6,721 random worlds of the run before (5006265). After a restart the saver learns of all markets anew, and there it was 82 slots in one of 1,658 worlds (34301238): six of the seven lists that were to show the market came back short. Nothing was past its stop there, and nobody lost anything.
- A market whose pushers agree on nothing for 150 slots: no program takes a price then (`HISTORY_02`).
- A key without SOL. The outsider watches it (`LEAN_WATCH_KEYS`).
- A chain that takes nothing below a high fee for a long time, while the purse has something in it (rule 6): each mark waits up to 48 slots until its fee is there, and longer with a best node that is late. A pool that gets to its stop is served within 45 slots all the same (`REVIEW_S6`), and while it waits its mark costs nothing.
- **The same chain for hours: marks fall behind.** It uses up what marks may pay, without anybody's doing; right after a start there is nothing for them yet. From then on they have 1 SOL a day, half of that while the kept half fills up again. Four markets whose prices change by up to 0.2 % every second: the mark is 0.3 % from its price in the middle, 1.1 % in 5 of 100 slots, 2.1 % at most (0.1, 0.3 and 0.5 on a chain that takes the lowest fee). With up to 1 % every second: 3.6 %, 18.7 % and 22 % (0.6, 2.0 and 4.1 on a chain that takes the lowest fee; 1.5, 5.1 and 10.8 with 3 SOL a day). The outsider says 2 for a mark that is far away for long; more of `LEAN_FEE_DAY_SOL` is the answer. Seats under their line and pools past their stop are served all the same: beside 60 other seats a pool past its stop is served within 12 slots, and of 60 seats of $150 that fall beside three restless markets none is under its line for more than 13, with one saver or two, also when somebody else moves the mark; nobody went broke and no buffer paid in any of 21 such worlds (`PURSE`). **What it costs somebody who closes then**: a close pays the worse of mark and price, so a winner gets what the old mark says. He keeps his money and can wait, or crank himself at a higher fee. And the helper offers the lowest fee only, so a wish on the chain (op 15) is not filled there until the chain takes that again, or somebody else settles it.
- **The same chain when the kept half is empty too: no promise.** Then the 60 seats are under their line for up to 119 slots with two savers, and with one saver 4 to 17 of them went broke and the buffer paid $13 to $102. A quarter of a SOL is some 1,200 transactions with seven seats each at the highest fee, landed or not, over the nodes of a saver, or 1,400 to 2,000 closes of one winner, within a few hours and with $100 or more in each: several crashes of 400 seats one after another, or a stranger with as much money.

## How many seats
A seat that is calm costs nothing: its owner alone can change it, and the list shows that. What takes requests is closing. Seats that get under their line **together** are closed within 75 slots (240 ms each) by one worker up to these numbers (`CROWD_FALLS`; seven fit into one transaction):

| requests a minute | seats | longest under its line |
|---|---|---|
| 120 | 180 | 71 slots |
| 240 | 400 | 67 slots |

Above that they are closed too, later. With more than **400 seats** that have a position, on all markets together, the outsider says 1. The limit for the launch should be there.

Winners of a pool past its stop: with 400 small ones beside a large one, at 120 a minute, one of them is served within 8 slots all the time, the large one is marked after 4 and closed after 23 (`CROWD_WINS`). To close all 400 takes many minutes; the mark waits meanwhile. Small seats on the pool's own side, 400 and 600 of them, with somebody who opens more elsewhere all the time: 19 to 21 slots (`REVIEW_S1`).

## How many requests it needs
One pool of $50,000 past its stop, one saver, one node that refuses everything above the rate, slots of 240 ms; the code and the programs of the night before the launch (7ed9775, c48). "Served": the longest time without one of the winners being marked or closed. "Over": slots until the pool was well again.

| requests a minute | 5 winners | 20 winners | 60 winners | 20 winners and 100 other seats |
|---|---|---|---|---|
| 60 | served 13, over 44 | 14, 161 | 18, 521 | 15, 253 |
| 120 | 4, 16 | 5, 56 | 8, 183 | 7, 112 |
| 240 | 3, 11 | 7, 29 | 8, 78 | 13, 49 |

The pool kept 97.3 % or more of its money in all of them, because its mark waits. So: 120 is the least for a node of a saver, 240 is what it should have. A pool with more winners needs more time, not more money.

## Two copies
One on the Mac and one on AWS, each with a key and nodes of its own. 30 seats get under their line one after another while the price falls by 60 % (`COPIES`). The longest time that one of them stayed under it, slots of 240 ms:

| | slots |
|---|---|
| both well | 3 |
| one hangs for good, the other is well | 1 |
| one hangs, the other may ask 2 times a second | 4 |
| one hangs, the other has a node 35 slots behind | 37 |
| both have a node 35 slots behind | 37 |
| one says a wrong slot and hides accounts, the other loses half of what it sends | 24 |

All were closed, no buffer paid, and no transaction landed for nothing.

Each copy has one node here. With a second or third good node the lines with a late or hanging node become the first one (`AW6_F1A`, `AW6_F5`).

## What it costs
A transaction costs 0.0000053 SOL at the lowest fee. Four markets whose prices change by up to 0.2 % every second, all day (up to eight marks fit into one transaction; measured on c51):

| | transactions a minute | SOL a day |
|---|---|---|
| one saver, one node | 45 | 0.34 |
| two savers, one node each | 64 | 0.49 |
| one saver, three nodes | 83 | 0.64 |
| two savers, three nodes each | 143 | 1.10 |

`LEAN_RPC_PER_MIN` is the ceiling: 120 a minute for a node are 0.9 SOL a day for its worker at the lowest fee. Higher fees come on top only for what was sent and still shows: with a node that is 35 slots late all day the worker pays 0.38 SOL a day in these four markets instead of 0.34.

The fee is paid for the units that a transaction asks for, not for those that it takes. So the saver asks for 25,000 for each instruction, one more for each seat of an op 22, which is at least twice what they need; the machine and the fixed cases fail when a transaction takes more than half of what it asked for. Somebody who hands a pool past its stop one unit whenever it holds none, all day, pays 0.2 to 0.3 SOL a day himself and costs us about 0.5 for a saver with one node, 2.8 for two with three each (`HANDS`; 97 before), more for one whose node is 35 slots late (4 SOL a day while its purse lasts, then 1 and the lowest fee). With a single winner his second close in a row goes at the highest fee; that is held by the purse: 2 a day for a key at 240 requests a minute, nearly all of it at the lowest fee (`PURSE`). The outsider says 1 when a key pays more than 2 SOL a day. On devnet this is nothing; for mainnet marks could be sent by one worker in turn.

## Which programs
The tests run on the files of c51 (RiskController 6974447d, FeedRelay 7047de28, PushFeed f93d7ae6; percolator-lean#103). There the mark waits while a pool is past its stop, for whatever the pool still holds, one unit too (`REVIEW_S4`), so being late costs the pool nothing, and the 75 slots are no condition for its money. What stays is the time for seats under their line.

**A look before every crank, and the pool's accounts in it.** Saver and helper build their crank with one function (`moveMark`). The relay asks for the pool in each market that ever had a position, also when it is empty by now: a crank without it is refused (984), and after 4,500 slots nobody could open there again (`HELP_EMPTY`). Whoever closes a broke seat in the Core himself, past our controller, cuts the pool's position too. Since c51 the mark waits then, both ways, until somebody has looked at the pool. So each crank of ours is preceded by a look (op 21 without a seat) in the same transaction (`CUT`). After such a cut a unit can be worth no contract: the closes of the controller land on such a seat and change nothing, while the pool holds what stands against all of them together. The saver clears those seats in the Core (Op 13), so the mark does not stand there for ever (`DUST`: 27 slots, 62 with a node 20 slots late; before, for all 420 slots of the test). A pool that has held its position since before c51 learns of a cut only after its next order.

In a market with positions the mark goes to the price that the pushers agreed on, not to the limited one, by at most 1/1500 for each slot since the crank that moved it last, 25 slots at most, and only when the pushers have agreed since then. So asking more often moves it no further: the saver asks from 10 slots on (`PRICE_PACE`). Those slots do not count when the outsider judges the mark. The pushers have to agree at least every 25 slots; ours do every 15.

While the mark waits the relay writes nothing, so nothing is asked of it, whatever its age or the funding. Only after 3,938 slots without an update (of the 4,500 after which anybody may end a market) it takes one, and that is asked for.

**Whom the saver closes.** As many winners as it takes for what the pool holds, those who are marked first, then the largest; when that shows no effect, one more after 20 slots, three after 40, and so on. None when the pool holds nothing. Of a close it settles only the pool's part: a wish of the owner, with his price, is left for the helper. **What can stop an owner's order on the chain (op 15), at any price.** Anybody can mark a winner of a pool past its stop (op 21), and a stranger who hands that pool one unit after the other can do it again and again. Whoever is marked is not filled by the helper, and his order ends when two workers fill the same close, or, when it is old, with the first close by the pool. For the largest winner our own savers do the marking: his order was gone within 45 slots. His money and what is left of his position stay his. What he can miss is his price, when it comes and goes meanwhile. He is not shut in: he can settle his order himself (op 16) or close with a signed order. With op 21 a stranger also chooses who is let go first; the programs allow that without any keeper. And the helper leaves an order alone that is older than 145 slots, about half a minute: the owner has to ask again (`WISH`). Whoever has a wish is not taken later than others for that reason: it was so for a day, and a stranger with 60 seats who asked for something as soon as he was marked made the pool keep one unit, and the mark stand, for as long as he liked (`WISH_LATE`).

**The close and the mark in one transaction.** While the mark waits, somebody can hand the pool one unit again after each close, and the mark has to wait again. So the transaction that closes a winner cranks as its last step: when the pool holds nothing at that moment, the mark goes on before anybody can do something in between (`ATOMS`: it stands for 17 slots at most and stays 0.3 % from the price; without that 284 slots and 10 %). When the program refuses such a transaction, the next try is the close alone (`ATOMS_ALONE`). With a node that is 35 slots late each round takes 80 slots, so the mark falls behind there all the same: another reason for a second good node.

Somebody can also wait until the pool holds nothing, and hand it one unit while a crank on its way is not there yet. So on a pool past its stop that holds nothing, each crank is preceded by the close of the largest seat of the side that wins, if its owner has no wish of his own there (`WISH`): it does nothing when the pool still holds nothing (`ATOMS_TIMED`: the mark stands for 16 slots at most, 40 with a node 20 slots late; 500 and 9 % behind without it). Did the mark not move for 40 slots, every other time the crank goes the other way: alone, in case that something is the matter with that seat, or with a seat that has a wish when nobody else wins.

**The mark and the close in one transaction.** From the relay's own numbers the saver knows where the next mark will be. Whoever is under his line there is closed by an op 22 in the same transaction, right after the crank, up to six seats with one mark. So nobody stands under his line between two transactions (`NEXT`: nine seats in a falling market, 0 slots). The mark is sent alone as well, so that a refusal of the op 22 does not hold it up.

**Whom op 22 leaves alone.** While the agreed price is more than 1 % from the mark, it does nothing for a seat that has the maintenance margin at the mark (10 % at our launch, the line is 12.5 %), and says no error. Mostly the mark gets him first. For the rest the saver asks after 48 slots and again after as many, because the buffer pays when nobody has asked for 105. These asks go in transactions of their own, at the plain fee, and weigh an eighth when places are drawn (`WORK_WAITS`).

A price that rests is renewed after an eighth of its life (it was three quarters; the helper, which looks every 20 s, begins at a tenth: `AWAY`). When the provider of the prices goes away, nobody can end a launch market (4,500 slots) for at least 3,900 slots, 15 minutes at 240 ms. This costs 640 renewals a day for a market whose price never moves instead of 107, at most 0.005 SOL each day; up to eight fit into one transaction. Saver and helper never start the end of a market, with a price or without one: a person does that (`AWAY`).

A market with funding and both sides open can keep its stamp for much longer: when the premium has died away and a part of a unit of funding is left over, the relay takes a crank, writes nothing and says no error, until seven eighths of the life are over (7,875 of 9,000 slots). A keeper can not end that, and when the provider of the prices goes away then, only the last eighth is left. So on a market with funding a mark that only gets a new stamp is asked for again after half as long again each time, at most 150 slots, always for the lowest fee, and at once when the price moves by GAP_BPS or the hold is over. (When the chain is so full that the lowest fee does not land, such a stamp waits for the end of the hold as well; from then on the fee rises every 12 slots, and an eighth of the life is left.) That is no more often than where the stamps land, and when one goes, those of other markets go along whose pause is half over. Before, it was asked for every 6 or 7 slots, 1,351 times in 9,000 slots for one market, at up to the highest fee (`HELD`). Those requests were missing for the looks, and seats on other markets were closed later. The longest that one was under its line, in three markets whose price falls beside such markets:

| beside | requests a minute | before | now | without funding |
|---|---|---|---|---|
| 20 | 120 | 48 slots | 19 | 19 |
| 40 | 120 | 321 slots | 76 | 59 |
| 40 | 240 | 49 slots | 18 | 18 |

So 120 requests a minute are too few for 40 other markets, held or not.

The age of a price is that of the last agreement (`aggTime` of the feed), not that of the posts: a pusher keeps only its last post, so the posts can all be newer than what they agreed on (`AW10_AGREED`).

Op 23 closes what a side is worth above half of the pool's money; while the agreed price is more than 1 % from the mark, only what is above all of it. Saver and outsider count the same way, so op 22 waits for op 23 only when it does something (`WORK_TWO`, `AW3_WORLD_05`).

The FeedRelay has to be told once which RiskController it belongs to (`setControl`, after `initRelayRoot`), else it refuses every mark of a market with positions (984). It takes the RiskController of c40 or later only.

Configs of our launcher are found on the chain: only the launcher's upgrade authority can make one, and it names its exchange. The manifest needs one of them; the markets of a later one are taken over without a restart (`AW9_CFG`). A market on a public feed may have positions and no pool, as on the earlier exchange: it is marked, and its accounts are not seats, so nothing closes them here (`AW9_PYTH`).

## Closes that owners ask for on the chain
An owner asks with op 15, the helper fills it with op 16, 15 slots later at the earliest, and after 150 slots the wish is over. The helper has a loop of its own for that (`serve` in `helper.ts`), beside its round over the markets, so no number of seats or markets makes the way to find them longer. Every 10 s it asks for one list: the seats whose state says that their owner wants to close (a filter on one byte, 136 bytes of each). When it does not come it is asked for again after 10 s, and when it goes on failing later and later, once a minute in the end. It reads those, up to 45 in one request, and sends for them, up to six of a market in one transaction. While somebody waits it looks again after every fourth request that it may ask, 4 s at 60 a minute and 2 s at 120, as long as closes have requests left, and later when they have not. Also while nobody can fill him: a price that comes back may be there for the last slots of his wish only (`WISH_BACK`). So one wish at a price that never comes costs some 18 requests a minute at 60 and 27 at 120, the 6 of the list included, out of what closes have. A wish that was sent and not looked at since is read with the others and has no place kept for it, until a look or the list shows that it still stands; while others have no place it is read only where a request has room for it. Closes have half of the requests of `LEAN_RPC_PER_MIN`, or what a round over the markets every 20 s leaves over, when that is more. What they did not use of it, up to half a minute's worth, they may use besides, so a crowd that asks at once is served at the full rate at first. While somebody who can be filled, and had nothing filled within the last 2,500 slots, had no place in the last look, a round is due every 40 s instead of 20 and a look waits until it can send for more, mostly 20 s at most: that is what more owners get filled by when more ask for minutes than there are requests for (`WISH_FLOW`). The round counts all of it as its own and waits, 45 s at most, because a worker that has not looked for a minute counts as one whose node stands; and it ends with its worker (`HELPER_PACE`). A round that asks for more than 22 requests itself at 60 a minute, 45 at 120, uses up the rate alone, and closes would come on top of it round after round. So it waits until what closes took beside it is paid too, for up to twice its own requests. While it waits its worker does not count as one that stands, as long as the looks for closes show something or their list says that nobody waits (`HELPER_DEAR`). Closes never wait for that: their half is theirs whatever a round does. Whether an owner's 15 slots are over goes by the slot of the last answer, and when by that slot nobody's are, or when it has stood for 10 s, by the slot that the list named and the time since: between two such rounds no account may be read that shows a newer one. It leads to a look only; what is sent goes by the slot of the look (`HELPER_RIPE`, `WISH_QUIET`). What goes once more, because the program refused another part of the same transaction, counts too. With a node that is well, in the scenes of the two lists below, within the 60 s in which it asked most, a start included, it asked 1.70 times the requests that it may, and 1.26 times in the 5 minutes in which it asked most (before: 2.15 and 1.40). In 30 more runs of eight minutes in which a stranger launches a market every 3 slots the largest were 1.87 and 1.28. These are measured, not bounds. A node that refuses, loses or fails is asked more, because what failed is asked again: up to 4.88 and 1.73 times, refusals counted (before: 2.18, in runs shorter than five minutes). The list alone is 4 to 6 requests a minute, of the kind for which many providers ask more (`getProgramAccounts`); the round has three of that kind every 20 s.

Owners who ask for all that they have, at any price, slots of 240 ms; filled after so many slots, the most of any run. "Over" is a wish that ran out (`WISH_*` in `e2e/wishes.test.ts`, `HELP_*` in `e2e/helper.test.ts`):

| | before (#612) | now |
|---|---|---|
| 400 seats, 120 requests a minute (`WISH_SEATS`, `HELP_SEATS`) | 12 of 20 over | none over, at most 42 |
| 60 a minute | 18 of 20 over | none over, at most 57 |
| the node loses 40 % of what it takes, 120 | | none over, at most 62 |
| its lists leave out half every second time, 120 (`WISH_LISTS`) | 33 of 288 over | 2 of 288 over: whom three lists in a row leave out |
| it refuses that one list, 120 (`WISH_LISTS`) | | none over, at most 94 |
| 40 seats of a stranger ask for one unit each, again and again, 60 (`WISH_UNITS`) | 6 of 10 over | none over, at most 67 |
| 400 markets that nobody trades, 60 (`WISH_EMPTY`, `HELP_IDLE`) | 4 of 12 over | none over, at most 59 |
| 40 owners in a market whose price has stopped ask too, 60 (`WISH_DRY`) | none over, at most 70 | none over, at most 71 |
| 40 owners in 30 markets in the same moment, 120 (`WISH_MANY`) | none over, at most 122 | none over, at most 76 |
| 16 owners in 15 markets in the same moment, 60 (`WISH_MANY`) | none over, at most 62 | none over, at most 83 |

**Whose wish comes first**, when more wait than there is room for: those who had none filled within the last 2,500 slots (10 minutes), then those who had, or whose wish was sent twice and is still there, then those whom nobody can fill now: their price is not there, or the pushers of their market have none that is young enough. The same function says that for whose turn it is and for what is sent (`fits`), so a market whose price has stopped takes nothing from the others (`WISH_DRY`, `WISH_BETWEEN`). Somebody whose market has a transaction already goes along in it, up to six, also when others before him have to wait for one. Within each the oldest and the one worth most take turns, and in the row of the oldest a wish for a whole position comes before one for a part. So whoever asks for one unit again and again stands behind everybody else. To be before a small owner who closes all, somebody has to close more himself, once with each seat (`WISH_PARTS`, `WISH_HOLLOW`).

**What it can not do.** When very many ask in the same moment the requests are the limit, and how many markets they are in: a transaction holds six of one market. At 120 a minute 100 in 8 and in 40 markets were all filled, of 80 in 80 markets 70 (before: 64); at 60 a minute 50 in 25 markets were all filled, of 60 in 30 markets 56 (28), of 40 in 40 markets 32 to 34 (28). (`WISH_MANY` holds 48 of the 50 and 32 of the last 40 at least; for the others there is no fixed row.) When they ask one after the other for minutes, each in another market, 25 a minute are all filled at 60 requests a minute (`WISH_FLOW`), of 40 a minute 91 in 100 (before: 82). The rest have to ask again. An owner whose seat was there before without a position is seen with the next list of the accounts only: beside others who ask at 60 a minute, one every 8 slots in 40 markets, 13 of 96 such owners ran out (before: 40), the others were filled after up to 144 slots. When a stranger's closes have used up what was saved, fewer of a crowd are filled: 35 of 40 in 30 markets at 120, 6 of 16 in 15 at 60 (before: 17 and 7). The program refuses to close a seat that owes more than it has. Once it has refused one, the helper sends nothing for that seat, and for those like it in the same transaction, until the price comes back or a saver has closed it. With 60 of them whose owners ask again and again, 60 requests a minute and no saver, 16 of 16 others were filled after at most 70 slots, with 10 transactions refused in each of the two runs (`WISH_BROKE`, `HELPER_BROKE`; before: 10 of 16, and 142 and 173 refused). A market that winds down while its owners' wishes stand ends later: after 636 and 677 slots, before after 463. An earlier form of this change, which let its rounds ask for up to 2.6 times the rate, filled more for eight minutes while a stranger launches a market every 3 slots (1,155 of 1,920, now 1,090, before 24; with 30 other seeds 8,317 of 14,400, now 8,654), with a node that refuses more than one request a second, at 60 a minute (489 of 500, now 387, before 103), and with 300 markets in which somebody holds a position, at 60 a minute (255 of 285, now 229). When the node refuses this one list, the helper reads all seats with their owners in turns, with half of the requests of a round (`WISH_LISTS`). While the pushers have no price younger than 60 slots nobody can be filled.

**When the helper starts** (for the first time, after a crash, with its next node, or once its only node shows accounts again after 15 minutes) it asks for the wishes as soon as it has the launcher's record of every market in which somebody holds a position. A list that came sooner would be lost for the markets it does not know yet, and the next one comes 10 s later. A record that does not come holds up nobody in the other markets for long: an answer without it ends the wait at once, and when that one request is never answered the wait ends after 15 s (`WISH_PAIR`). The missing record is asked for again meanwhile, see below. Nor does it ask before an answer has shown the slot: without it no wish can be judged. Only a start waits, later nothing does (`HELPER_LISTED`). The first look may use at once all that closes have saved up, 30 requests at 60 a minute and 60 at 120: who waits at a start often has no time for a second look (`WISH_TEN`, `HELPER_SHARE`). In four markets, asked one after the other, all with 25 slots left were filled (`WISH_START`). A node that falls silent is left after a minute; whose wish ends in that minute has to ask again.

**A record that does not come.** A node can leave the launcher's record of a market out of its answers, at a start or for a market that is launched later. The helper asks for that one record again: every second for the first 6 s, then every 3 s, for a minute: one list at a time, however many are missing (`HELPER_RECORD`), and beside the first one how many markets the launcher counts: when as many records as that were shown there is none for this market, and nobody goes on asking (`HELPER_COUNT`). Anybody can make a market on the dex without our launcher; we do not serve it, and it costs two requests (`WISH_OWN`). After the minute it ends for that market. Only while the launcher itself counts a market that no answer has shown, and somebody there waits for a close, it goes on every 3 s (`WISH_GONE`); a node that shows the launcher's account and leaves out one of its records brings that about for as long as it does so. A stranger can bring it about for moments only: the count is one number for all markets, so while a market that he launches is counted and no list has shown its record yet, a market that he made without the launcher, with a wish of his that stands, is asked for after its minute too. With a launch every 25 slots that were 2 such requests in a run, without launches none, and they come out of the allowance below. Else only each round asks, every 20 s. All of it, for all markets together, comes out of one allowance: twelve requests one after the other, and after that a fifth of the rate, 12 a minute at 60 (`HELPER_ASKS`). A record that any answer has shown is used at once. With a market that becomes known the next list of the wishes is due at once, its price and its pool are read right after the first look at it (`HELPER_TWICE`), and closes may take three requests more for each, so that several that come back in one moment are served together also when others have used up what was saved (`WISH_THREE`). These requests count in the round's own like all others. A market that comes back takes requests from the others for a moment: all closes there were filled too, some up to 26 slots later than before. (`WISH_RECORD`)

**Against the helper before.** 2,156 scenes with fixed seeds were run on both: ordinary ones, every scene that a review of this change found, and new seeds. The list, the groups and what has to hold were written down before the run (`mut/frozen` on the branch `rw/saver-machine`), and all of it holds: in each group not fewer closes are filled than before, within the noise; clearly more in all; no kind of stranger brings it below; and the requests stay within the bounds above.

| closes that owners asked for | asked | filled before | now |
|---|---|---|---|
| crowds, and one after the other for minutes; the node is well | 12,167 | 10,056 | 11,649 |
| the same, the node has faults | 13,570 | 8,600 | 12,435 |
| at a start of the helper; the node is well | 5,805 | 4,919 | 5,665 |
| the same, the node has faults | 1,944 | 1,151 | 1,394 |
| the same, the node takes up to 1 or 2 s for each answer | 4,258 | 3,342 | 3,352 |
| a price, a node or the helper comes back | 1,166 | 1,010 | 1,064 |
| one market's record is missing from some answers: there | 11,734 | 9,200 | 11,625 |
| in the other markets | 6,459 | 6,364 | 6,400 |
| one market's record is away for seconds or minutes: there | 1,358 | 950 | 1,358 |
| in the other markets | 48 | 48 | 48 |
| several records are away together: there | 2,114 | 1,532 | 2,110 |
| in the other markets | 19,112 | 16,217 | 16,862 |
| several records come and go, all owners together | 1,160 | 964 | 1,068 |
| beside a stranger's wishes, or wishes that nobody can fill | 414 | 314 | 399 |
| beside a stranger's markets, made without our launcher; the node is well | 3,936 | 2,564 | 3,787 |
| the same, the node has faults | 2,208 | 988 | 2,130 |
| all | 87,453 | 68,219 | 81,346 |

In 16 of 2,093 kinds of scenes fewer were filled than before, 122 closes together. Most by far: owners who ask one after the other at 120 a minute, while every second list of the node leaves half of its rows out, 1,635 of 1,700 (before: 1,700). The others: starts with a node that takes up to 1.5 or 2 s for each answer (7 kinds, 32 closes); starts with a node that fails or leaves things out (4 kinds, 18 closes); several records missing (2 kinds, 5 closes); a price or a node that comes back (one kind, 1); beside a stranger's wishes (one kind, 1). Each is named in the log of the run. Those owners have to ask again.

A second list, 223 scenes (`mut/frozen10`), has what the first has none of: many markets at one start, and runs of five minutes and more.

| closes that owners asked for | asked | filled before | now |
|---|---|---|---|
| 10 to 40 markets launched at once or one after the other, an owner in each asks | 1,720 | 1,298 | 1,660 |
| crowds of 60 owners and more | 6,541 | 2,650 | 5,083 |
| strangers who launch, pay into loss buffers or end their markets, up to eight minutes | 12,824 | 2,471 | 9,728 |
| the same scenes without him | 1,536 | 631 | 1,162 |
| all | 22,621 | 7,050 | 17,633 |

**Who says it when it does not work.** The helper's health file has `closes`, counted since its worker began, and `listed`: whether the list comes. `filled` are wishes that it sent and that are no longer there, of any size; one that its owner took back, or dropped and asked again, after it was sent counts there too. `ranOut` are those at any price, for a dollar or more, that ran out.

**When its node shows less than there is.** The helper takes another node when no list has come for a minute, and also when for a minute the launcher's list has fewer markets than the launcher counts itself, or lacks one that it had shown (`SHORT_LIST`; the log says `LIST short`, the health file has both numbers in `launched`). What a short list shows is used meanwhile, also when every node leaves the same market out (`SHORT_ALL`). With one node there is nothing to change to. A node that says it had a fault of its own (-32603) is asked again, like one that answers 503; a refusal (-32600 to -32602, 400, 403, 413) is answered with smaller requests at once (`BAD_MOMENT`). One that says -32603 to the same request for four seconds means the request: then that too is a refusal for requests with the same markets, until one of them is answered whole (`AW6_F4_INNER`; the saver and the outsider read with the same code).

**Markets without a position** share a fifth of the helper's requests: 76 in a round at 60 a minute, 152 at 120, whose turn was longest ago first, every second place for a new one without a price. With 400 at 60 a minute the oldest mark had 17 % of its life (`HELP_IDLE`). Reckoned, not run: with 2,000 a turn is 27 rounds, 9 minutes, which is half of a mark's life at 240 ms a slot, and longer while closes take their half; so not more than that at 60 a minute.

## What strangers can cost us
Small markets: with 40 markets in each of which a stranger holds $5 and whose prices never rest, at 120 requests a minute, the large pool is served within 20 slots (`TINY`). Each market with a position takes 6 of the 100 places of a request in every look, so 150 of them already take the whole rate of 120 a minute. A limit on the number of markets at the launch keeps that away.

Everything the helper does is paid with 0.000005 SOL a transaction, and never more often than its rate allows. A stranger who wants to cause work pays more himself: a launch, a trade, or the fee of his own wish. Whoever pays one unit into the loss buffer of a market makes a crank due there: 320 such payments in 40 markets cost 20 transactions of ours, eight cranks in each (`WISH_DUST`). A creator who closes his token account after each payout gets a new one only when $5 of fees wait.

## Settings
`LEAN_KEEPER`, `LEAN_MANIFEST`, `LEAN_CLUSTER`, `LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS`, `LEAN_RPC_PER_MIN` (for each node; saver: 120 or more; helper: 120, 60 is enough for 400 seats), `LEAN_KEYPAIR`, `LEAN_LIVE` or `--live` (else nothing is signed or sent, and its node simulates each transaction: the log says `SENT … | DRY` or `REFUSED`), `LEAN_FEE_MAX`, `LEAN_FEE_DAY_SOL` (1: what a key may pay above the lowest fee in a day), `LEAN_HEALTH_FILE`; outsider: `LEAN_WATCH_KEYS`, `LEAN_PAYER_WARN_SOL`, `LEAN_PAYER_CRIT_SOL`, `LEAN_PAYER_DAY_SOL` (2).

The outsider's verdict follows from one rule: **for each market it holds the time at which it last read all of that market itself** (its account, its price, its pool, every seat in it), **and at which the seats it knows added up to what the market counts itself**. A list that leaves seats out makes that market unseen, whatever strangers open meanwhile (`REVIEW_S2`). No other market says anything about it.
- **0** only when each market was read by one of its nodes within the last minute and added up within the last two, the lists had something in them, and nothing was wrong.
- **2**, somebody has to come now: a market, or the lists, that nobody has read for a minute ("nobody has seen everything for ..."; also a market with positions that has no record of our launcher, and an empty or failed list, so it says 2 until the first market is there); a pool past its stop, a seat broke or under his margin, or a mark far from its price for longer than a saver needs. It is the time in which it was so, in sum: when it is well in between, that takes off as much as it was well, and no more (`ON_AND_OFF`). What a stranger can do, pay something in, mark a seat, close a small one, does not start it again; a marked winner only gives the pool until 100 slots instead of 60, because he may be let go a while after that (`STOP_MARKED`: 2 after 115 slots). Nor does a crank: it takes off twice the slots that the relay gives for the way that the mark really went. So somebody who cranks every 50 or 95 slots does not hide that nobody saves (`REVIEW_S3`: 2 after 245 and 159 slots). Who cranks every 25 slots gets the mark on at half of the pace that is possible, as a slow saver does, and of that nothing is said. A mark that waits for its pool, or for the next agreement of the pushers, is no reason. **It can say 2 while a saver works**: a stranger who hands a pool past its stop one unit after each close keeps it there, and a unit is no progress. It did so in 35 of 1,401 random worlds with a saver, when none had been let go for 60 to 100 slots, though one of the winners was marked or closed at least every 49 (and in 34000049 of a later run, at least every 17). Look whether the winners are marked and closed (the saver's log says so); then nothing is to be done.
- **1**: one of its nodes does not show a market that another one shows (which), prices are old, more than 400 seats have a position, a pool is past its stop for 900 slots though somebody is let go all the time, the mark of a market without positions is older than half of its life (the helper stands), a key runs low, pays more than 2 SOL within a day or its balance can not be read, or money leaves a loss buffer.

Saver and helper write facts about themselves, no verdict. `nodes` in their health file has a line for each worker; `sinceLookMs` is the time since a look showed anything at a slot that had grown, and the only thing to end a process for; `unread` names the markets with positions that were not read for a minute. That is for the outsider to judge, not a reason to end a process that serves the others.

## What they remember
Nothing here decides whether somebody is served (who had a wish filled lately only comes later). A restart loses nothing but the time that it takes ("When the helper starts").

| field | what for |
|---|---|
| `Reader.rows`, `Reader.marks`, `Reader.pools` | the newest answer about each portfolio, seat and market; never an older one |
| `Reader.places` | where the accounts of a market are: they never change |
| `Reader.slot`, `Reader.slotMs`, `Reader.moved` | the newest slot of its node, when that grew last, and whether it ever did |
| `Reader.means` | the markets of a request to which the node said -32603 ("internal error") for as long as we asked: with one of them in it that is a refusal, until a whole request is answered |
| `Reader.cfgs`, `Reader.others`, `Reader.sought` | the configs of our launcher for our exchange and those for another one; when the record of a market was asked for last |
| `Reader.read`, `Reader.shown`, `Reader.whole` | when all of a market was read last, by itself, and when its seats added up |
| `Reader.listed`, `Reader.listMs`, `Reader.listing`, `Reader.more` | when all seats were listed; one list at a time; a market whose price has to be asked for in a second look |
| `Reader.empty` | the markets without a position, as last read |
| `Reader.said`, `Reader.lookMs`, `Reader.stats` | one line of the log a minute for each thing; facts |
| `Saver.due` | since when each thing is due, when it was sent first and last, and how often: for the fee, the company in op 22, and so that its effect is seen before it is sent again. Gone when the chain does not show it any more |
| `Saver.hash`, `Saver.asking`, `Saver.count`, `Saver.sends` | the blockhash, for 10 s, and one question for it at a time; no two transactions have the same bytes; facts |
| `Saver.short` | whether more was due than fitted |
| `Saver.jobs` | what was due at the last look: those for whom it was sent are read |
| `Saver.halves`, `Saver.halvesMost` | halves of a refused op 22 that this look has sent, and how many it may: the next look counts them as its own requests |
| `Nodes.calls`, `Nodes.asked` | how many requests were made |
| `Purse.any`, `Purse.kept`, `Purse.ms` | what is left for fees above the lowest, and when that was counted last |
| `Lanes.is`, `Lanes.at`, `Lanes.each` | the workers of now, the node of the helper, and how to end each |
| `Helper.records`, `Helper.counts`, `Helper.stale`, `Helper.pays` | the launcher's records, how many it counts, records that say too much, payouts: all read anew in each round |
| `Helper.turn`, `Helper.had`, `Helper.turns` | the markets without a position that this round reads, and which round each was in last |
| `Helper.known`, `Helper.missed`, `Helper.wishMs` | whether the list of the wishes came, how often in a row it did not, and when it was asked for |
| `Helper.lost`, `Helper.lostMs`, `Helper.finding` | markets with positions whose record has not come, and since when; when they were asked for last, and whether that request still runs. A restart begins the minute anew |
| `Helper.ended` | whether this worker was replaced: then its round ends |
| `Helper.no` | seats that owe more than they have, by the program's word: nothing is sent for them until that changes. A restart learns it anew, with one refused transaction for up to six of them |
| `Helper.asks`, `Helper.asksMs` | how many requests for such records may go now, and when that was reckoned last. A restart gives twelve |
| `Helper.knew` | how many markets the last list of the wishes could name: with one more the next list is due at once |
| `Helper.told`, `Helper.toldMs`, `Helper.shortMs` | how many markets the launcher counts, when that was read, and since when its list has fewer |
| `Helper.ever` | every record of a market that any answer has shown: it never goes away. A restart reads them anew |
| `Helper.restMs`, `Helper.aidMs` | until when a round rests that asked for more than closes leave it, and when a look for closes last showed something or their list said that nobody waits. A restart begins with no such round |
| `Helper.wishSlot`, `Helper.wishSlotMs` | the slot that the last list of the wishes named, and when it came. A restart asks for that list first |
| `Helper.credit`, `Helper.creditMs` | how many requests closes may use now, and when that was counted. A restart gives them the half of a minute |
| `Helper.spent`, `Helper.own`, `Helper.full` | how many requests closes took so far, how many the last round took for itself, and whether somebody had no place in the last look. After a restart closes have half until the first round is over |
| `Helper.sent`, `Helper.served` | whose wish was sent for; who had one filled within the last 2,500 slots, so that he comes after others. A restart forgets it: then he is first once more |
| `Helper.stood` | whose wishes the last list showed: read anew with each list |
| `Helper.closes`, `Helper.began`, `Helper.counted` | how many were filled and ran out since the start; facts |
| `Reader.newly` | portfolios that only the list of the wishes names |
| `Outsider.seen`, `Outsider.sol`, `Outsider.beganMs`, `Outsider.learntMs` | what is wrong, for how long in sum, and in which slot its market was judged last; the balances of the keys and what they paid within a day; when the markets were listed last |
| `Bench.seen` | when each market was read last by any of its nodes; a market is never forgotten, also when a worker begins anew |
| `Outsider.keys`, `Outsider.warn`, `Outsider.crit`, `Outsider.day`, `Outsider.drains`, `Drains.had`, `Drains.bare`, `Drains.falling`, `Drains.unlocked` | settings; how much each loss buffer had within the last hour, and who has a position and next to nothing locked for it |
