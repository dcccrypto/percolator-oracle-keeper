#!/bin/bash
# run-devnet.sh MINUTES : the fast pusher on DEVNET, own payer, own shard (9) so the live feeds (shard 0) are not touched, through the shared gateway with its own label "fastprice".
# Needs a Hermes key the test process may read: HERMES_KEY_FILE=/path (first line = key). Nothing is printed. Stop: kill $(cat run/devnet/fast.pid)
# Gentle on the free budget: a post on a >= 10 bps move, or every 20 s per feed (about 0.15 round/s, ~0.5 upstream request/s).
MIN=${1:-35}; S=$(cd "$(dirname "$0")" && pwd); H=${FASTPRICE_HARNESS:?set FASTPRICE_HARNESS to the harness work dir (dump/ keys/ run/ gs0.json cert.pem local-manifest.json live there; see ../README.md)}; W=$S/../../..; R=$H/run/devnet; mkdir -p $R; cd $W
: "${HERMES_KEY_FILE:?set HERMES_KEY_FILE to a file holding the Hermes key}"
export LEAN_STACK_MANIFEST=/Users/khubair/leanmig/svc/lean-devnet/stack-manifest.public.json LEAN_KEYPAIR=$H/keys/devnet-fast.json LEAN_RPC_URL=http://127.0.0.1:8821/fastprice
export FASTPUSH_SHARD=9 FASTPUSH_MOVE_BPS=${FASTPUSH_MOVE_BPS:-10} FASTPUSH_MAX_GAP_MS=${FASTPUSH_MAX_GAP_MS:-20000} FASTPUSH_MIN_GAP_MS=2000 FASTPUSH_WATCH_MS=1000 FASTPUSH_POLL_MS=300 FASTPUSH_METRICS_FILE=$R/fast-metrics.jsonl
( nohup node --import tsx/esm src/lean-fast-pusher.ts --live > $R/fast.log 2>&1 & echo $! > $R/fast.pid )
( OBS_RPC=http://127.0.0.1:8821/fastprice OBS_SHARDS=0,9 OBS_MS=1000 OBS_OUT=$R/obs.jsonl OBS_PAYERS=9:$H/keys/devnet-fast.json nohup node --import tsx/esm scripts/fastprice/observe.ts > $R/obs.log 2>&1 & echo $! > $R/obs.pid )
sleep $((MIN*60)); kill $(cat $R/fast.pid) $(cat $R/obs.pid)
