#!/bin/bash
# stack.sh start PART.. | kill PART.. | status : the exchange of this scene on the runner, each part by its own PID file. Parts: validator doors scene robot-0..2 feed server-0..2 saver helper wishes app
set -u; H=$(cd "$(dirname "$0")" && pwd); W=${WORK:?}; K=${KEEPER:?}; LEAN=${LEAN:?}; FEED=${FEED:?}; APP=${APP:?}; M=$H/manifest.json; mkdir -p $W/{logs,pids,run,cache,nopolicies}
j() { python3 -I -c "import json,sys;d=json.load(open(sys.argv[1]));print(eval(sys.argv[2]))" $M "$1"; }
run() { n=$1; d=$2; shift 2; ( cd "$d" && exec nohup "$@" >> "$W/logs/$n.log" 2>&1 ) & echo $! > "$W/pids/$n.pid"; }
TS="node --import tsx/esm"
one() { n=$1; case $n in
 validator) . $W/env; run $n $W solana-test-validator --ledger $W/ledger --reset --quiet --mint $PAYER --account-dir $W/accounts --warp-slot $((SLOT + 200)) --ticks-per-slot 49 --url https://api.devnet.solana.com --clone-feature-set --deactivate-feature rent6iVy6PDoViPBeJ6k5EJQrkj62h7DPyLbWGHwjrC --deactivate-feature rntCigrTppP5JdZz7K8TyN9sMzLdAcXp8SejYpVpX6D --limit-blockstore-size 50000000;;
 doors) run $n $H node $H/door.mjs 9100 9110 9120;;
 scene) run $n $K env KEEPER=$K HERE=$H WORK=$W $TS $H/scene.mts;;
 robot-*) i=${n#robot-}; [ -f $W/run/user-feeds-$i.json ] || cp $H/feeds.json $W/run/user-feeds-$i.json
   run $n $K env PFP_RPC_URL=http://127.0.0.1:9100 PFP_EXPECT_GENESIS=$(j "d['genesisHash']") PFP_PROGRAM_ID=$(j "d['programs']['push_feed']['id']") PFP_SET=$(j "d['singletons']['pushSet']") PFP_RELAY_PROGRAM=$(j "d['programs']['feed_relay']['id']") PFP_CORE_PROGRAM=$(j "d['programs']['percolator']['id']") PFP_KEYPAIR=$W/keys/pusher-$i.json PFP_TICK_MS=10000 PFP_TICK_PHASE_MS=$((3333 * i)) PFP_LAND_WAIT_MS=5000 PFP_USER_FEEDS=1 PFP_USER_FEEDS_MS=10000 PFP_USER_FEEDS_STATE=$W/run/user-feeds-$i.json PFP_POLICY_DIR=$W/nopolicies PFP_POOL_RPC_URL=https://api.mainnet-beta.solana.com PFP_RPC_SHARE=0.2 PFP_LUT_FILE=$W/run/lut-$i.json PFP_HEALTH_FILE=$W/run/health-p$i.json PFP_SOURCE_CACHE_DIR=$W/cache $TS src/lean-pushfeed-pusher.ts --live;;
 feed) run $n $FEED env OF_RPC_URL=http://127.0.0.1:9100 OF_POOL_RPC_URL=https://api.mainnet-beta.solana.com OF_MANIFEST=$M OF_FEEDS=$W/run/user-feeds-0.json OF_MARKETS=$W/run/markets.json OF_PORT=24860 $TS src/lean-orders-feed.ts;;
 server-*) i=${n#server-}; python3 -I - $i $W <<'P'
import json,sys
n,w=int(sys.argv[1]),sys.argv[2]; keys=[l for l in open(f"{w}/env").read().split('KEYS="')[1].split('"')[0].split()]
json.dump({"idx":n,"port":24851+n,"peers":[f"ws://127.0.0.1:{24851+i}" for i in range(3)],"rpc":"http://127.0.0.1:9100","wss":"ws://127.0.0.1:9101","feed":"http://127.0.0.1:24860","markets":f"{w}/run/markets.json","keys":keys,"keyFile":f"{w}/keys/pusher-{n}.json"},open(f"{w}/run/s{n}.json","w"))
P
   run $n $LEAN/companions env CFG=$W/run/s$i.json node orders-server.mjs;;
 saver|helper|wishes) case $n in saver) e="LEAN_RPC_FALLBACKS=http://127.0.0.1:9110 LEAN_RPC_PER_MIN=200";; helper) e="LEAN_RPC_FALLBACKS=http://127.0.0.1:9110 LEAN_RPC_PER_MIN=120";;
   wishes) e="LEAN_RPC_FALLBACKS=http://127.0.0.1:9110,http://127.0.0.1:9120 LEAN_RPC_PER_MIN=60 LEAN_WISH_BEHIND=0 LEAN_WISH_WS=ws://127.0.0.1:9101,ws://127.0.0.1:9111,ws://127.0.0.1:9121";; esac
   run $n $K env LEAN_KEEPER=$n LEAN_CLUSTER=devnet LEAN_STACK_MANIFEST=$M LEAN_RPC_URL=http://127.0.0.1:9100 $e LEAN_KEYPAIR=$W/keys/$n.json LEAN_HEALTH_FILE=$W/run/health-$n.json $TS src/lean-keeper.ts --live;;
 app) run $n $APP/app npx next start -p 3000;;
 tls) run $n $H env WORK=$W node $H/tls.mjs;;
 esac; }
c=$1; shift
for n in "$@"; do p=$(cat $W/pids/$n.pid 2>/dev/null); case $c in
 start) one $n;;
 kill) [ -n "$p" ] && kill -9 $p 2>/dev/null; : > $W/pids/$n.pid; echo "killed $n ($p)";;
 status) { [ -n "$p" ] && kill -0 $p 2>/dev/null; } && echo "$n up" || echo "$n DOWN";; esac; done
