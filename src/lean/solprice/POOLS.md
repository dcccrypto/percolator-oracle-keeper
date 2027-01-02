# SOL's price from public pools alone

A second way to fill `settings.json`: no oracle, no exchange, no key of a price service. The rule (`decide.ts`) is the same, and so are its limits: three voices within 1 %, two makers, nobody carries the number alone. Files: `example/settings-pools.json`, `example/home-pools.json`.

| source | what it does | pool (SOL/USDC) |
|---|---|---|
| `orca` | makes the price | Orca Whirlpool, 0.04 % |
| `raydium` | makes the price | Raydium CLMM, 0.04 % |
| `meteora` | can only stop it | Meteora DLMM, steps of 0.04 % |
| `pumpswap` | can only stop it | PumpSwap |

- **The price is the middle of the two makers**, when they are within 1 % of each other and at least one check is within 1 % of that middle. One check may be away or wrong. One maker away: that home has no price.
- **`meteora` and `pumpswap` are refused as makers:** of the one the depth is not read, the other is cheap to move.
- **`pools` (several pools in one picture) can not stand beside them:** the same pool would have two voices.

## Where each is read
`poolNodes` in the home's file gives each source a node. The two makers need two operators, and no operator may hold `need` voices, so two operators are enough for a home: two voices each. Give the three homes different pairs: one operator away takes the price from every home that reads a maker there.

Every node that is asked also dates blocks (ORDERS.md, point 1). Here each **operator** has one voice in that, not each node: two late nodes of one operator are no majority. Two operators have to answer, or no block has a time and there is no price for orders.

## Our own clock
ORDERS.md measures our clock by the times that exchanges write. Pools write none. So with fewer than two such sources four public time servers are asked by SNTP (`clock.ts`), each every 5 s. The time they name can not be earlier than our question, so our clock is behind by no more than the difference; a slow line makes that larger, not smaller. The second largest of at least three counts. Fewer than three within 15 s: no price for orders.

The home has to let UDP to port 123 out. The answers are not signed. What a forged one could do is limited: the words of pools are dated by blocks on our own clock, as the orders are, so a clock that is late does not make an old price look new. The check is there for the time that is written into a fill.

## What four pools can not see
- **One chain.** When it is slow or full, all four are late together and agree. Nothing here compares them with a market outside.
- **One dollar.** All four are in USDC. If USDC leaves its peg, this is SOL in USDC and not in USD, and nobody here says so.
- **One market.** Traders level the pools against each other all the time. Four programs, but whoever pushes one pushes the others a little too, and whoever pays for all of them has three voices.

With one exchange that we may use as a witness the first two are seen. `bitstamp` beside the four pools is a change of the settings file, not of the code.
