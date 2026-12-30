# One way to a price

The price robots, the orders feed and "how much may be open" all stand on this folder. The create page counts depth and cap the same way.

**Whom it trusts.** Decided on 26 Dec 2026: we read the pools through the provider we pay for. Places 1 and 3 are both Helius, with two keys of one account; place 2 is api.mainnet-beta. **So Helius is trusted: if it is wrong at both places the price is wrong, if it is late at both (say 40 slots) the price is that old, and if it is away there is no price at all.** With three different operators the same code trusts none of them.

**What it withstands.** Any ONE of the three places alone may lie, lag, hang or refuse, for any time, while honest ones refuse now and then or are held back by our own limits: no wrong price. Slots of 200 to 600 ms. A restart at any moment. Outside of that the answer is *no price*. Inside of it the answer may be *no price* too, see 6.

**1. Strike out any one.** `strike.ts` makes every number. It counts when it holds whichever ONE provider is struck out: it lies between the lowest and the highest that the others have said, for each of the three; and if somebody then stands alone, there is no number. The wrong one is among those struck out, so the number lies within what the right ones have said. Two that say the same, and the middle one of three, are cases of it. There is no tolerance between providers. **Who has not spoken has said nothing**: that a provider is late, refuses, or was not asked because of our own limits is never taken for a word. All words of one question count: a provider that was asked before and after another one spans what that one says. Where the rule leaves a range, a buyer pays its top, a seller gets its bottom, the robots take its middle.

**2. Own word.** For an order each provider is asked for its newest slot after the order came, and its state counts from 6 slots after that one on. Slots of two providers are never compared. The robots' looks, each 3 s, ask for no slot; so a look serves only orders that came 3.6 s before it was asked (6 slots of 600 ms).

**3. Time only asks.** Every clock here says when to ask again, none makes a number. After 9 s an order has no price.

**4. The robots' price** is the mean of the looks of the last 20 s: at least three over at least 8 s, so there is none when the newest is 15 s old. Two pools must agree within the feed's spread; of three the middle one counts. No rule judges a move. The program moves a market's mark towards it in steps, and compares what is open with the room below when somebody opens.

**5. One picture.** All pools of a token come in one call, of one slot. Anything missing: that picture says nothing. A pool that a whole picture shows dead is another thing: "A dead pool" below. For the depth the tick arrays (bins) around the price come with them; where a provider gives few accounts a call, in parts: they do not move with the price. An answer is unpacked to 16 KB for each account asked and no further.

