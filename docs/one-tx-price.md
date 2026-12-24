# Price and mark in one transaction

Today a price needs several transactions and then a crank. Here both are one. Two lanes; code in `src/lean/one-tx*.ts`, entry `src/lean-one-tx.ts`.

**Core lane (`ONETX_ROLE=core`).** A fully verified Pyth price: create, write, verify, update, close, crank. Since 26 Aug 2026 Pyth needs 3 signatures, not 13, so it fits
the larger transaction format (v1, 4,096 bytes; on devnet and mainnet since September 2026). It works with the relay that is deployed. Pyth's times are whole seconds:
at most one new price a second.
- Three markets: 2,550 bytes, 241,000 to 251,000 units, one signature. Without v1 (1,232 bytes) one market is 16 bytes too long, even with a lookup table.
- v1 needs its loaded-data field; without it the transaction is refused (`tx-v1.ts` `LOADED_BYTES`).
- A crank that is refused (halted market) is left out and the prices still land.

**Pair lane (`lead`, `cosign`).** Two of our pushers sign their own prices from exchange streams; FeedRelay op 8 checks them (percolator-lean `docs/fast-lane.md`, not
deployed). At most one transaction a slot; three markets 940 bytes, 15,400 units, two signatures. The co-signer builds the message itself and never signs bytes that
it was given. If one of the two is away the lane is silent and the Core lane moves the mark.

**Tokens without a Pyth feed.** `pool-watch.ts` reads the pool by subscription: a swap is seen within a slot or two. What is signed is a 15 s average.

**What to choose** (real ticks of 23 Dec 2026, real programs, virtual clock; 60 ms to the pusher and 120 ms to the leader are assumed). BTC, busy ten minutes, 240 ms slots:

| sends | mean gap mark to exchange | gaps over 5 bps last (median / p95 / max) | SOL a day |
|---|---|---|---|
| pair, every slot | 0.77 bps | 130 / 420 / 420 ms | 3.6 |
| pair, at 1 bp | 0.80 | 110 / 480 / 480 | 1.9 |
| **pair, at 2 bps** | 1.09 | 90 / 500 / 500 | 1.0 |
| pair, at 5 bps | 1.82 | 180 / 180 / 500 | 0.4 |
| Core, at 1 bp | 2.38 | 320 / 2,090 / 3,200 | 0.3 |

Run: `scripts/onetx/start-chain.sh`, `scripts/onetx/run-chain.ts` (local chain), `sizes.ts`, `see-prices.ts` (live exchange prices, reads only).

Everything runs on free RPC. Helius is configuration: `ONETX_RPC_URL`, `ONETX_WS_URL`, `ONETX_SEND_URLS`, `POOL_WS_URL`. Not yet: a tip for Helius Sender, a run on devnet.
