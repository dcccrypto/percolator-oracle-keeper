#!/bin/bash
# run-local-4.sh (head code, final free preset incl. the round guard) RUNDIR MINUTES : three fast pushers on the same chain and mock Hermes, a 1 % jump every 90 s:
#   shard 1 pipelined, one post a 1.5 s (paid-RPC preset)   shard 2 pipelined, free-RPC preset (10 bps / 20 s)   shard 3 stepwise, free-RPC preset
R=$1; MIN=${2:-12}; S=$(cd "$(dirname "$0")" && pwd); H=${FASTPRICE_HARNESS:?set FASTPRICE_HARNESS}; W=$S/../../..; cd $W; mkdir -p $R
export LEAN_STACK_MANIFEST=$H/local-manifest.json LEAN_RPC_URL=http://127.0.0.1:8999 HERMES_URL=https://127.0.0.1:8443 NODE_EXTRA_CA_CERTS=$H/cert.pem
start() { name=$1; shift; ( env "$@" nohup node --import tsx/esm src/lean-fast-pusher.ts --live > $R/$name.log 2>&1 & echo $! > $R/$name.pid ); }
( OBS_OUT=$R/obs.jsonl OBS_SHARDS=1,2,3 OBS_PAYERS=1:$H/keys/new.json,2:$H/keys/new2.json,3:$H/keys/new3.json nohup node --import tsx/esm scripts/fastprice/observe.ts > $R/obs.log 2>&1 & echo $! > $R/obs.pid )
sleep 3
FREE="FASTPUSH_MOVE_BPS=10 FASTPUSH_MAX_GAP_MS=16000 FASTPUSH_MIN_GAP_MS=4000 FASTPUSH_MIN_ROUND_GAP_MS=12000 FASTPUSH_WATCH_MS=1000 FASTPUSH_POLL_MS=300"
start p15 LEAN_KEYPAIR=$H/keys/new.json FASTPUSH_SHARD=1 FASTPUSH_PIPELINE=1 FASTPUSH_MAX_GAP_MS=1500 FASTPUSH_MOVE_BPS=1 FASTPUSH_MIN_GAP_MS=1000 FASTPUSH_METRICS_FILE=$R/p15-metrics.jsonl
start pfree LEAN_KEYPAIR=$H/keys/new2.json FASTPUSH_SHARD=2 FASTPUSH_PIPELINE=1 $FREE FASTPUSH_METRICS_FILE=$R/pfree-metrics.jsonl
start sfree LEAN_KEYPAIR=$H/keys/new3.json FASTPUSH_SHARD=3 $FREE FASTPUSH_METRICS_FILE=$R/sfree-metrics.jsonl
( for i in $(seq 1 $((MIN*60/90))); do sleep 90; f=$(echo BTC SOL ETH | cut -d' ' -f$(( (i-1)%3+1 ))); b=$(( (i%2)*200-100 )); curl -sk "https://127.0.0.1:8443/jump?feed=$f&bps=$b" >> $R/jumps.log; echo " $(date +%s)" >> $R/jumps.log; done ) & echo $! > $R/jumps.pid
( while true; do echo "$(date +%s) $(uptime | sed 's/.*load averages: //')" >> $R/load.log; sleep 30; done ) & echo $! > $R/load.pid
echo "started $(date -u +%FT%TZ) for $MIN min" > $R/started
sleep $((MIN*60))
for n in p15 pfree sfree obs jumps load; do kill $(cat $R/$n.pid) 2>/dev/null; done
echo "stopped $(date -u +%FT%TZ)" > $R/stopped
