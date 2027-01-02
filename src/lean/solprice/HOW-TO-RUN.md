# How to run the SOL price robots

Three robots, three homes, three keys. Nothing here creates an account on the chain or sends money. **Live on mainnet only with Khubair's yes in his own words.**

## 1. Look, without any key
```
npx tsx src/lean/solprice/watch.ts out.jsonl 3600     # an hour of what the sources say
npx tsx src/lean/solprice/replay.ts out.jsonl         # three robots over it, with each source lying, stopping, late
```

## 2. What must be there first
- The PushFeed program, a set with **exactly** the three robots' keys, and a feed for SOL. Set: k 2, `maxAgeSlots` **75**, `maxAgeSecs` 30, `bandBps` 100, `confCapBps` 100. (Not 100 slots: when one robot stops, its last post holds the feed back until it is `maxAgeSlots` old, and the risk controller takes no price of more than 100. With 75 the feed got 87 old at most, with 100 it got 109 to 137. The robots refuse a set with more than 80.)
- Three new keys, each made in its own home and never copied. None is admin, guardian or pauser of the program. SOL on each: see "Cost".
- For each home: two nodes of two operators, a Jupiter key, a Pyth key. Best if no two homes read the pools at the same operator. The order price (ORDERS.md) needs `poolsNode` at a third operator: it starts only if that is none of the two that date its blocks. Operators are told apart by the last two names of the host, within one home; nothing compares one home with another.

## 3. Settings, one file for all three
Copy `example/settings.json`, fill in what is in `<...>`. Then
```
npm run lean-sol-pusher -- --check settings.json
```
says the chain and two hashes: `sha256` goes into the approval, `policyHash` onto the feed (InitFeed; later SetPolicy, which waits a day). A robot serves only a feed that carries the hash of its own policy, so all three have the same rule or do not post.

For a price from pools alone start from `example/settings-pools.json` and `example/home-pools.json` (POOLS.md): no key of a price service, two operators in each home, and UDP to port 123 open.

## 4. Approval
`example/approval.json`: the settings' sha256, the three keys, `mode` `dry` or `live`, whose yes and in which words, until when (92 days at most). One changed letter in the settings makes it void. It is not signed: it stops mistakes, not somebody who has got into the home.

**On devnet**, for the copy of the plan: `"cluster": "devnet"` and devnet's `genesisHash` in the settings, `"cluster": "devnet"` in the approval, devnet nodes under `rpc`. `poolsNode` stays a mainnet node, for the pools are there. All else is as strict as on mainnet. The nodes have to show the settings' genesis hash, so a file for one chain does nothing on the other. (That is the robot. The order price asks no node for its chain: it holds what it reads there to fit.)

## 5. Each home
`example/home.json` beside its key files, all with mode 600. A node's key goes into a file, never into the url. The robot refuses if another robot's key lies in the same folder.

## 6. Start
```
npm run lean-sol-pusher -- --settings settings.json --approval approval.json --home home.json          # dry: says what it would post
npm run lean-sol-pusher -- --settings settings.json --approval approval.json --home home.json --live   # signs and sends
```
Dry first, all three, 48 hours. `--once` is one beat. If it does not start, the last line says why (`refusing to start: ...`). Let the service start it again after an exit. After the approval's last day a running robot goes on, but does not start again: it says `approval_ends` a week before.

## 7. What to watch
| line or field in the health file | what it means | what to do |
|---|---|---|
| `at` older than 30 s | robot is down | start it; the other two carry the feed |
| `prices.no` | no price, and why: `few_makers`, `few_agree`, `most_differ`, `one_alone` | look at `prices.sources`. All three robots at once: the market has no price, openings stop; that is meant |
| `ALERT source X is N bp away` or `has said nothing` | one source wrong or away for a minute | nothing at once; a second one may stop the price |
| `payerLow` | less than `lowBalanceSol` | send SOL |
| `FAIL stage=post`, `consecutiveTxFailures` | posts do not land | the fee doubles by itself up to `mostMicroLamports`; raising that is a new settings file and approval |
| `clock_apart` | the chain's clock and ours differ by over 10 s | check the machine's time |
| `ALERT kind=robot_without_key` | a robot's key is not in the set (taken out) | the two others go on; a new key needs new settings and a new approval |

**Stop:** SIGTERM. One robot off: the feed goes on. Two off: no new price.

## Cost
About 1,100 posts an hour for the three on a calm day, up to 3,000 in a crash, at 0.0000054 SOL each: **0.14 SOL a day calm, about 0.4 in the crash that was replayed, 0.7 if every robot posted on every beat**, unless the fee has to rise.

With two robots away the third posts about four times as often: the feed gets old, it posts to make it young, and one robot cannot. In a model its own cost goes from about 0.06 to 0.23 SOL a day. The same key pays that home's closes, so watch its balance.

## What was measured (30 Dec 2026)
| | calm, live, 1 h 57 | 4 Dec 2026 22:00Z, SOL -15 % | 10 Oct 2025 21:00Z |
|---|---|---|---|
| a robot has a price | 99.3 % | 99.9 % | 80 % |
| feed young enough (100 slots) | 100 % | 99.9 % | 93 % |
| longest gap | 11 s | 9 s | 241 s |
| posted price from the middle of all sources, half the time / most | 1 / 12 bp | 3 / 149 bp | 11 / 321 bp |
| Coinbase from Kraken, most | a few bp | 8 % | 21 % |

The two fast hours are real trades of Coinbase, Kraken, Binance and Bitfinex. Pools, Jupiter, Pyth and Bitstamp have no public history, so stand-ins took their places: Binance SOL/USDC for the pools, the middle of the four for the oracles, Bitfinex for Bitstamp. On 10 Oct Coinbase stood 4 to 10 % above the others for half an hour; there was no one price then. (The distances are to what the sources say one or two seconds after the robot asked, so a fast second counts, too.)

Both oracles wrong by 3 % together: no price at all on the calm day and on 4 Dec; on 10 Oct 2 posts in the hour, 3.3 % from the middle, because the middle of the others really stood near there.

The worst single fault on 10 Oct is Kraken 3 % off: a price in 38 % of the hour. Two sources off at once: mostly none. That is meant: none, not a guess.

**The calm hour had no Pyth** (no key). Without Pyth only two makers are left: if the pools or Jupiter stop, there is no price. So the Pyth key is not optional for a market that must stay open. Pyth has not been read live by this code yet.
