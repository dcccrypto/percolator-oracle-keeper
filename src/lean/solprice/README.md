# The price of SOL, for mainnet

One feed, SOL in USD, posted by three robots with a key and a home each; two must agree in the program (PushFeed). Entry: `src/lean-sol-pusher.ts`. The posting is the devnet robot's (`../pushfeed/pusher.ts`); new are who is asked, the rule for a price, and what it takes to start. The devnet robot goes on refusing mainnet. How to run it: `HOW-TO-RUN.md`.

## Who is asked
| source | what it does | asked at | one voice with |
|---|---|---|---|
| pools (Orca and Raydium SOL/USDC) | makes the price | the home's own node | |
| Jupiter | makes the price | api.jup.ag | Pyth |
| Pyth (Hermes) | makes the price | hermes.pyth.network, needs a key | Jupiter |
| Coinbase, Kraken, Bitstamp | witness: can only stop a price | their public books | |

- **Witnesses** because the exchanges' terms forbid to publish prices made of theirs. The code takes one as a maker only if the approval names it under `licensed`.
- **Jupiter and Pyth are one voice:** Jupiter's documentation says that SOL's price there comes from an oracle, and not from which.
- The accounts that Pyth and Chainlink keep on the chain are not used: on 30 Dec 2026 they were up to 54 and 123 seconds old.
- Jupiter gives a block and no time. A block counts from when it was first seen here, and on 30 Dec 2026 it was 1 to 27 slots old by then, up to 6 s.
- The hosts are in the code. A settings file cannot point a name somewhere else.
- **Another set, without oracles and exchanges:** two pools as two makers and two more as checks. POOLS.md says how, and what it can not see.

## The rule (`decide.ts`)
The number is the middle one of the makers. It counts only if
1. at least two makers are fresh (10 s, by their own time) and the two in the middle are within 1 % of each other;
2. three independent voices (`need`), two makers among them, are within 1 % (`maxSpreadBps`) of it;
3. that is more than half of all that are fresh;
4. nobody carries it alone: without Jupiter and Pyth, and then without the pools, the number still is within 1 % of the middle of all the other voices.

Else there is **no price**, and the robot posts nothing. It never falls back on fewer sources, an older price or a guess.

**What follows:** while one voice lies, or two together, a price that comes out is within 1 % of at least one honest source. A single maker that lies moves the number only within what the honest makers say; as one of two fresh makers, by half of its lie at most, and past 1 % there is no price. The common root of Jupiter and Pyth can move it by up to 1 %. A trade costs 1.1 %.

**An answer that says "no price now"** (a book in an auction, crossed or wider than 0.5 %; a Pyth price in doubt by more than that; pools that differ) takes back what the source said before. One that is only not reached keeps its word until it is 10 s old.

**Why 1 % and not 0.5 %:** on 10 Oct 2025 a robot would have had a price in 80 % of the worst hour instead of 56 %. On calm days there is no difference.

**USDC off its peg** (the pools are in USDC) is the pools lying: with Pyth they are one maker against two and the price goes on in USD; without Pyth the two makers part and there is no price.

**No price also when:** the chain stands still (the pools are read with the chain's clock), or this machine's clock is far off (a word more than 2 s ahead of it, or more than 10 s old by it, is not taken).

## Files
`sources.ts` reads (`dlmm.ts` the pools of Meteora), `clock.ts` asks the time servers where too few sources write a time, `prices.ts` keeps the newest word of each, `settings.ts` decides whether it may start. `watch.ts` records what the sources say (no key, sends nothing), `replay.ts` plays a recording through three robots and the program's arithmetic with each source wrong in eight ways. `chain.test.ts` runs three real processes against the real program on a local chain; `PUSH_FEED_SO` takes another file of the program.
