# Fast Pyth pusher (`src/lean-fast-pusher.ts`)

Same programs, same feed accounts (`shard 0` is what the relay reads) and same devnet-only guard as `lean-pyth-pusher.ts`. Different timing. The old pusher stays as it is; nothing here starts by itself.

## What it does differently
| | old (`lean-pyth-pusher.ts`) | fast |
|---|---|---|
| when it posts | every 30 s (PUSH_EVERY_MS) | when a feed moved `FASTPUSH_MOVE_BPS` (3) from the chain, or `FASTPUSH_MAX_GAP_MS` (5 s) after its last post; feeds at half the way ride along; at most one post per feed per `FASTPUSH_MIN_GAP_MS` (1 s: Hermes publish times are whole seconds) |
| data | fetch, then read chain, then post | one Hermes request per `FASTPUSH_WATCH_MS` (500 ms); the payload that decided is the payload posted |
| steps on the critical path | 4 transactions, each confirmed before the next | 2 (A = create/init/first part of the VAA, B = rest + verify + most urgent update); other updates go in parallel after B; `FASTPUSH_PIPELINE=1` sends A, B and the rest back to back with falling priority fees (A > B > U) and repeats once step by step if that fails |
| close of the scratch account | last transaction, waited for | first instruction of the next round's A |
| reads before posting | getMultipleAccounts + getAccountInfo + rent + blockhash per transaction | none: chain publish time kept locally (re-read every 60 s), scratch state kept, rent cached by size, blockhash reused 10 s |
| VAA | as sent by Hermes | cut to 13 signatures (guardian quorum) when more arrive |
| several feeds moving | one cycle for all, everyone waits | up to `FASTPUSH_SLOTS` (3) rounds in flight, each with its own scratch account (`pyth-vaa-0..2`); a feed in flight is not posted twice |
| confirmation poll | 1500 ms | `FASTPUSH_POLL_MS` (200 ms): the gateway answers getSignatureStatuses from its websocket plane, so this costs the free budget nothing |

## Config (env)
`LEAN_STACK_MANIFEST`, `LEAN_KEYPAIR`, `LEAN_RPC_URL`, `PUSH_FEEDS`, Hermes key as in `lean-pyth-pusher.ts` (keychain / key file / env, never printed), `PUSH_HEALTH_FILE`, `FASTPUSH_SHARD` (0), `FASTPUSH_MOVE_BPS`, `FASTPUSH_MAX_GAP_MS`, `FASTPUSH_MIN_GAP_MS`, `FASTPUSH_MIN_ROUND_GAP_MS` (0 = off; budget guard: no round starts sooner than this after the last), `FASTPUSH_MIN_MOVE_ROUND_GAP_MS` (0 = same; spacing for a round that carries a feed that moved), `FASTPUSH_MAX_MOVE_ROUNDS_PER_HOUR` (0 = off; beyond it only timers post), `FASTPUSH_RPC_TIMEOUT_MS`, `FASTPUSH_WATCH_MS`, `FASTPUSH_SLOTS`, `FASTPUSH_POLL_MS`, `FASTPUSH_CU_PRICE`, `FASTPUSH_HOP_PROCESSED`, `FASTPUSH_PIPELINE`, `FASTPUSH_WITH_FRAC`, `FASTPUSH_METRICS_FILE` (one JSON line per round: timings, transactions, RPC calls). Starts only with `--live`.

Presets (see RESULT.md for measured cost): free devnet RPC `MOVE_BPS=10 MAX_GAP_MS=16000 MIN_GAP_MS=4000 MIN_ROUND_GAP_MS=12000 MIN_MOVE_ROUND_GAP_MS=4000 MAX_MOVE_ROUNDS_PER_HOUR=180 WATCH_MS=1000 POLL_MS=300 PIPELINE=1`; paid RPC, one post a second `MOVE_BPS=1 MAX_GAP_MS=1500 PIPELINE=1`.

## Limits
- All feeds of PUSH_FEEDS must be entitled for the Hermes key (one batched request). The old pusher's per-feed probing is not ported: take an unentitled feed out of PUSH_FEEDS.
- Hermes `publish_time` has one-second resolution and the push oracle refuses an update that is not newer, so one post per feed per second is the ceiling, whatever the slot time.
- A pipelined round can fail when the leader runs B before A; the retry costs one wasted transaction fee (5000 lamports) and about one round of time.
- Rollout: stop the old pusher service, start this one with the same key and shard. Rollback: the reverse; the scratch accounts `pyth-vaa-N` hold ~0.01 SOL each of rent that comes back with the next round's close.