**The room**, USD a side: `min($20,000, own + min(own, 0.05 % x fee/25 bp x 24 h DEX volume))`, where `own = 0.11 % x fee/25 bp x counted depth`. A fee of over 25 bp counts as 25.
* **What it binds: an opening, at that moment.** The orders feed sends it with each price, or the market's own cap when that is less (`src/lean-orders-feed.ts`). When somebody opens, the program takes what is open on each side with the new order in it, at the mark of that moment, and refuses when one side is over it (percolator-lean, `PoolOrders.lean` `capGate`).
* **What it does not bind.** A position from before: it grows with the price, past the room, and stays open. A covered close: the program does not compare it. A wallet, a token or a day: it is one number for a side of a market, and a second market on the same token has the whole of it again.
* **It is not a bound on what somebody wins who moves the price of the token's pools.** Some ways worked out, with what each assumes: `scripts/room-examples.md`. What a pool of ours can lose is the matter of the program's loss book, measured there and not proved: percolator-lean `companions/docs/pool-orders.md`, "Known limits" 1.
* the volume's part ends where it reaches `own`, the part of the depth that is there now (`room-volume.test.ts`). The volume is DexScreener's of the last 24 hours: it stays when the money has left, and anybody can make it with himself. A dollar of fees, by the fee that we read (PumpSwap is taken as 25 bp), makes 20 cents of room, over 25 bp less; on devnet no fee is weighed, and at 1 bp it makes $5. Paid once it counts for 24 hours, and who owns the liquidity has fees back. When the deepest of three pools is made as small as the two others, more of the volume counts for them: the room can grow by it, to twice `own`.
* counted depth: only of the pools that somebody has to move to move the price that we use: one of one, both of two, **of three the two smallest** (the middle price is theirs). The volume counts in the part that this is of the depth of all. Of a pool it is twice the smaller side, in USD. Of an ordinary pool that is all there is in it. Of a pool with steps it is what an ordinary pool would hold that is nowhere harder to push within 25 % of the price. The fee is the lowest of the listed pools, and counts up to 25 bp; of a Meteora DAMM v2 pool whose fee falls with time or with the price it is the least of its schedule (it was read as none, so such a token had no room by its depth: 1WIN, $631,000 in the pool and 1 %, 30 Dec 2026).
* the providers' words on it are struck out as in 1. It is read once a minute, later when a reading itself takes longer. A word counts for 2.2 minutes from the end of its reading; where a provider gives few accounts a call, the first part of a reading is some seconds older. So after that time the room has followed money that left, also when one provider refuses or stays at the old depth. Each reads in its own time; the third is asked when what the first two said will not last 15 s more, looked at every 5 s. No number: no room (devnet: the floor). A minute that one wrong provider could not have made so low alone is remembered: two words within 5 %, or a third one that settles it. The room follows the least of the last hour, falls at once and rises by 10 % of the target an hour, in such minutes and no others. At the first such minute after 59 or more without one it starts from nothing, as when the store was lost.
* devnet: a floor of $200, because its money is not real. Mainnet has no floor.
* devnet, **the orders feed**: `min(the feed's own cap, max($200, own + min(own, 0.05 % x 24 h DEX volume)))` with `own` = 10 % of the counted depth, at once: no fee weighing, no $20,000, no hour's memory. The program has limits of its own beside it, by the money in the market's pool. Settings `OF_ROOM_SHARE`, `OF_ROOM_MOST_USD`, `OF_ROOM_LEAST_USD`, `OF_ROOM_RISE`, each a finite number in its range or the feed does not start. What is remembered of the depth carries the chain and the limits it was made under; under others it is not taken. On mainnet (by the genesis hash) they are not read, and `limitsOf` gives the reviewed numbers whatever it is handed.

**After a stop.** When the chain has stood its pools have the prices of before until somebody trades in them, and who knows the price elsewhere wins from our pools: by a new order at the old price, and on the losing side by a close at it. So a provider whose newest slot rose by less than one in 4 s over a minute has no word on prices until 60 s after it goes on again (`nodes.ts`, `hear`). **A stop that nobody saw counts too:** when a provider names a new slot and its chain can have stood for a minute since the last one that we know of, it is as after a stop. That is judged for each provider by its own answers, so one wrong one silences itself and not the others. Worked examples of what an old price costs, and measurements of what the wait costs: `scripts/halt-examples.md`; they are not bounds. What this means:
* a stop of under a minute, or slots of up to 2 s: as before. After a longer one there is no price until two providers have a word again: for orders after a little more than a minute, for robots later by their mean. Nobody can close through the order servers in that time, and the pool liquidates nobody by a new price. The room does not rise while the chain stands.
* what is known is written down every 10 s (`<markets>.room`; for a robot `.chain` beside its list of feeds). **A start of ours** is judged by that: when the chain can have stood for a minute since then, or the disk is empty, there is no price until a minute after the start, as nobody can tell whether it stood. So also the first start with this rule.
* without a stop and a start: who was not heard for 15 s is asked for its slot, so the third one, which is hardly ever needed, counts at once when it is (4 small calls a minute). A provider that was not heard for some 45 s or longer counts a minute after it is back, as its chain can have stood for a minute by then. **When two providers are at fault at once orders wait longer than before**, for minutes when the two that are left refuse many calls; in that time nobody closes through the order servers.
* a provider that names slots which are far too high for a while, and is right again, is not held to them: a leap that no chain can make is remembered with the numbers from before it, and the count goes on there.
* it is said: `stood` at a provider in the health text.
* **not covered:**
  * a stop of under a minute.
  * what was signed before the stop or in its first minute. The program takes it for 20 s by the chain's clock, but in the first blocks after a stop that clock still shows the time of before (6 Feb 2024, after five hours: two blocks, one of them with 916 transactions), and the order servers send it again until its last slot. It has to be closed there, not here.
  * pools that are still wrong after the minute (6 Feb 2024: the SOL pools were 1.4 % off the exchanges 80 s after, 0.5 % after 297 s).
  * two providers that are wrong together.

