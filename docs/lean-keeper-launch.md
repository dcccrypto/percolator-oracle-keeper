# The keeper of the public launch (`LEAN_KEEPER=launch`)

`src/lean/rewrite/launch.ts`, `seats.ts`, `winners.ts`. For the closed dex of the public launch: only the RiskController opens portfolios there, so each one is a pool or a seat, every position is against its market's pool, and a wallet can not trade with the Core directly. Whether a dex is closed is byte 7 of its account; it is set when the dex is made (op 26 of the RiskController) and never changes. In an open dex the keeper says so in the log and health (code 1), and closes a wallet without a seat only once it is broke. `LEAN_KEEPER=full` (or nothing) starts `keeper.ts` instead, which also takes positions over between users ([lean-keeper-rewrite.md](lean-keeper-rewrite.md)): that is the one for an open dex, and it can not work in the closed one.

## Why it is small
In a pool every position sits in a seat of its own with one market, and a side is worth at most a fifth of the pool. So a position never needs a new holder: it is closed against the pool. No portfolio or money of ours, no journal, no order in which a refusal could move somebody back.

| who | how | in one transaction |
|---|---|---|
| below the line of his pool: on a market of a user a quarter of the way from the maintenance to the opening margin (12.5 % with 10 and 20), else the maintenance margin. The feed's price counts when it is better for him, but on a market of a user not once he is below the maintenance margin at the mark | op 22 `CloseUnder` of the RiskController: closed whole against the pool at the worse of (mark less the liquidation fee) and the feed's price. On a market of a user the pool takes contracts over if its money carries them | 7 seats |
| broke | Core Op 12: closed, the buffer pays what is missing | 24 |
| wins from a pool on a market of a user that lost more than a fifth of what it has left, or whose own position is worth more than half of its money | op 21 marks the seat, op 16 fills it at the first price of our pushers at least 15 slots later. The gain is his | 8 and 3 seats |
| a side of a pool on a market of a user is worth more than half of the pool's money (possible from two and a half times the price at which it was opened) | op 23 closes the largest long seat against the largest short one, down to that half, without the pool and without a fee. A pool with as many longs as shorts loses nothing while the price runs, but when one side leaves then, it takes its place. `S_TWO`: to eight times the price a side is worth 50.8 % at most | 3 pairs in a round for each pool |

Anybody may send all of them. Op 22 leaves a seat alone that has enough margin, so a gift can not spoil it for the others. A pool whose program does not know op 22 (it answers 123) is asked again after 10 minutes and served with Op 12 meanwhile.

## A round
1. One read: clock, key, launcher cfgs, the markets with positions or a pool and those of the last two minutes, with their price accounts, new launches, the pools (the largest markets in the first part). The other markets are empty and have no pool, so nobody can open there: 48 of them in each round, in turn (up to 144 when there are thousands, and up to 200 while there are some that were never read: once each, after a restart or when somebody launches hundreds). A market that has positions and whose pool is not known is asked for its pool in every round before all others, so a crowd of empty markets hides none (`R_BLIND_*`, `R_COST`); then seats: those with a transaction on its way, the portfolio of the pool where somebody is near his margin, and in the places left over those near their margin and the others, who was read longest ago first. Parts of 100 accounts; the first is asked for twice, any other may fail.
2. Prices: every market whose mark is away from its feed, 6 or 7 in one transaction, all transactions at once. First the markets where the buffer would pay if the mark were at the feed's price now (at most 25 % away: a mark moves 10 % a minute, and a small short on a token that rose 50 times is not next), by how much, and every third place for the one of them that waits longest; then the 8 largest and those that wait longest in turn. With `LEAN_WS_URL` new prices start this at once, those of the same moment together. 60 markets that move 0.3 % together are there after about a second (test `A_SIXTY`). A price of the pushers older than 60 slots moves no mark further where the pool loses by it, or where one side is already too large: op 21, 16 and 23 need a price younger than that, so the mark would run ahead of the stops of the pool. Then the mark waits for the next post, and the winners that are due are told as code 2 (`G_OLD_*`; bench `SEAT_OLD_*`: a price that rises to six times, each pusher posts every 125 slots and one of three is away: before, the pool had 25 % of its money left, now 99 %). A mark that would get older than the market allows is renewed all the same.
3. Closings: by what the buffer would pay after another 10 %, or at the feed's price when that is further away (25 % at most) (`atStake`), whole transactions compared with each other. Whoever is closed was read in the same round. At most 10 transactions, or what the budget allows in one second if that is more: more than the node takes at once is refused, and refusals slow down every round after it. A small budget sends them in waves (2 at a time for 60 requests a minute, 20 for 600), and a 429, or four seconds of sending, ends the round.
4. Pools over the line where their winners are closed: marks and fills. Fills, marks and op 23 have a third of the transactions each for certain, and what one does not need is for the others (when a whole market rises, twenty pools need op 23 in the same moment). Of each, two thirds go to the pools with the largest position, the rest to those that were served longest ago; in each the largest seats first. A seat is only marked while the pushers' price is young (60 slots): without one nobody could fill the mark, and its owner could not leave. The pools' accounts are read in every round while they are half way there, else every 30 s. Whether a seat is marked is read from the seat. After a restart the keeper asks for the marks again; the program refuses those that stand, and the seats then say since when. In the tests a pool's winners are closed 20 to 45 slots after the keeper sees that it is over the line (`S_PUMP`: 43), up to 60 when many pools or a hundred winners are due at once: 15 slots have to pass by the rule of the program, and the pushers post about every 25.
5. Only when the budget has room: dead places, gains of ended markets, losses that somebody's gain waits for (not while the price is still more than 1 % away), the pools' cranks and records, fees.

