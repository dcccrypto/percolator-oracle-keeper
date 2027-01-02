# SOL's price for the order servers

`src/lean-sol-orders.ts`, one in each of the three homes, beside that home's order server. It asks the same kinds of sources as the robot of that home and decides by the same rule (`decide.ts`, README.md). It reads no price from the chain and none from another home. It has no key and signs nothing.

    npm run lean-sol-orders -- --settings settings.json --home orders.json

- `settings.json`: the robots' file, unchanged. No approval is asked for: it signs nothing, and an approval that ends must not stop the closes. The feed on the chain has to carry the hash of the same policy.
- `orders.json`: like the robot's `home.json`, without the robot's key, and with `port`, `marketsFile` (written here, read by the order server), `minUsd` (the least opening) and `pool` (`controller`, `cfg`, `relay`, `relayCfg`). For a pool on another chain than mainnet also `slotNodes`: two nodes of mainnet, which say how old a block of the price's own pools is.
- The order server's settings: `"feed": "http://127.0.0.1:<port>"`, `"markets": "<marketsFile>"`, `"openFloorSol"` (0.05 if not said: with less SOL than that on the home's key, or as long as nobody can read it, its server takes no openings, so that what is left pays for closes and for the robot, which pays with the same key) and `"refusedADay"` (1000 if not said; below). It needs the server of percolator-lean that knows `maxAgeMs`, `landMs` and `closeGapBps`; an older one leaves those rules out.

## Which price an order gets
1. **Only of words from after the order came.** A word counts from the time that its source wrote, taken back by as much as our own clock may be behind (as far as it can tell: below), and never from later than when we heard it for the first time: a word that is said again is no new one. A word from the future is not kept. The pools' and Jupiter's words are dated by their block alone, because the chain's clock can be ahead while a node stands still, and some seconds behind everywhere at once: three nodes (the two of `slotNodes`, or of `rpc`, and `poolsNode`; a start refuses a `poolsNode` of the operator of one of the other two, told by the last two names of the host) say which slot was the newest at which moment, and the one that is farthest ahead counts, for a late one makes an old block look new. One that is late, stands still, is away, is on another chain or names a slot more than 50 ahead of the others changes nothing. One that is less far ahead than that makes every block look older: that home then has no price, and the other two fill. A line `{at, px}` is for orders that came before `at`, and the oldest word in it is from `at`.
2. **The rule holds twice:** for all that was said in the last 10 s, as for the robot, and for the new words alone. The new words make the number. If either says no, there is no line and no price.
3. **At most 4 s old when it is signed.** Both servers that sign look at it (`maxAgeMs`). A line is not sent when its price is older than 3 s, so that a second is left to sign.
4. **An opening lands at most 4.6 s after its oldest word was made, and the program sees to it** (`landMs`). The program takes a fill until ten slots after the slot that is signed as "seen". So the servers count that slot back from the last one in which the fill may land, with slots a quarter longer than they were lately. Nobody has to promise anything. Slots that suddenly take longer still: 5.0 s was the most in the recording. If the slots stop, the time in the fill ends it, by the chain's clock, which counts whole seconds: the time is counted back too. That is about 7 to 11 s after the oldest word (the fill carries the leading home's time, and the other home's word may be 2 s older), and more if the nodes answer slowly. What it is for: a trader who knows the price that far ahead wins next to nothing against a spread of 1 %. In six violent days the worst day costs the pool 1.45 % until 4.8 s and 2.15 % at 5.2 s.
   With slots of 400 ms and more, a price that comes soon after the order can not be bound like that, because the program takes no slot before the order's own. Then an opening waits for the next price, about a second later.
   **A close is never refused for this.** It takes the first price after it came, lands in 4.6 s too where that leaves it six slots, and else has six slots.

**How good is our own clock?** Nobody can write a word before he has made it, so a word that is ahead of our clock shows how far that is behind. The best one of the last minute counts, the second best host of the four that write a time (one with a wrong clock changes nothing), and 0.65 s on top, for the best words come 0.1 to 0.65 s after their time. More than 1 s: no openings, `PFP ALERT kind=clock`. More than 3 s, or not known (the first 20 s after a start, or fewer than two such hosts): no price.

With sources that write no time (pools alone) four time servers say it instead: POOLS.md.

**That estimate can be short.** It takes the best word of the last minute to be at most 0.65 s old when it comes. Pyth, Kraken and Bitstamp write whole seconds, so up to 1 s is cut off, and as they are asked at a steady pace it can stay so for minutes; and an answer is waited for 2 s. A late clock then counts as less late than it is: by under 1 s while answers are quick, by 2.25 s in a model where every answer of a minute takes 1.9 s. Openings go on with a clock that much more than 1 s late. A word still counts from no later than when it was asked for, so it counts for an order that came after it was made only as far as the service's word was already old when we asked (0.4 s at most in the model, not measured on the real services), and the 4 s and 4.6 s above are longer by up to that. With a clock that is right it changes nothing. Keep the clock by NTP.