**Keys** are in a header, from a file of their own (`settings.ts`). A provider's text is never written anywhere: an error is a number, and a provider is `node 1`, `node 2`, `node 3`.

**6. Providers and their limits** are settings only: `maxAccounts` (a call), `callsPerSecond` (of one process; orders do not pass it either). As they run, for three robots and one feed at one address:

| place | robots | feed |
|---|---|---|
| 1 Helius, key | no limit | no limit |
| 2 api.mainnet-beta, free, about 1.5 calls a second for one address, then shut for 10 s | 0.3 | 0.6 |
| 3 Helius, a second key (`"sameOperator": true`, else it is refused) | no limit | no limit |
| 3 publicnode, free, 10 accounts, 120 calls a minute for one address (not in use) | 0.3 | 0.9 |

A provider that says "too many" is left alone for as long as it says, at most 10 s. A provider with a limit is asked for the first time when three calls are there, 3 to 10 s after a start: so a process that starts again and again makes no more calls than one that runs.

**How many tokens** (`carries` in `index.ts`; the robots refuse to start with more and serve no more, and the orders feed serves who is on two of the three robots' lists: `../pushfeed/README.md`). A look needs two providers and the mean needs three looks in 20 s, so what counts is the accounts of a look: 3 for a pool of PumpSwap, Raydium AMM v4 or CPMM, 1 for Raydium CLMM, Orca or Meteora DAMM v2, 2 more for all tokens together. A pool with fine steps (under about 5 ticks on Orca, 7 on Raydium) counts 3; a pool of these two kinds counts 3 too until two providers have shown its steps: its depth, read once a minute, takes 14 to 80 accounts. So 33 tokens with three such pools fit into 300; all of them have room then (made-up time, Orca pools; it starts after 2 minutes). `PFP_MAX_TOKENS` gives each token three.

| place 3 | tokens | accounts of their pools |
|---|---|---|
| with a key and no limit | 200 | 600 |
| publicnode | 60 | 98 |

Up to there no robot misses a price in made-up time while all are well. **We run 100 tokens and 300 accounts, because of the plan:** Helius Business gives 100 M calls a month and 200 a second for the whole account, a list of accounts (getProgramAccounts) counts ten, and with an overage limit of 0 it stops when they are used up. Both keys are one account: one month's sum for both, and we count on one limit a second for both. Three robots and one feed, one ordinary pool a token:

| tokens | calls a second, an order each 2 s | a month | while strangers send ten orders a second | a month |
|---|---|---|---|---|
| 10 | 3.7 | 9.5 M | 7.5 | 19 M |
| 50 | 6.3 | 16 M | 10 | 26 M |
| 100 | 12 | 31 M | 16 | 41 M |
| 200 | 20 | 52 M | 24 | 62 M |
| 200 with three dear pools each (1,800 accounts: robots and feed serve 33 of them) | 53 | 137 M | 57 | 148 M |

What else runs on the account behind the devnet gateway took 22.5 M a month on 26 Dec (13.8 hours, 88 users' markets) and grows with the markets. Many pools on one token cost the feed no more calls than one, as they read the same accounts.

**One place at fault.** The robots go on whichever it is; orders are fewer. Ten markets on real providers, an order every 2 s, 26 Dec 2026, about 33 orders a scene:

| away, lying or 40 slots late | robots without a price | orders filled |
|---|---|---|
| any one place, Helius in places 1 and 3 | 0 % | 70 to 100 % |
| publicnode in place 3; place 1 or 2 | 23 to 99 % | 12 to 36 % |
| publicnode in place 3, itself | 0 to 44 % | 9 to 85 % |

In made-up time it looks worse, because there api.mainnet-beta refuses one call of ten besides (ten markets, 100 s, 6 and 12 seeds). Orders that are filled in the 6 s that an order server waits: 24 to 65 % while place 1 or 3 hangs, 47 to 88 % while it lies or is late, all while place 2 is at fault or nobody is. Robots without a price: on average 6 to 11 %, at worst 31 % and 24 s in a row while place 1 or 3 hangs, else under 1 %.

**Helius away.** Nobody has a price; the robots have one again within 20 s after. While a market has no price nobody can open **or close** through the order servers, and its pool stops opening at 100 slots and liquidating at 150. **And there is an end that is worse:** when the mark of a market is older than its `maxStaleness` (4,500 slots, set when the market is made, for good), anybody may end the market for good at that mark. 4,500 slots were 18 minutes on devnet on 26 Dec (0.24 s a slot, 12 hours; 30 minutes at 0.4 s). They count from the last crank, not from the last price, and the keeper renews a price that stands still only at 3,375 slots: of 88 markets the oldest mark was 3,305 slots old. **So the first market can be ended 4 to 5 minutes after Helius goes away, one whose price moves after 18.**

**A dead pool** (`dead.test.ts`, oracle-keeper#618). A whole picture can show that nobody can trade in a pool now: it is closed, empty, frozen, or has no liquidity at its price. Its owners took the money out, or the token has left the prices that they offer at. Such a pool has no vote.
* **Of three pools the two others go on**, by the rule for two: their mean, when they agree within the feed's spread. That price always lies between the two. For the room the dead pool counts $0 with the fee it had, and the volume counts nothing, as nobody can tell whose it was: so no room grows because a pool dies. It is back at once with its vote, and at 10 % an hour with its room.
* **One pool that is left of two or of three never goes on alone: no price.** Else whoever empties the deep pool, or pushes it past its last step, sets the price with a small one, against positions that the room of both let be opened. A feed keeps its pools for good, so there is none until money lies at the price again. Anybody can put it there, and a few dollars are enough.
* What is missing or cannot be read is no dead pool: no price, as before.
* **It is said:** `dead` in the health text of robots and feed names pool and reason, when two providers have shown it within a minute, and in the same way a pool that is missing or cannot be read; each robot writes `PFP ALERT kind=dead_pool` with `price=goes_on` or `price=none`. **At `price=none` the clock above runs: 4 to 5 minutes for the first market, 18 for one whose price moves, then anybody can end the token's markets at the old mark.** No program of ours can hold that up without a price, and an old price posted as a new one would let people trade on it. The room does not bound what can be won by it: positions from before are not compared with it.

**Not solved, and said so:** a feed of one or two pools with a dead one has no price (above; of the 30 feeds on devnet on 27 Dec 20 have one pool, 10 have two, none has three); while one of three is dead each of the two others alone can move the price by half of the feed's spread or stop it, as in a feed of two; a pool with steps whose vault is frozen keeps its vote, as only the reading of its depth sees that; two providers that are wrong together, and Helius alone, as it has two places; somebody who owns all of a token's liquidity; two pools that disagree stop the market; of two pools that agree a small one can move the mean by 1 %, while the room counts both; when the deep one of three pools is only partly emptied the volume counts for a larger part, so the room may rise, by 10 % an hour (devnet: at once), to twice what the depth gives (emptied to a small rest: it does not rise); who owns two of a token's three pools can empty them later and set its price with a few dollars, but then its room is nearly nothing (on devnet the $200; the ten launch markets have two pools at most); a one-pool token follows a push that is held, by 10 % a minute, and the room is compared with openings, not with positions from before; a token whose only pool is nearly empty still has that pool's price, its room is nearly nothing, but positions that were open stay open. One that is wrong can still choose within what the pools really had while an order was waiting.

`strike.ts` the rule · `nodes.ts` providers · `pools.ts` what a picture says · `index.ts` the question · `room.ts` how much may be open · `market.ts` feed policy to market, volume · `settings.ts` providers from a file · `corpus/` every old attack as a case (another team's) · `quorum.test.ts` one wrong provider under the settings above · `dead.test.ts` pools that nobody can trade in
