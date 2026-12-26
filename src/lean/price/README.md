# One way to a price

The price robots, the orders feed and "how much may be open" all stand on this folder. The create page counts depth and cap the same way.

**What it withstands.** Any ONE of the three providers may lie, lag, hang or refuse, for any time. Slots of 200 to 600 ms. A restart at any moment. Outside of that the answer is *no price*: that is a stated limit, not a fault.

**1. A state from after the question.** Ask all three for their newest slot. The second highest plus 6 is the bar (one is silent for 0.7 s: the higher of the two others plus 6). Then ask for the token's pools until two providers answer with a state from the bar on. They say the same: that is the price. They differ: one of them may be the liar, so the middle one of three counts. The third has 2.3 s for that, as long as an honest one can be behind; no answer, one that cannot be read or one from long ago is not an honest one's, and nobody waits for it. Then a buyer pays the higher of the two, a seller gets the lower, and only if they are no further apart than the feed allows. After 9 s: no price. While somebody waits without a bar the question is put again, for all of them at once and at most once a second.

The look at every market each 3 s, for the robots, is the same question in no hurry: two providers are asked, the third only when they differ or one is away. It may wait 15 s for a provider with few calls.

**2. The price** is the mean of the token's own listed pools, read every 3 s, over the last 20 s (at least three moments, the newest no older than 15 s; a picture that answers several looks counts once). Two pools must agree within the feed's spread; of three the middle one counts. No rule judges a move. The program moves a market by 10 % in 150 slots at most, and the room below makes a push cost more than it brings.

**3. One picture.** All pools of a token come in one call, of one slot. Anything missing: that picture says nothing. Once a minute the tick arrays (bins) within 25 % come in the same call, for the depth.

**4. The room**, USD a side: `min($20,000, 0.11 % x fee/25 bp x counted depth + 0.05 % x 24 h DEX volume)`.
* counted depth: twice the smaller side of what lies within 25 % of the price, in every listed pool, in USD; the least that two providers confirmed within the last hour. The fee is the lowest of the listed pools, and counts up to 25 bp.
* it falls at once and rises by 10 % of the target an hour, from nothing when the store was lost. No confirmed depth for an hour: nothing.
* devnet: never under $200, because its money is not real. Mainnet has no such floor.

**5. Keys** are in a header, from a file of their own (`settings.ts`). A provider's text is never written anywhere: an error is a number, and a provider is `node 1`, `node 2`, `node 3`.

**6. Free providers are slow helpers.** `maxAccounts` and `callsPerSecond` in the settings keep the looks within what a provider allows one address; an order never waits for a call to be left. Measured on 26 December 2026: publicnode takes 10 accounts a call and about 2 calls a second; api.mainnet-beta takes 100, and refuses 3 calls of 10 at random. Many orders do not use them up: orders that come within a second share a question, and a third provider without calls left is asked only when it is needed. With all three up they carry four processes and 30 markets. When the one with a key is away they carry nothing: hardly any price. When one of the free ones is away, or with 60 markets, robots miss some of their prices. A second and a third provider with a key and 100 accounts a call take that away.

**Not solved, and said so:** two providers that are wrong together; somebody who owns all of a token's liquidity; two pools that disagree stop the market; a one-pool token follows a push that is held, by 10 % a minute, and the room bounds what that brings.

`nodes.ts` providers · `pools.ts` what a picture says · `index.ts` the question · `room.ts` how much may be open · `market.ts` feed policy to market, volume · `settings.ts` providers from a file · `corpus/` every old attack as a case (another team's; not to be changed here)
