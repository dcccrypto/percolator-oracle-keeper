# SOL's price for the order servers

`src/lean-sol-orders.ts`, one in each of the three homes, beside that home's order server. It asks the same kinds of sources as the robot of that home and decides by the same rule (`decide.ts`, README.md). It reads no price from the chain and none from another home. It has no key and signs nothing.

    npm run lean-sol-orders -- --settings settings.json --home orders.json

- `settings.json`: the robots' file, unchanged. No approval is asked for: it signs nothing, and an approval that ends must not stop the closes. The feed on the chain has to carry the hash of the same policy.
- `orders.json`: like the robot's `home.json`, without the robot's key, and with `port`, `marketsFile` (written here, read by the order server), `minUsd` (the least opening) and `pool` (`controller`, `cfg`, `relay`, `relayCfg`).
- The order server's settings: `"feed": "http://127.0.0.1:<port>"`, `"markets": "<marketsFile>"`, and `"openFloorSol"`: with less SOL than that on the home's key its server takes no openings, so that what is left pays for closes and for the robot, which pays with the same key. It needs the server of percolator-lean that knows `maxAgeMs` and `closeGapBps`; an older one leaves those rules out.

## Which price an order gets
1. **Only of words from after the order came.** A word counts from its source's own time, but never later than when we asked. The pools' time is the chain's clock, which can be ahead while a node stands still and some seconds behind UTC everywhere at once, and Jupiter names a block and no time. So both are dated by their block alone: three nodes (the two of `rpc` and `poolsNode`) say which slot was the newest at which moment, and the middle one of them counts. One that is late, stands still, is away or names a slot of the future changes nothing. A line `{at, px}` is for orders that came before `at`, and the oldest word in it is from `at`.
2. **The rule holds twice:** for all that was said in the last 10 s, as for the robot, and for the new words alone. The new words make the number. If either says no, there is no line and no price.
3. **At most 4 s old when it is signed.** Both servers that sign look at it (`maxAgeMs`). A line is not sent when its price is older than 3 s, so that a second is left to sign. 4 s because a trader who knows that much ahead wins nothing against a spread of 1 % on SOL (mn-freelook-root-1230/SIZE.md); with 10 s there is something to win.

**How old it can be when it fills.** The server counts ten slots from the slot in which the price came, and a price comes at most 3 s old: 5.2 s at most at 215 ms a slot (7 s at 400 ms), 3.7 s usually, 4.4 s in 99 of 100. 2 s in place of the 3 would take a second off that, and works if Pyth's word is one second old when it comes; if it is two seconds old, 84 % of the orders have no price. So 3 s until Pyth has been read with a key.

## Whatever fails, opening stops before closing
- **The robots are silent:** no openings once their last post is older than the set lets a post be (75 slots, 16 s, and up to 2 s to see it). The owner's close on the chain takes a post of up to 60 slots, so it can already wait for the next post in the last few seconds before that; the other closes there take 150. Closes through the servers go on, for up to Core's `maxStaleness` (4,500 slots, 16 minutes): after that a close at a loss waits for the wind-down.
- **No node shows the pool for 15 s:** no openings.
- **Two homes' prices are apart:** openings need them within 0.5 %, closes within what the set on the chain allows (`bandBps`, 1 %; this process reads it and writes it as `closeGapBps`), as far apart as the robots' own may be. The program takes the price that is worse for whoever closes.
- **Little SOL on a home's key:** `openFloorSol`, above.
- **The sources part or are away:** then neither goes through the servers. That is the one case in which both stop at once: no price is better than a doubtful one, and the chain's own closes go on as long as two robots post.

## Units
USD of one SOL as a number until the rule has spoken, then whole 1e-6 USD, once, in one place (`toUnits`, `policy.unitExp` -6). The line, the order, the fill, the feed and the mark all count in that. A feed on the chain with another exponent, set or policy, a relay that follows another feed and a pool of another market are refused at the start.

## What happens when
| away | opening | closing |
|---|---|---|
| Jupiter, or one exchange | goes on | goes on |
| Pyth | **mostly none**: Jupiter's block is often some seconds old, and then no second maker is new enough (measured below) | same through the servers; on the chain it goes on (ops 15 and 16), for the robots take words of 10 s and go on without Pyth |
| Pyth and Jupiter | none: one maker is left | none through the servers; the robots have the same sources and stop too |
| the pools' node of one home | that home needs Pyth and Jupiter both, so it mostly has none; the other two fill, if their pools' node is another company's | same |
| one maker (Pyth, the pools, Jupiter) lies in one home | that home as above; the other two fill | same |
| Pyth or the pools away or lying in two homes | mostly none, as without Pyth: a new order may do it | same |
| one of a home's two nodes | goes on | goes on |
| both nodes of a home, or its price services | the other two homes fill | same |
| one home, one feed or one server | the other two fill | same |
| two homes | none: two signatures are needed | none through the servers; on the chain only while two robots post |
| the sources differ by more than 1 % | none | none until they agree again; the last way out is Core's wind-down |
| the feed on the chain is paused, or no longer fits | none, "closing works" | goes on; but a feed process that is started again then refuses until it fits |
| all robots | none after about 18 s, "closing works" | goes on through the servers |
| all nodes of a home | none there after 15 s | that home goes on with the sources it has, while its server has a node |
| two homes 0.5 to 1 % apart | none | goes on |

So **Pyth's key is needed for quick orders**, not only wished for.

Taken for granted: the clock of a home's machine does not jump back (a price from before the jump could look as if it came after an order); Pyth's and the exchanges' own times are true to about a second; two of the three nodes of a home are not late at once.

GET `/` says the last price for orders and its age, the limit, the nodes and every source. `PFP ALERT kind=order_price`: this home had no price for orders for 10 s.

## Measured
Eight minutes of real prices, 30 Dec 2026 11:00Z, one home; the rule asked again of the recording. There is no Pyth key yet, so Pyth is **played**: Coinbase's number, stamped 1 to 2 s back.

| | no price within 6 s | wait for the price, middle / 99 of 100 | its age when said, middle / 99 of 100 |
|---|---|---|---|
| all six | 0 % | 2.0 / 2.9 s | 1.5 / 2.3 s |
| without Jupiter, Kraken or Coinbase | 0 % | 2.0 / 3.0 s | 1.5 / 2.4 s |
| **without Pyth** | **66 %** | 3.8 / 6.0 s | 2.2 / 3.0 s |
| without the pools | 71 % | 4.0 / 6.0 s | 2.4 / 3.0 s |

Dating the pools by their block costs 0.03 s in the middle. Jupiter's word was 5 s old in the middle, 7 s nine times in ten: too old for most orders, good enough for the robots.

## Open
A close on the chain (ops 15, 16 and 22) goes at the robots' price, whose words may be 10 s old and which may lie there for 150 slots. A winner can choose his moment there, against no fee; the order servers have no part in it. How late that price really is, is what the 48-hour measurement counts (`sol-lag.mjs` in percolator-lean, its number "chain").

## Calls
Each source once a second, Jupiter and Kraken every two, all the time: nobody who sends orders chooses when. With the robot on the same key Jupiter gets 50 calls a minute. Each home's nodes get one `getSlot` a second and one small read in 5 s.
