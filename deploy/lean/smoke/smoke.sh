#!/bin/bash
# smoke.sh IMAGE ROLE   (ROLE = keeper | keeper-leased | pusher). keeper-leased: dead arbiter -> stays standby, /health 503 "arbiter unreachable", never starts the service. Runs the image with throwaway secrets and a stub / dead RPC, then checks for 20 s that the container
# stays up (no crash loop), /health answers (200 or 503), and no secret reached the logs. Needs docker, curl, node on the host. Exit 0 = pass.
set -u
IMG=${1:?image}; ROLE=${2:?role}; HERE=$(cd "$(dirname "$0")" && pwd)
PORT=${SMOKE_HEALTH_PORT:-18080}; RPC_PORT=18899; WAIT=${SMOKE_SECS:-20}
T=$(mktemp -d); chmod 755 "$T"; mkdir -p "$T/secrets" "$T/config"; NAME=smoke-$ROLE-$$; STUB=""
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1; [ -n "$STUB" ] && kill "$STUB" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
fail() { echo "SMOKE FAIL ($ROLE): $*"; echo "--- container logs"; docker logs "$NAME" 2>&1 | tail -60; [ -n "$STUB" ] && { echo "--- stub rpc (alive: $(kill -0 $STUB 2>/dev/null && echo yes || echo no))"; tail -20 "$T/stub.log" 2>/dev/null; echo "--- direct web3 probe"; docker run --rm --network host --entrypoint node -w /app "$IMG" --input-type=module -e "import {Connection} from '@solana/web3.js'; try { console.log(await new Connection('http://127.0.0.1:$RPC_PORT/x','confirmed').getGenesisHash()) } catch (e) { console.log('DEBUG', e.message, e.cause && e.cause.message) }" 2>&1 | tail -5; }; exit 1; }
GEN=EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG
# throwaway keypair, generated with the image's own @solana/web3.js
docker run --rm --entrypoint node -w /app "$IMG" --input-type=module -e "import {Keypair} from '@solana/web3.js'; process.stdout.write(JSON.stringify([...Keypair.generate().secretKey]))" > "$T/secrets/${ROLE%-leased}-keypair.json" || fail "keypair generation"
openssl rand -hex 32 > "$T/secrets/lease.secret"
echo "smoke-hermes-key-$RANDOM$RANDOM" > "$T/secrets/hermes-key"
F='"feedId":"0x0000000000000000000000000000000000000000000000000000000000000001","pda":"11111111111111111111111111111111"'
echo "{\"schema\":\"percolator-lean-stack/1\",\"network\":\"devnet\",\"genesisHash\":\"$GEN\",\"pythFeeds\":{\"BTC\":{$F},\"SOL\":{$F},\"ETH\":{$F}},\"programs\":{}}" > "$T/config/stack-manifest.public.json"
chmod 644 "$T"/secrets/* "$T"/config/*
if [ "$ROLE" = pusher ] || [ "$ROLE" = keeper-leased ]; then node "$HERE/fake-rpc.mjs" $RPC_PORT $GEN >"$T/stub.log" 2>&1 & STUB=$!; for _ in $(seq 1 30); do curl -s -m 1 -d '{"id":1,"method":"getGenesisHash"}' "http://127.0.0.1:$RPC_PORT/" >/dev/null && break; sleep 0.5; done; RPC=http://127.0.0.1:$RPC_PORT; else RPC=http://127.0.0.1:9; fi  # keeper: a dead endpoint; pusher and keeper-leased (the lease agent checks the genesis at boot): a stub that only knows the genesis hash
echo "$RPC/secret-path-$RANDOM" > "$T/secrets/rpc-url"; chmod 644 "$T/secrets/rpc-url"
docker run -d --name "$NAME" --network host --tmpfs /data:uid=10001,gid=10001,mode=0755 \
  -v "$T/secrets:/run/secrets:ro" -v "$T/config:/config:ro" \
  -e HEALTH_PORT=$PORT -e LEAN_RPC_URL_FILE=/run/secrets/rpc-url -e LEAN_RPC_FALLBACKS=$([ "$ROLE" = pusher ] && echo "$RPC" || echo off) -e PUSH_EVERY_MS=3000 -e LEASE_URL=http://127.0.0.1:9 -e LEASE_NAME=test/smoke -e LEAN_CLUSTER=devnet \
  "$IMG" "$ROLE" >/dev/null || fail "docker run"
ANSWERED=""; i=0
while [ $i -lt $WAIT ]; do
  sleep 1; i=$((i+1))
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ] || fail "container exited after ${i}s (exit code $(docker inspect -f '{{.State.ExitCode}}' "$NAME"))"
  c=$(curl -s -o "$T/h.json" -w '%{http_code}' -m 3 "http://127.0.0.1:$PORT/health" || true)
  case "$c" in 200|503) ANSWERED="$c"; BODY=$(head -c 400 "$T/h.json") ;; esac
done
[ -n "$ANSWERED" ] || fail "/health never answered"
if [ "$ROLE" = keeper-leased ]; then
  grep -q 'arbiter unreachable' "$T/h.json" || fail "keeper-leased health does not report the dead arbiter: $(head -c 300 "$T/h.json")"
  docker logs "$NAME" 2>&1 | grep -q 'started keeper service' && fail "keeper-leased started the keeper service without a lease"
fi
[ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ] || fail "container not running at the end"
docker logs "$NAME" > "$T/logs.txt" 2>&1
for f in "$T"/secrets/*; do while read -r line; do [ ${#line} -ge 12 ] && grep -qF -- "$line" "$T/logs.txt" && fail "a secret file's content appears in the logs ($(basename "$f"))"; done < "$f"; done
echo "--- logs (tail)"; tail -15 "$T/logs.txt"
echo "VERIFIED smoke ($ROLE): container up ${WAIT}s, restarts 0, GET /health -> HTTP $ANSWERED $BODY"
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "- smoke \`$ROLE\`: up ${WAIT}s, /health HTTP $ANSWERED" >> "$GITHUB_STEP_SUMMARY"
exit 0
