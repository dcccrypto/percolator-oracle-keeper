#!/bin/bash
# run-local-5.sh RUNDIR MINUTES : the FINAL free-RPC preset (round guards incl. move spacing and hourly cap), a 1 % jump every 60 s
#   shard 1 pipelined (the poster)   shard 2 stepwise
R=$1; MIN=${2:-20}; S=$(cd "$(dirname "$0")" && pwd); H=${FASTPRICE_HARNESS:?set FASTPRICE_HARNESS}; W=$S/../../..; cd $W; mkdir -p $R
export LEAN_STACK_MANIFEST=$H/local-manifest.json LEAN_RPC_URL=http://127.0.0.1:8999 HERMES_URL=https://127.0.0.1:8443 NODE_EXTRA_CA_CERTS=$H/cert.pem
start() { name=$1; shift; ( env "$@" nohup node --import tsx/esm src/lean-fast-pusher.ts --live > $R/$name.log 2>&1 & echo $! > $R/$name.pid ); }
( OBS_OUT=$R/obs.jsonl OBS_SHARDS=1,2 OBS_PAYERS=1:$H/keys/new.json,2:$H/keys/new2.json nohup node --import tsx/esm scripts/fastprice/observe.ts > $R/obs.log 2>&1 & echo $! > $R/obs.pid )
sleep 3
FREE="FASTPUSH_MOVE_BPS=10 FASTPUSH_MAX_GAP_MS=16000 FASTPUSH_MIN_GAP_MS=4000 FASTPUSH_MIN_ROUND_GAP_MS=12000 FASTPUSH_MIN_MOVE_ROUND_GAP_MS=4000 FASTPUSH_MAX_MOVE_ROUNDS_PER_HOUR=180 FASTPUSH_WATCH_MS=1000 FASTPUSH_POLL_MS=300"
start pfree LEAN_KEYPAIR=$H/keys/new.json FASTPUSH_SHARD=1 FASTPUSH_PIPELINE=1 $FREE FASTPUSH_METRICS_FILE=$R/pfree-metrics.jsonl
start sfree LEAN_KEYPAIR=$H/keys/new2.json FASTPUSH_SHARD=2 $FREE FASTPUSH_METRICS_FILE=$R/sfree-metrics.jsonl
( for i in $(seq 1 $MIN); do sleep 60; f=$(echo BTC SOL ETH | cut -d' ' -f$(( (i-1)%3+1 ))); b=$(( (i%2)*200-100 )); curl -sk "https://127.0.0.1:8443/jump?feed=$f&bps=$b" >> $R/jumps.log; echo " $(date +%s)" >> $R/jumps.log; done ) & echo $! > $R/jumps.pid
( while true; do echo "$(date +%s) $(uptime | sed 's/.*load averages: //')" >> $R/load.log; sleep 30; done ) & echo $! > $R/load.pid
echo "started $(date -u +%FT%TZ) for $MIN min" > $R/started
sleep $((MIN*60))
for n in pfree sfree obs jumps load; do kill $(cat $R/$n.pid) 2>/dev/null; done
echo "stopped $(date -u +%FT%TZ)" > $R/stopped