Pause: 1 s while somebody has to be closed or a mark is on its way, 3 s with positions, 5 s without. Longer when the budget is used up or the node refuses. Following prices faster than that, and markets without positions, only use the first quarter of the budget; the rest is there when somebody has to be closed. While nobody has to be, or will be when the marks reach the feeds' prices, and less than three quarters are left, the rounds take as long as the budget needs to fill up again, 8 s at most. (An empty market's price is renewed before it gets too old to trade at: on a user's market every 22 minutes, with other terms from every two minutes on. 120 of the second kind leave 98 % of 60 requests a minute, `A_SHORT`; below three quarters they wait too, 10 minutes at most.) One 429 now and then changes nothing; three in 20 s that are a quarter of all requests are a limit, and the pace follows what the node answers.

## What goes wrong and what happens then
| | |
|---|---|
| one of 24 is refused by the node's simulation | he leaves the transaction, the others are sent again at once |
| somebody heals one of the 24 between simulation and landing, so all fail | what was sent and shows no effect goes again after 10 slots (before that it may still land), in twelves, then sixes, threes, one by one. Each time costs him what the trader owes |
| the node refuses requests: it takes the first ones of each round and refuses the last | closings go first then, prices after them: a mark that waits costs nothing. With prices first the same closing was the refused one in every round while the mark went on (`U_LAST`). The price of it: with 10 full markets falling a mark that was due waited 47 s at most, 67 s with 96 markets of a stranger beside them (19 and 40 s with prices first) |
| op 22 is refused, or fails on chain, because of one seat | the same seats go in threes, then one by one, each time in the next round. He who is refused alone is asked for in the next round twice more, then after 20, 40 and 80 slots (10 once the price has moved 0.1 % against him), so that one whom the program always refuses does not use up a small budget (`A_AGAIN`) |
| op 22 shows no effect after 10 slots | the node is asked what became of it: lost, or no answer = sent again now, also when the node that shows the seats is late (`G_LAG_LOST`), in smaller company after three losses while others landed or after six; landed = the program left him alone, and he waits longer each time, up to 80 slots, but only 10 again once the price has moved 0.1 % against him |
| somebody is below the line at the mark, but not at the feed's price | the program would leave him alone: nothing is sent until the feed says so too, or until he is below the maintenance margin at the mark: from there on the program closes him on a market of a user whatever the feed says (`U_BOUNCE`; before, a price that jumped up for a moment each time carried him until he was broke) |
| a list of accounts comes back incomplete, without an error | nobody with a position is forgotten until his own read says that he is gone. The positions in each market are compared with those in the book: when some are missing, the list is asked for again after 8 and 16 and then every 20 s, and after three lists health says so. A pool or seat that a list left out is read by its own address, and taken back with that read |
| the node refuses to read somebody again who was asked for | most likely he is closed: the others go first, and he is asked for again once he was read, or after 40 slots (`R_UNSEEN`). At 2 requests a second one closing in six was sent for nothing before |
| a price transaction gets lost | sent again after 8 slots, after the fourth time by itself |
| somebody else is short, so the pool holds the other side of only a part of the longs | on a market of a user the pool takes the rest over as far as its money carries what it holds after it (`C_FLIP`). On a public feed op 22 closes only the part, the largest first, and Op 12 the rest once broke |
| a transaction does not land | the node is asked after 8 slots what became of it. No answer is no loss: it is asked again until there is one. What the chain does not know was lost: the next one for that market offers four times the priority fee, on a new blockhash, from 5,000 up to `LEAN_FEE_MAX` (1,000,000 micro-lamports a unit: 0.0004 SOL for an urgent transaction, 0.0014 for another one). One step for all that were sent at the same fee; one step down after each minute without a loss. For a price update two losses in a row, or three of the last ten, make a step: every node loses one now and then (one in twenty cost 0.6 SOL an hour with nobody in trouble). One that the node shows later after all is no loss any more: when none is left, the fee is the first one again (`G_LATE_*`), and for that market we wait longer before we call one lost (40 slots at most). A price update takes nothing back that a closing raised. Only transactions that land pay. Health says which market, the fee and how many were lost (`R_FEE_*`). When the node refuses the question it is asked again after 2 s, then 4 s and so on up to 30 s, but for no more than a twentieth of the budget (`G_STATUS_429`), from a node that has a limit and is at it after 15 s |
| somebody pays more than the cap for each block | nothing of ours lands there: health code 2 within 15 s. Raise `LEAN_FEE_MAX` |
| a side is worth more than half of the pool's money, and seats of the other side are below their line | op 23 goes first. Op 22 waits for it where the pool would take a place over, until no pair was closed for 10 slots, counted from the first op 23 that was sent there, 60 at most, also when the side is well for a moment in between (`R_ORDER`, `R_ORDER_MANY`: with 5, 20 or 80 on each side at 6 times the price the pool has 41, 46 or 45 % of its money at risk at most; with op 22 first 110 %) |
| the node answers a transaction late, or never | the round waits one second for its answers and goes on; what is still on its way is not sent again until its own limit, 3 s for urgent ones (`R_LATE`). Before, one answer in a hundred kept everybody else waiting: 60 full markets in a slow fall at 25 requests a second waited 17 to 25 s, now 13 to 16 |
| a seat was closed and its account is gone | its record still says that it is open, and the pool's owner can not take his money out: op 6 cuts it, found by the scan of the records (`R_RECORD`) |
| op 22 is refused because of the price or the relay (106, 1052, 300 to 305, 960 to 983) | that pool is asked again after 3 s, the seats stay together |
| somebody is refused every time | he is tried again, by what is at stake like the others, but never two who were refused in a row while others wait (`G_DUST_REFUSED`), and whoever was only in bad company goes before those who were refused alone |
| an account was closed since the last scan | the read before the closing says so: it is left out |
| a node knows no account of a market | an answer of an older block says nothing. A newer one for 2 minutes: the market is dropped, and looked at again after every scan that has its record |
| a Pyth feed is less sure of its price than the relay allows | no crank is sent, health says so |
| the node does not know the blockhash | signed again with a new one, at once |
| the key can not pay for one transaction | nothing is sent, health code 2. Below 0.1 SOL only what is urgent and what frees a market whose orders are all refused |
| an answer without the account of a seat is older than the position | it says nothing: asked again in the next round |
| more markets than `LEAN_MAX_MARKETS` | those with the largest open interest are served (or what the seats that we know hold there, or gains that wait to be paid in an ended one), then those with a pool, then the newest. Those that are left out and have seats are read first in the free places of each round, so one where somebody opens is back in the next rounds. Health code 2 and an ALARM in the log, with how many are left out, how many of them have positions, and the first names |
| strangers' markets with little money whose prices jump all the time | the markets with less than half a percent of all positions and less than $1,000, where no buffer would pay, share one transaction in a round, those that wait longest first; when less than three quarters of the budget are left, a twentieth of it (6 transactions a minute at least). So the budget is there when the others fall (`U_DUST`: 96 such markets with $2 or $120 a side, five full ones fall, 60 requests a minute: $0; without this rule $50 to $243). A stranger with as much in his 96 markets as all others together ($96,000 of positions) uses more than half of the budget; the buffers still pay $0, because closings go before prices (`U_DUST_500`) |
| a stranger launches one market after the other | the list of launches is read at once while three quarters of the budget are left and nobody has to be closed, else every 40 s (`U_NEW`) |
| the owner of a portfolio has no account (every pool's) | asked for once a minute, not in every round |
| the program refuses to fill a mark | the next time only the pool's part is asked for (op 16 with `[16, 1]`), so that nothing its owner asked for can be in the way, then all again (`G_FILL_PART`) |
| the pushers are silent while a seat is marked | the mark can be filled for 150 slots; after that it is made again |
| the owner of a marked seat had asked to close more than the pool closes | op 16 closes the pool's part and leaves the owner's wish. The keeper settles that one too, from a price 15 slots after it on: at the first price that does not hold the owner's worst price it ends (`C_WISH_PRICE`); while the pool has no money for the rest it stays, and is tried again after 5 and then every 10 s, for 150 slots after the wish: later no price fills it, and only its owner can drop it (`C_WISH_ROOM`) |
| a part of the read, or a scan, fails | its accounts are left out of this round. A feed's price still counts for 10 s, and gets older meanwhile |
| an answer never comes | the main read is asked for again after 1.5 s and a third time after 4.5 s, never a third time from a node that says it has too much to do. The last blockhash serves on after 1.5 s, up to 45 s old |
| one of several nodes is behind | whatever it shows, nothing goes back: what is known already takes the place of an older answer (prices, pools, seats, marks, configs, portfolios, markets, messages of the websocket) |
| an answer names a slot that can not be there yet | it is not used, and its message neither. Three in a row over two seconds are believed, unless good answers come between them (`G_TWO_NODES`). If all answers of 10 s are far below the newest slot, that one was wrong, and everything is read anew: seats, marks and pauses too (`G_RESET_*`). A message of the websocket may be up to 300 slots ahead of the answers: its price is used, the clock stays (`G_WS_AHEAD`) |
| an answer has fewer accounts than were asked for | it counts as failed: the missing ones are not gone |
| one answer says that a new market is not ours to serve | asked again at once; only a second answer of a later block is believed |
| the machine's clock is set | nothing: the keeper's clock starts with the time of day and then only runs forward |
| the keeper restarts while a seat is marked | the mark is read from the seat, and he is closed, also when his pool is well again |
| a winner is marked, and the market still owes him his gain because losers were not settled | they are settled first (the program refuses his close until then), whatever the budget says, however little each of them owes, and again after 5 s when the price moves on (`B_OWED`, `G_FORCED_REFRESH_*`; else once a minute) |
| somebody else marks a winner (op 21; a price server does when we are silent), and his pool is well again right after it | op 21 writes in the pool's book. When the book of a pool changes that is half way to its line, or whose book says that it was, its seats are read again, every 10 s at most, and the mark is filled like one of ours (`G_FOREIGN_MARK_*`, `G_MARK_AGAIN`) |
| the pushers are silent while the price falls | the mark follows their last price until it is 140 slots old, but only 60 where the pool loses by it (see above), and op 22 closes at it for 140 (the program takes 150, `C_OLD_FEED`). Winners are marked and filled only on a price younger than 60 slots |
| a launch is begun and never ended, a thousand times | up to 15 are looked at in every read; when more wait, each is looked at after 2, 4, 8 s and so on up to a minute, and half of the places are for the newest |
| a market has ended | it is served until its fees are paid out, 10 minutes at most |
| a node says that somebody's account does not exist | he is left out of this round's closings and asked for again in the next one; only a second answer is believed |
| a loss buffer falls by more than 2 % within an hour | nothing is done: health code 2 and an ALARM in the log |
| somebody who is not the pool has a position of $10 or more and less than a twentieth of its maintenance margin locked, for a minute | nothing is done: health code 1 and an ALARM in the log with his portfolio |
| a pool has no money left to take a seat over on its own side | a long is closed against a short (op 23), without a fee (`U_ALLY_true`: $0). If nobody is on the other side he is closed once he is broke (`U_ALLY_false`: a short of $500, the price rises by 25 %, the buffer pays $20.75) |
| the last position of one side was closed broke by the Core, so the pool or a seat on the other side keeps units that are worth no contract. While a seat has them the Core refuses every order in that market; those of the pool are also cleared by the next order | these units are cleared in the next round (Op 13), also when the budget is used up, and the record follows (op 6): orders work again after 3 slots, the record after 31 s (`U_DEAD_*`). After 12 s without that: health code 2 and an ALARM in the log |
| the price of a market is too old | nobody there can be closed: health says so |
| a token is worth so little that a step of the mark is less than one unit | no crank is sent for nothing: code 1 and an ALARM in the log (`G_FLOOR_50`: after a fall of 99.5 % from a price of a cent) |
| the node counts requests in another way than we do and answers 429 to a few | the pace does not fall below four fifths of what the node has just answered in two seconds, so a short burst of refusals does not slow down the closings after it |
| the buffer does not cover a debt | the program ends that market: ALARM in the log |

## Health: what is due and not done
Health code 2 does not depend on why something fails. In each round the keeper lists what the chain shows as due, each with its own clock, which starts with the read before the one that shows it, and only stops when the chain shows that it is done:

| `what` | due when |
|---|---|
| `under/<portfolio>` | below the line of his pool (half a percent of it, so that rounding is no alarm), or broke. Not on a public feed while the pool holds nothing on the other side: nobody can close him there before he is broke |
| `winner/<portfolio>` | wins from a pool that is over its line, and is not marked. Also while the pushers' price is too old to mark him: nothing can be done until they post, and that has to be known (`G_OLD_STOP`) |
| `forced/<portfolio>` | marked, and a price is there that can fill the mark |
| `two/<market>` | a side is worth more than half of the pool's money by more than a twentieth of it, and there are seats on both sides |
| `dead/<market>` | units that are worth no contract, so every order is refused |
| `mark/<market>` | the pushers' price is young, and the mark is 1 % or more behind and has not moved, or older than the market allows (then anybody can end it) |
| `pool/<market>` | positions are open, and the keeper does not know the pool |

What waits for more than 12 s is code 2, so it is told within 15 s (`R_HEALTH_*`: sends refused with 503 or 429, transactions lost, op 22 refused, each also while somebody else moves the mark). The health file has it as `undone: { code, slots, count, work: [{ what, market, slots }] }`, the longest first, 20 at most; the price servers use the same names in their own check, which reads the chain itself. When the node takes nothing, the reasons say since when and what it answers.
Not in the list: a market whose pushers are silent or whose relay the guardian stopped (the program refuses everything there; health names it as before), and a Pyth feed that is not sure enough of its price or ahead of the chain's clock. Seats under $10 and markets with less than half a percent of all positions and less than $1,000 are told as code 1: anybody can have hundreds of them, and they are served last. Code 2 also says when no round worked for 15 s.
In a crash with more seats than the budget can close at once the last ones wait longer than 12 s, and health says 2 then. That is meant: work is waiting.

## Limits
Terms of the launch: 20 % initial and 10 % maintenance margin, the mark moves at most 10 % in 150 slots (36 s at 240 ms). A side of a pool of $50,000 is at most $10,000. All seats of a market at 5x, opened at one price, pass their margin in the same moment, and are broke 150 slots later.

Tests `U_CAPS_*` (`e2e/under.test.ts`, slots of 400 and of 240 ms): full markets, all longs at 5x, a fall of 30 % at once, a node that refuses everything above the budget. Paid by the buffers:

| markets, dollars for each seat | seats | 60 requests a minute | 600 |
|---|---|---|---|
| 1, $1,000 | 10 | $0 | |
| 1, $100 | 100 | $0 | $0 |
| 3, $1,000 | 30 | $0 | |
| 3, $200 | 150 | $0 | $0 |
| 10, $200 | 500 | | $0 |

Nobody was closed broke. At 5x a trader who holds through such a fall loses his margin: he is closed at the feed's price, not at the mark that is still on its way.

Tests `L_CAPS_*` with Op 12 alone (what is left when a pool's program does not know op 22): full markets, all longs with 21 % margin, a fall of 30 %, a node that refuses everything above the budget. Paid by the buffers:

| markets, dollars for each seat | seats | 60 requests a minute | 600 |
|---|---|---|---|
| 1, $1,000 | 10 | $2.68 | $2.68 |
| 1, $100 | 100 | | $2.68 |
| 3, $1,000 | 30 | $8.04 | |
| 3, $200 | 150 | $8.04 | $8.04 |

Those are for slots of 400 ms and a post every 10 s. The mark follows in steps, and a step that goes past the point where somebody is broke is paid by the buffer whatever the keeper does: with slots of 240 ms $137 for each full market at a post every 10 s, $29 at one every 5 s. Op 22 does not have this cost.

### At how many markets it stops being safe
Measured with `bench/run.sh ... spec` (bench/README.md): every market full (20 seats of $490 at 5x), all fall together, at once by 30 % and slowly by 24 % in 150 s, 400 ms slots.

Eight runs of each size (seeds 7 to 10 of both falls: other delays, other lost and late answers), on b733050c. "All well" is the bench's own rule in every run: the buffers pay nothing, everybody is closed, nobody waits more than 1.5 times as long as with the best plan for half of the requests, and the traders lose no more than with that plan and a tenth. The buffers pay $0 in all 96 runs, also in those that fail.

| requests a second | full markets with all well, longest wait | next size tried |
|---|---|---|
| 1 | 10, 59 s (5: 21 s, in one run twice as long as it had to be) | none on this version |
| 2 | 20, 71 s (15: 44 s; 10: 20 s) | none on this version |
| 4 | 20, 30 s | 30: two of the four slow falls fail, the traders lose $10,805 where $7,497 was possible, 62 s (66 s in a sudden fall) |
| 10 | 75, 53 s (50: 33 s) | none on this version |
| 25 | 150, 46 s (100: 25 s; 60, the launch: 17 s) | none on this version |

Health code 2 says so before it happens: it counts the transactions that would close every seat of $10 or more (7 in one) and compares them with what the budget allows (`safeLoad` in launch.ts: 30, 45, 60, 150 and 300 at 1, 2, 4, 10 and 25 requests a second). With 20 seats in each market that is 10, 15, 20, 50 and 100 full markets: at 2, 10 and 25 a second earlier than the table, on purpose, because somebody waits for about a minute there. 200 markets are more than one keeper is for: a second one with a budget of its own.

The bench's node answers all that the budget allows. One that keeps only 20 requests in store and refuses the rest is harder (`U_DUST`, `U_CAPS`): at 60 requests a minute 6, 10 and 20 full markets cost the buffers $0, and take 76, 124 and 254 s. (10 cost $1,170 with prices before closings; 10 with 96 small markets of a stranger beside them $2,422, now $0.)

More than that at once is served by size. 20 full markets of $10 seats (20,000 seats in 36 s) are more than 600 requests a minute can close: the largest go first, the buffers pay for the rest. The scan that finds new seats reads every portfolio of the dex (904 bytes each) at most every 20 s (every 40 s when the budget is used up; the mark needs 72 s to use up the margin of a new 5x position) and gives up after 20 s; it has been tried with hundreds, not with 20,000.

## Settings
`LEAN_KEEPER=launch`, `LEAN_MANIFEST`, `LEAN_CLUSTER`, `LEAN_RPC_URL`, `LEAN_KEYPAIR`, `LEAN_RPC_PER_MIN` (60 on the shared devnet node), `LEAN_WS_URL`, `LEAN_MAX_MARKETS` (default: as many as requests a minute, from 200 to 2,000), `LEAN_FEE_MAX` (highest priority fee, micro-lamports a unit, 1,000,000), `LEAN_HEALTH_FILE`; without `--live` (or `LEAN_LIVE=1` off mainnet) it only says what it would do. `LIQ_*` and `LEAN_USER_*` are not used. A websocket that is refused is opened again after 2 s, 4 s and so on up to a minute; `LEAN_WS_URL=off` where the node allows none. The key needs SOL for fees and nothing else.
Closes that a trader asked for on chain (op 15, then 16) are filled by the pool's seat keeper, another process, or by the trader's browser.
Winners are only closed on markets whose price our pushers make, not on a market of a user with a Pyth price.

The program files of the tests are the certified Core of percolator-lean `rw/closed-dex` 648a730b2 (sha256 baf7946f) and the certified RiskController of `rw/pool-orders` 30b0b6f3e (c34e, sha256 feda1b01); the others are the certified ones of 242dbdd5f; their hashes are in `src/lean/rewrite/e2e/programs/SHA256SUMS`.
A trader who is broke in one market and has an unpaid gain in another is closed like anybody else: seats have one market. `LEAN_KEEPER=full` books the losses that pay such a gain first.