## Whatever fails, opening stops before closing
- **The robots are silent:** no opening lands later than 60 slots after their last post (13 s at 215 ms a slot, longer with slower slots), and none, by the chain's clock, about a minute after they last agreed. A line carries that slot (`until`), the servers count it into the fill, and the program refuses it later. The owner's own close on the chain (op 16) takes a post that is no older, and only one made at least 15 slots after the owner's wish for it (op 15): with silent robots it is there for a wish that was filed early enough before the last post, and for no other. The other closes there take a post up to 150 slots old. Closes through the servers go on, for up to Core's `maxStaleness` (4,500 slots, 16 minutes): after that a close at a loss waits for the wind-down. After a halt of the chain the same by its clock: 60 s after the robots last agreed.
- **The chain is slow**, at 600 ms a slot: the words of the pools and of Jupiter are dated three slots before their block and are too old to be sent, so no home has a price for orders: nothing opens and nothing closes through the servers; the chain's own closes go on while two robots post. Seen on a local chain. It begins well before that: two models put it near 450 to 500 ms a slot (86 % of openings served at 450, 62 % at 500). Where it begins on a chain is not measured.
- **What the program itself calls no price** (paused, price 0, a slot of the future, doubt over the relay's limit), or a relay that is halted: no openings.
- **No node shows the pool for 10 s, or names a new slot for 3.5 s:** no openings. What a node shows that is more than 25 slots behind does not count.
- **Our clock is late:** above.
- **Two homes' prices are apart:** openings need them within 0.5 %, closes within what the set on the chain allows (`bandBps`, 1 %; this process reads it and writes it as `closeGapBps`), as far apart as the robots' own may be. The program takes the price that is worse for whoever closes.
- **Little SOL on a home's key:** `openFloorSol`, above.
- **Too many openings were refused by the program in this market:** each one costs our keys 0.00002 SOL, and whoever has many wallets could have 100,000 a day refused. So each market has a budget of its own (`refusedADay`): 100 at once, then one more in 86 s, about 0.02 SOL a day. One wallet can use three of them a day by its own doing. When it is used up, new wallets wait for the next one; a wallet with five fills, and ten for each refusal, does not. No market's refusals touch another market, and closes never wait.
- **The pool of a creator who has given notice** (percolator-lean, creator-lock.md): nothing opens from 8 s before its end on, by its account and the chain's clock. The server looks too, 15 s before. The program would refuse it with 1057.
- **The sources part or are away:** then neither goes through the servers. That is the one case in which both stop at once: no price is better than a doubtful one, and the chain's own closes go on as long as two robots post.

**A clock that is set back** by more than half a second ends the process: it starts anew, with no time from before, and needs 20 s for a first price. Run it under something that starts it again. After a clock was set back, start the order server of that home again as well.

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
| all robots | none after 60 slots (13 s), "closing works" | goes on through the servers |
| all nodes of a home | none there after 4 s | none there: no block can be dated, and Pyth alone is one maker; the other two homes fill |
| two homes 0.5 to 1 % apart | none | goes on |
| a home's clock is 1 to 3 s behind, as far as it can tell (above) | the other two homes fill | goes on |
| a home's clock is more than 3 s behind | the other two homes fill | same |

So **Pyth's key is needed for quick orders**, not only wished for.

The robots post 10 s after their last post, on a tick of 2 s, so while all three post and every post lands their price on the chain gets up to 57 slots old; when one has just stopped, or a post is lost, it gets older for a while (HOW-TO-RUN.md: 87 at most when one stops), and openings pause meanwhile. With all three 0.4 % of the openings fall into a moment without room for them, with one robot away 9 %, for about half a second. A `heartbeatSec` of 8 would end both, for a fifth more posts.

Taken for granted: Pyth's and the exchanges' own times are not all late together; two of the three nodes of a home are not late at once by more than 50 slots.

GET `/` says the last price for orders and its age, the limit, the nodes and every source. `PFP ALERT kind=order_price`: this home had no price for orders for 10 s.

## Measured
Eight minutes of real prices, 30 Dec 2026 11:00Z, one home; the rule asked again of the recording. There is no Pyth key yet, so Pyth is **played**: Coinbase's number, stamped 1 to 2 s back.

| | no price within 6 s | wait for the price, middle / 99 of 100 | its age when said, middle / 99 of 100 |
|---|---|---|---|
| all six; without Jupiter, Kraken, Coinbase or Bitstamp; our clock 1 or 1.5 s behind; one node 7 slots late | 0 % | 2.3 / 3.0 s | 2.0 / 2.7 s |
| our clock 1 s ahead | 0 % | 3.0 / 3.6 s | 2.5 / 2.9 s |
| **without Pyth**, or without the pools | **70 %** | 4.0 / 6.0 s | 2.0 to 2.7 / 3.0 s |

When the price came, a fill still had 9 slots to land in the middle and 6 in 99 of 100. The last slot in which the program would have taken it came 4.0 s after the oldest word in the middle, 4.7 s in 99 of 100, 5.0 s at most. Those are the numbers of the code itself, not of a model.

Jupiter's word was 5 s old in the middle, 7 s nine times in ten: too old for most orders, good enough for the robots.

## Open
A close on the chain (ops 15, 16 and 22) goes at the robots' price, whose words may be 10 s old and which may lie there for 150 slots. A winner can choose his moment there, against no fee; the order servers have no part in it. How late that price really is, is what the 48-hour measurement counts (`sol-lag.mjs` in percolator-lean, its number "chain").

## Calls
Each source once a second, Jupiter and Kraken every two, all the time: nobody who sends orders chooses when. With the robot on the same key Jupiter gets 50 calls a minute. Each node that dates blocks or shows the market gets one `getSlot` a second, and the nodes of `rpc` one small read in 2 s; the pools' node one read a second, besides the robot's.
