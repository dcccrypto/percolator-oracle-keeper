#!/bin/bash
# lean-service.sh — persistent Lean keeper service for a devnet stack (run by launchd; see docs/lean-keeper-service.md).
# Loop: discover the markets users created (scripts/lean-discover.ts) -> run TWO lean-keeper processes (LEAN_ROLE=relay: FeedRelay crank + funding + liquidations;
# LEAN_ROLE=rc: RiskController crank / drain / syncRec) on exactly that set -> re-discover every DISCOVER_SECS; when the served set changes the keepers restart on the new files.
# Devnet only (the genesis hash is asserted by the keeper and by lean-discover). Keys are files; nothing secret is printed.
#   required env: LEAN_STACK_MANIFEST (public stack manifest json, has programs/dex/genesisHash), LEAN_KEYPAIR (liquidator/payer key file), SVC_DIR (state + logs)
#   optional env: LEAN_RPC_URL (default https://api.devnet.solana.com), LEAN_RPC_FALLBACKS, LEAN_RPC_FALLBACK_FILE (file whose first line is one more fallback url; never logged),
#                 LIQ_PORTFOLIO_FILE (takeover portfolio address), DISCOVER_SECS (180)
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); cd "$HERE"
: "${LEAN_STACK_MANIFEST:?}" "${LEAN_KEYPAIR:?}" "${SVC_DIR:?}"
export LEAN_CLUSTER=devnet LEAN_PRICE_SOURCE=pyth
export LEAN_RPC_URL=${LEAN_RPC_URL:-https://api.devnet.solana.com}
FB=${LEAN_RPC_FALLBACKS:-https://devnet.rpcpool.com}
[ -n "${LEAN_RPC_FALLBACK_FILE:-}" ] && [ -f "$LEAN_RPC_FALLBACK_FILE" ] && FB="$FB,$(head -1 "$LEAN_RPC_FALLBACK_FILE" | tr -d ' \r\n')"
export LEAN_RPC_FALLBACKS="$FB"
DISCOVER_SECS=${DISCOVER_SECS:-180}
mkdir -p "$SVC_DIR/run" "$SVC_DIR/logs"; R="$SVC_DIR/run"
TSX="$HERE/node_modules/.bin/tsx"
# single instance per SVC_DIR (two services would crank the same markets twice)
if ! mkdir "$R/lock" 2>/dev/null; then
  op=$(cat "$R/lock/pid" 2>/dev/null); if [ -n "$op" ] && kill -0 "$op" 2>/dev/null; then echo "lean-service already running (pid $op)"; exit 1; fi
  rm -rf "$R/lock"; mkdir "$R/lock" || exit 1
fi
echo $$ > "$R/lock/pid"
ts() { date -u +%FT%TZ; }
rotate() { [ -f "$1" ] && [ "$(wc -c < "$1")" -gt 20000000 ] && mv -f "$1" "$1.1"; return 0; }
say() { echo "$(ts) svc: $*"; }
PIDS=()
stop_all() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; for i in $(seq 1 25); do alive=0; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -0 "$p" 2>/dev/null && alive=1; done; [ $alive = 0 ] && break; sleep 1; done; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -9 "$p" 2>/dev/null; done; PIDS=(); }
trap 'say "signal: stopping keepers"; stop_all; rm -rf "$R/lock"; exit 0' INT TERM
start_keeper() { # role
  local role=$1 extra=()
  if [ "$role" = relay ]; then extra=(LEAN_RELAY_FILE="$R/relay.json" LEAN_RELAY_POLL_MS=${LEAN_RELAY_POLL_MS:-6000} LEAN_RELAY_FUND_MS=${LEAN_RELAY_FUND_MS:-60000} LEAN_RPC_SHARE=${LEAN_RELAY_RPC_SHARE:-0.35}); else extra=(LEAN_RC_FILE="$R/rc.json" LEAN_RC_POLL_MS=${LEAN_RC_POLL_MS:-10000} LEAN_RC_CRANK_MS=${LEAN_RC_CRANK_MS:-60000} LEAN_RC_SYNC_MS=${LEAN_RC_SYNC_MS:-300000} LEAN_RPC_SHARE=${LEAN_RC_RPC_SHARE:-0.2}); fi
  [ -n "${LIQ_PORTFOLIO_FILE:-}" ] && [ -f "$LIQ_PORTFOLIO_FILE" ] && extra+=(LIQ_PORTFOLIO="$(head -1 "$LIQ_PORTFOLIO_FILE" | tr -d ' \r\n')")
  rotate "$SVC_DIR/logs/keeper-$role.log"
  # exec: the background pid IS the node process running the keeper (a tsx wrapper pid would leave the real keeper behind on a kill)
  ( exec env LEAN_MANIFEST="$R/manifest.json" LEAN_ROLE=$role LEAN_HEALTH_FILE="$R/health-$role.json" LEAN_HEALTH_MS=5000 LEAN_STATS_MS=60000 LEAN_KEEPER_NAME="lean-keeper-$role" "${extra[@]}" \
    node --import tsx/esm src/lean-keeper.ts --live >> "$SVC_DIR/logs/keeper-$role.log" 2>&1 ) &
  PIDS+=($!); say "started $role keeper pid $!"
}
LAST=""
while true; do
  rotate "$SVC_DIR/logs/discover.log"
  if "$TSX" scripts/lean-discover.ts --stack "$LEAN_STACK_MANIFEST" --out "$R" >> "$SVC_DIR/logs/discover.log" 2>&1; then rc=0; else rc=$?; fi
  tail -1 "$SVC_DIR/logs/discover.log" > "$R/last-discover.txt"; date +%s > "$R/last-discover-ts"
  [ $rc = 0 ] && date +%s > "$R/last-discover-ok-ts"   # health reads THIS one: a failing discovery must not look healthy
  if [ $rc = 0 ]; then
    SIG=$(cat "$R/relay.json" "$R/rc.json" 2>/dev/null | shasum | cut -c1-16); N=$(grep -c '"cfg"' "$R/relay.json" 2>/dev/null || true); N=${N:-0}
    dead=0; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && ! kill -0 "$p" 2>/dev/null && dead=1; done
    if [ "$N" -eq 0 ]; then
      if [ ${#PIDS[@]} -gt 0 ]; then say "nothing to serve: stopping keepers"; stop_all; fi; LAST=""
    elif [ "$SIG" != "$LAST" ] || [ $dead = 1 ] || [ ${#PIDS[@]} = 0 ]; then
      say "serving $N relay market(s) (set $SIG, was ${LAST:-none}, dead child $dead): (re)starting keepers"
      stop_all; start_keeper relay; grep -q '"cfg"' "$R/rc.json" && start_keeper rc; LAST=$SIG
    fi
  else say "discover rc=$rc (keeping the running keepers)"; fi
  # sleep in 5 s steps: a signal is handled quickly and a crashed keeper is noticed within ~30 s instead of the next full discovery
  waited=0; while [ $waited -lt "$DISCOVER_SECS" ]; do
    sleep 5; waited=$((waited + 5))
    if [ $waited -ge 30 ]; then for p in "${PIDS[@]:-}"; do [ -n "$p" ] && ! kill -0 "$p" 2>/dev/null && { say "a keeper child died: re-running discovery now"; waited=$DISCOVER_SECS; break; }; done; fi
  done
done
