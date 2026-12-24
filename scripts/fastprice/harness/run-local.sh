#!/bin/bash
# run-local.sh RUNDIR MINUTES : old pusher (shard 0), fast pusher step by step (shard 1), fast pusher pipelined (shard 2), all on the same local chain and the same mock Hermes, 1 % jumps every 90 s
R=$1; MIN=${2:-33}; S=$(cd "$(dirname "$0")" && pwd); H=${FASTPRICE_HARNESS:?set FASTPRICE_HARNESS to the harness work dir (dump/ keys/ run/ gs0.json cert.pem local-manifest.json live there; see ../README.md)}; W=$S/../../..; cd $W
export LEAN_STACK_MANIFEST=$H/local-manifest.json LEAN_RPC_URL=http://127.0.0.1:8999 HERMES_URL=https://127.0.0.1:8443 NODE_EXTRA_CA_CERTS=$H/cert.pem
start() { name=$1; shift; ( env "$@" nohup node --import tsx/esm ${ENTRY} --live > $R/$name.log 2>&1 & echo $! > $R/$name.pid ); }
cp $H/run/truth.jsonl $R/truth-before.jsonl 2>/dev/null
( OBS_OUT=$R/obs.jsonl OBS_SHARDS=0,1,2 OBS_PAYERS=0:$H/keys/old.json,1:$H/keys/new.json,2:$H/keys/new2.json nohup node --import tsx/esm scripts/fastprice/observe.ts > $R/obs.log 2>&1 & echo $! > $R/obs.pid )
sleep 3
ENTRY=src/lean-pyth-pusher.ts start old LEAN_KEYPAIR=$H/keys/old.json PUSH_EVERY_MS=30000 PUSH_FEEDS=BTC,SOL,ETH PUSH_HEALTH_FILE=$R/old-health.json
ENTRY=src/lean-fast-pusher.ts start seq LEAN_KEYPAIR=$H/keys/new.json FASTPUSH_SHARD=1 FASTPUSH_METRICS_FILE=$R/seq-metrics.jsonl
ENTRY=src/lean-fast-pusher.ts start pipe LEAN_KEYPAIR=$H/keys/new2.json FASTPUSH_SHARD=2 FASTPUSH_PIPELINE=1 FASTPUSH_METRICS_FILE=$R/pipe-metrics.jsonl
( for i in $(seq 1 $((MIN*60/90))); do sleep 90; f=$(echo BTC SOL ETH | cut -d' ' -f$(( (i-1)%3+1 ))); b=$(( (i%2)*200-100 )); curl -sk "https://127.0.0.1:8443/jump?feed=$f&bps=$b" >> $R/jumps.log; echo " $(date +%s)" >> $R/jumps.log; done ) & echo $! > $R/jumps.pid
( while true; do echo "$(date +%s) $(uptime | sed 's/.*load averages: //')" >> $R/load.log; sleep 30; done ) & echo $! > $R/load.pid
echo "started $(date -u +%FT%TZ) for $MIN min" > $R/started
sleep $((MIN*60))
for n in old seq pipe obs jumps load; do kill $(cat $R/$n.pid) 2>/dev/null; done
echo "stopped $(date -u +%FT%TZ)" > $R/stopped
