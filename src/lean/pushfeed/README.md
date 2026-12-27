# PushFeed robot (devnet)

Posts prices to the on-chain PushFeed program (`Companions.PushFeed`: the lower median of k of N keys). One process = one key, which also pays its fees. Run three with three keys; they share nothing. **Devnet only.**

Each beat: read the set, the chain's clock and every feed in one call; take each market's price from `../price` (three providers, the mean of 20 s; its README says what it withstands); send a `Post` for what is due: moved more than `moveBps` since our last landed post, `heartbeatSec` over, or never posted. A post in flight is waited for. The robot judges no move and limits none: a version 2 feed walks to the agreed price by 10 % in 150 slots at most, in the program. **Feeds of version 1 are not served** (their program has no such limit), nor feeds without a DEX pool (Pyth, Jupiter and CoinGecko are no longer read).

A feed that never had a price takes the first single reading, without waiting for the mean and for the beat: nobody has a position yet.

## Run
```
npm run lean-pushfeed-pusher                 # dry run: prints `PFP DRYRUN ...`, sends nothing
npm run lean-pushfeed-pusher -- --once       # one beat, then exit
npm run lean-pushfeed-pusher -- --live       # sends (also makes / extends the lookup table)
```
It refuses to start when an RPC endpoint does not report the expected genesis (mainnet's never), the key is not a live key of the set, or `PFP_PROVIDERS` is not three providers (two of one operator only when the file says `sameOperator`).

| var | meaning |
|---|---|
| `PFP_PROVIDERS` | file with the three providers of the tokens' pools (`../price/settings.ts`): `[{"url": "https://...", "header": "x-api-key", "keyFile": "/...", "maxAccounts": 100}, ...]`. No key in a url |
| `PFP_RPC_URL` (+ `PFP_RPC_FALLBACKS`, comma list) | devnet RPC for reads and sends; the genesis is checked at start and before each switch |
| `PFP_EXPECT_GENESIS` | another expected genesis (local validator); mainnet's is refused |
| `PFP_KEYPAIR`, `PFP_PROGRAM_ID`, `PFP_SET` | key file, PushFeed program, set |
| `PFP_RELAY_PROGRAM`, `PFP_CORE_PROGRAM` | FeedRelay and Core of the stack: which feeds a market reads (`PFP_ADAPTER_PROGRAM` instead of the first for a stack with OracleAdapter) |
| `PFP_USER_FEEDS_MS` (3000), `PFP_USER_FEEDS_STATE` | how often the feed log is read; cursor and accepted feeds (deleting it only means reading the log again) |
| `PFP_TICK_MS` (10000), `PFP_TICK_PHASE_MS` | the beat; with a phase, beats lie on the wall clock at multiples of the beat plus the phase, and one that overruns skips to the next. Three keys: a third of a beat apart |
| `PFP_LAND_WAIT_MS` (5000), `PFP_RPC_SHARE` (0.3), `PFP_LOW_BALANCE_SOL` (0.5) | when an unseen post counts as failed; share of the free devnet quota; alert |
| `PFP_MAX_TOKENS` | how many tokens have a place; each has three accounts for its pools. We run 100, for the plan; left out: as many as the providers carry (200, or 60 with publicnode as the third; `../price/README.md` 6). More than that is refused at the start. The same for all three robots |
| `PFP_FIRST_FEEDS` | feeds, with commas, that always have a place: the launch markets |
| `PFP_PUBLIC_FILE` | who has a place and whether there is room for a new token, for the create page (no key in it) |
| `PFP_HEALTH_FILE`, `PFP_ARCHIVE_DIR`, `PFP_LUT_FILE` | health snapshot, audit archive (live only), address of the lookup table |

## Which feeds
Feeds are announced in the feed log (`user-policy.ts`, byte for byte the app's; a golden file pins the hashes) and served without a restart, as long as there is a place. `policyHash = sha256(JCS(policy))`.
- A memo counts only when the feed account is owned by PushFeed, is on `PFP_SET`, has the memo's unit and stores the expanded policy's hash. A `wake` counts only when the PushFeed root admin signed it.
- A feed is served while it was made or woken less than 60 min ago, or an Active Core market reads it (looked up every 60 s; gone = not found eleven times in a row). The markets of feeds that are awake are read first and all of them, each time, those of served feeds before the rest; markets that were closed in ten readings in a row, and those of feeds that sleep, share what is left of 1,000 in turn. So nobody's relays or markets keep the market with the positions from being seen. (Every 1,000 open markets that strangers make cost each robot ten calls a minute at the stack's RPC.).
- **Places.** All tokens share the calls of the providers: too many, and with a free third every robot loses the prices of all, with a paid one the month's calls run out and then all prices stop. So the number of tokens and the accounts of their pools are limited (`PFP_MAX_TOKENS`). The feeds of `PFP_FIRST_FEEDS` always have a place, asleep or not there yet. **Every other place is held:** who has one keeps it until its feed sleeps, and no feed sleeps whose market has positions. What others come, cost, open or end changes nothing for it, and nobody's place is worked out again. Only what is free is given out, to who fits: first to those that wait with positions, then to who has been awake for longest (a feed that wakes after a sleep starts at the back). A place is given at the most that the token can cost, so nobody has to leave when its pools are known. The rule is `places.ts`; `places.test.ts` searches every state of small worlds and many large ones for a token with positions that loses its place. A token without a place gets no post.
- **That is decided here and nowhere else.** A robot keeps the list in its state file (`places`), so a restart changes nothing. Without that file (or with one of an older robot) it holds nothing yet and makes the list anew at every poll. The launch markets and who is known to have positions are on it. Nobody else is until every market has been read once, however many there are, unless everything in the log fits together. When every market has been read twice, a minute apart, places are held. A check that the node broke off counts as none and goes on where it was at the next poll. A market that the node refuses five times (at first with others, then alone) while it answers for something else is named in the log (`SKIP reason=unreadable`) and left out, so nobody can make the reading endless. If the second reading of the log, after ten minutes, or a later answer shows a feed that was there before the start, that was not all: the list is made anew once more. Each robot writes the feeds it serves into its state file (`served`), and the orders feed takes them from there (`OF_FEEDS`, the files of all three): it serves who is on two of the three lists, as it takes two robots to give a market a price, so none of them is needed. Who waits, sleeps or has ended is in nobody's calls, however many there are. A file without that list, from an older robot, does not count; with fewer than two that count nothing changes.
- So a stranger can fill what is free, with markets that nobody trades in too, and new tokens then wait; but not take a place from anybody. Somebody who has a place loses it only when the operator changes the settings (a new launch market in a full house, fewer places), or when a robot starts without its file. Then a token without positions may lose its place in that robot to one that has been awake for longer. One with positions keeps it, unless there are more of them than fit: then who has been awake for the shortest time has none. When all places are taken the three lists may differ in who got the last ones; who is on one list alone is not served. **The numbers are for each robot, not for the orders feed:** when the lists differ it serves more than one robot does, at most half as many again (150 tokens and 450 accounts at 100 and 300), as each token is on two of three. That is inside the plan too.
- `PFP_PUBLIC_FILE`, every poll: `{"v":1,"at":<unix s>,"tokens":{"room":true,"max":100,"taken":28,"accounts":{"max":300,"taken":67},"served":[feeds],"waiting":[feeds]}}`. `room`: a token of any three pools fits and nobody waits (not to be relied on in the first minutes after a robot has lost its state file). Older than a minute: this robot is down. The same is under `tokens` in the health file.
- The log is read again from its start ten minutes after the first reading and then every hour.
- The policy still names Jupiter and a move limit, because its hash is on chain. Neither is used. A Meteora DLMM pair is not read; a token with nothing else has no price.
- For later: each new feed has the markets looked up at once, so eleven new feeds in 33 s shorten the patience with a node that answers wrongly from eleven minutes to that.

## Time
The program compares a post's time with the chain's clock, which can be far from ours. The robot reads that clock every beat and gives a time as many seconds before it as the price is old. More than 10 s apart: `ALERT kind=clock_apart`. A price that would be older than the set's `maxAgeSecs` when it lands is not posted.

## Logs, health, audit
- Every line is `PFP <EVENT> k=v ...`: START, SKIP (`no_price`, `too_old`, `allowlist`, `feed_mismatch`, `paused`, `key_inactive`), DRYRUN, POST, LAND, FAIL, PRICE, ALERT (`low_balance`, `key_not_live`, `setpolicy_pending`, `entry_skipped_onchain`, `clock_apart`, `clock_unread`), FEED, REFUSE, WAKE, WAIT (tokens without a place), POLICIES, RPC, LUT, STOP. The same SKIP or ALERT at most every 30 s.
- Nobody else's text is written anywhere: of an error only its number, or node's own word for a failed connection.
- Health: `prices` (the three nodes with answers, failures and the last code; age of each market's reading), `clockBehindSec`, and per market `lastValue`, `lastLandedSlot`, `skips`, `consecutiveFailures`, `lastReason`.
- Audit: `digest = sha256(JCS({v, pusher, tickSec, markets}))` goes into the Post; the document is one line in `$PFP_ARCHIVE_DIR/<first 8 hex of digest>.jsonl`.
- Landing is read from the feed on a later beat. A `Post` whose blockhash is older than 25 s is not sent (with slots of 200 ms it would not land).

`client.ts` is a copy of the Companions' client: copy it again, do not edit it.
