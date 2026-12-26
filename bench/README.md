# The keeper's bench

Runs the real keeper code against the real compiled programs, with a crowd of traders that gets into trouble, and compares the result with the best that anybody could have done.

```
bench/run.sh [--keeper CHECKOUT] short            under 3 minutes: launch size, 50 markets at 25/s, the main cases of the reviews
bench/run.sh [--keeper CHECKOUT] table [SIZE..]   all sizes (launch, 50, 200) at 2, 25 and 200 requests a second
bench/run.sh [--keeper CHECKOUT] cases [NAME..]   every case of the four reviews, or those named (BROKE_N* works)
bench/run.sh [--keeper CHECKOUT] search           looks for the worst crowd for this keeper and shrinks it
bench/run.sh [--keeper CHECKOUT] spec FILE..      one crowd from a file: what the search wrote, or your own
bench/run.sh [--keeper CHECKOUT] long             table, cases and search
bench/run.sh check [N]                            the model behind the yardstick against the compiled programs
```

Without `--keeper` it tests the checkout it lies in. A checkout needs its `node_modules`. The end code is 0 only if everything passes. Results: `bench/out/<commit>/TABLE.md` and `*.jsonl` (every row has its spec, so it can be run again with `spec`).

Options: `--which full|launch|both` (keeper.ts, launch.ts; default: launch.ts too if the checkout has one), `--jobs 2`, `--minutes 10` and `--seed 1` and `--rate 25` and `--crowd 80` (search), `--most 900` (seconds for one crowd).
Long form in the queue: `~/orch-lab/bin/heavy run --name keeper-stress --mem 4 -- bench/run.sh --keeper CHECKOUT long`.

## What is real, what is modelled

Real: the keeper (its `run()`, with its own reading, planning and budget), Core, FeedRelay and RiskController as compiled (LiteSVM). Prices, margins, refusals, fees and sizes of transactions are the programs' own.
Modelled: time (a clock of our own, so minutes take seconds), slots, a node with a request budget that answers 429, takes time, answers late, fails or loses a transaction (`Node` in `src/spec.ts`), and other people: they pay in, take over, close, open a position right before the keeper's simulation or landing (`Actor`).
Not modelled: priority fees and full blocks, forks, a node that shows old state, the compute limit of a block.

## The yardstick (`src/optimum.ts`)

- *ideal*: everybody is served in the next slot. What a trader keeps then is what his loss is measured against.
- *best plan*: the best of 32 plans that keep to the budget, know every price in advance and read for free.
- *possible*: the best plan with **half** of the requests, the other half being for reading. The verdict asks for this.
- They know what was paid in during the run and when, but not what else a trader did (traded, closed, or was taken over by a stranger).
- All of them obey the keeper's rule for users' markets: never buy at a mark that is further from the feed than the fee pays. What traders and buffers lose while that rule forbids a takeover is nobody's fault here, and nobody "waits" then. The $1,000 that we hold at most on a user's market is lifted for the size table (`LEAN_USER_CAP_USD`), or nearly all of its users' traders would be lost by setting.
- *floor*: what no plan can avoid (a proof by counting). Between floor and best plan nobody knows.

Loss = debts that the buffers or winners paid + what traders lost against the ideal. `src/verdict.ts` has the rule: no debts, nobody starved and no market ended beyond what was possible, traders' losses within 10 % of the ideal, nobody waits over 15 s (or 1.5 times the possible). What our own portfolios gain or lose by it is shown, not judged. Starved = went broke before anybody served him, or was broke for over 10 s.

`check` lets somebody who reads for free act on the compiled programs by one of the plans, and compares the losses.

## Adding a crowd

`src/cases.ts` (named ones; `SEAT_OLD_*`: pushers that post one after the other, with a limit on what the pool may lose) or a JSON file as in `src/spec.ts`. `src/one.ts` runs one with the keeper's log: `node bench/bundle.mjs bench/src/one.ts bench/.out/one.mjs CHECKOUT && . bench/env.sh && node bench/.out/one.mjs NAME -v -g`.
