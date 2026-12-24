#!/bin/bash
# run-local-1s.sh RUNDIR MINUTES : what a post every ~1.5 s takes. Fast pusher stepwise (shard 1) and pipelined (shard 2), max gap 1500 ms, 1 bps move, same chain and mock Hermes.
R=$1; MIN=${2:-12}; S=$(cd "$(dirname "$0")" && pwd); H=${FASTPRICE_HARNESS:?set FASTPRICE_HARNESS to the harness work dir (dump/ keys/ run/ gs0.json cert.pem local-manifest.json live there; see ../README.md)}; W=$S/../../..; cd $W
export LEAN_STACK_MANIFEST=$H/local-manifest.json LEAN_RPC_URL=http://127.0.0.1:8999 HERMES_URL=https://127.0.0.1:8443 NODE_EXTRA_CA_CERTS=$H/cert.pem
start() { name=$1; shift; ( env "$@" nohup node --import tsx/esm src/lean-fast-pusher.ts --live > $R/$name.log 2>&1 & echo $! > $R/$name.pid ); }
( OBS_OUT=$R/obs.jsonl OBS_SHARDS=1,2 OBS_PAYERS=1:$H/keys/new.json,2:$H/keys/new2.json nohup node --import tsx/esm scripts/fastprice/observe.ts > $R/obs.log 2>&1 & echo $! > $R/obs.pid )
sleep 3
C="FASTPUSH_MAX_GAP_MS=1500 FASTPUSH_MOVE_BPS=1 FASTPUSH_MIN_GAP_MS=1000"
start seq LEAN_KEYPAIR=$H/keys/new.json FASTPUSH_SHARD=1 FASTPUSH_METRICS_FILE=$R/seq-metrics.jsonl $C
start pipe LEAN_KEYPAIR=$H/keys/new2.json FASTPUSH_SHARD=2 FASTPUSH_PIPELINE=1 FASTPUSH_METRICS_FILE=$R/pipe-metrics.jsonl $C
( while true; do echo "$(date +%s) $(uptime | sed 's/.*load averages: //')" >> $R/load.log; sleep 30; done ) & echo $! > $R/load.pid
echo "started $(date -u +%FT%TZ) for $MIN min" > $R/started
sleep $((MIN*60))
for n in seq pipe obs load; do kill $(cat $R/$n.pid) 2>/dev/null; done
echo "stopped $(date -u +%FT%TZ)" > $R/stopped
