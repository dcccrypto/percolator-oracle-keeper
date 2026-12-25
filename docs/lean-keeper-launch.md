# The keeper of the public launch (`LEAN_KEEPER=launch`)

`src/lean/rewrite/launch.ts`, `seats.ts`. For launched markets whose positions are all against the market's pool. `LEAN_KEEPER=full` (or nothing) starts `keeper.ts` instead, which also takes positions over between users ([lean-keeper-rewrite.md](lean-keeper-rewrite.md)).

## Why it is small
In a pool every position sits in a seat of its own with one market, and a side is worth at most a fifth of the pool. So a position never needs a new holder: it is closed against the pool. No portfolio or money of ours, no journal, no order in which a refusal could move somebody back.

| who | how | in one transaction |
|---|---|---|
| below his maintenance margin | op 22 `CloseUnder` of the RiskController: closed whole against the pool at the worse of (mark less the liquidation fee) and the feed's price | 7 seats |
| broke | Core Op 12: closed, the buffer pays what is missing | 24 |

Anybody may send both. Op 22 leaves a seat alone that has enough margin, so a gift can not spoil it for the others. A pool whose program does not know op 22 (it answers 123) is asked again after 10 minutes and served with Op 12 meanwhile.

## A round
1. One read: clock, key, launcher cfgs, all markets and price accounts, new launches, the pools; then seats: those with a transaction on its way, and in the places left over those near their margin and the others, who was read longest ago first. Parts of 100 accounts; the first is asked for twice, any other may fail.
2. Prices: every market whose mark is away from its feed, 12 in one transaction, the largest open interest first. With `LEAN_WS_URL` new prices start this at once, those of the same moment together.
3. Closings: by what the buffer would pay after another 10 % (`atStake`), whole transactions compared with each other. Whoever is closed was read in the same round.
4. Only when the budget has room: dead places, gains of ended markets, losses that somebody's gain waits for, the pools' cranks and records, fees.

Pause: 1 s while somebody has to be closed or a mark is on its way, 3 s with positions, 5 s without. Longer when the budget is used up or the node refuses.

## What goes wrong and what happens then
| | |
|---|---|
| one of 24 is refused by the node's simulation | he leaves the transaction, the others are sent again at once |
| somebody heals one of the 24 between simulation and landing, so all fail | sent again after 10 slots in twelves, then sixes, threes, one by one. Each time costs him what the trader owes |
| op 22 is refused because of one seat | each goes by himself from the next round on |
| a part of the read, or a scan, fails | its accounts are left out of this round |
| the price of a market is too old | nobody there can be closed: health says so |
| the buffer does not cover a debt | the program ends that market: ALARM in the log |

## Limits
Terms of the launch: 20 % initial and 10 % maintenance margin, the mark moves at most 10 % in 150 slots (36 s at 240 ms). A side of a pool of $50,000 is at most $10,000. All seats of a market at 5x, opened at one price, pass their margin in the same moment, and are broke 150 slots later.

Tests `L_CAPS_*` with Op 12 alone (program without op 22): full markets, all longs with 21 % margin, a fall of 30 %, a node that refuses everything above the budget. Paid by the buffers:

| markets, dollars for each seat | seats | 60 requests a minute | 600 |
|---|---|---|---|
| 1, $1,000 | 10 | $2.68 | $2.68 |
| 1, $100 | 100 | | $2.68 |
| 3, $1,000 | 30 | $8.04 | |
| 3, $200 | 150 | $362 | $8.04 |

More than that at once is served by size. 20 full markets of $10 seats (20,000 seats in 36 s) are more than 600 requests a minute can close: the largest go first, the buffers pay for the rest.

## Settings
`LEAN_KEEPER=launch`, `LEAN_MANIFEST`, `LEAN_CLUSTER`, `LEAN_RPC_URL`, `LEAN_KEYPAIR`, `LEAN_RPC_PER_MIN` (60 on the shared devnet node), `LEAN_WS_URL`, `LEAN_MAX_MARKETS`, `LEAN_HEALTH_FILE`; without `--live` (or `LEAN_LIVE=1` off mainnet) it only says what it would do. `LIQ_*` and `LEAN_USER_*` are not used. The key needs SOL for fees and nothing else.
Closing on request and closing winners (ops 16 and 21) is the work of the pool's seat keeper, another process.
