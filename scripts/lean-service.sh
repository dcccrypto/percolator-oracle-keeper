#!/bin/bash
# lean-service.sh — persistent Lean keeper service for a devnet stack (run by launchd; see docs/lean-keeper-service.md).
# Loop: discover the markets users created (scripts/lean-discover.ts) -> run TWO lean-keeper processes (LEAN_ROLE=relay: FeedRelay crank + funding + liquidations;
# LEAN_ROLE=rc: RiskController crank / drain / syncRec) on exactly that set -> re-discover every DISCOVER_SECS; when the served set changes the keepers restart on the new files.
# Cluster by env: LEAN_CLUSTER=devnet (default) | mainnet-beta (alias mainnet). The genesis hash is asserted by the keeper and by lean-discover against the cluster AND the manifest.
# mainnet-beta (docs/lean-keeper-mainnet.md): LEAN_RPC_URL required (no public default), CONFIRM_MAINNET=yes required, price source pyth only (HERMES_KEY_FILE / PYTH_KEY / HERMES_URL for the keeper),
#   DRY unless LEAN_SERVICE_LIVE=1 (devnet keeps --live). LEAN_SERVICE_CHECK_ONLY=1 prints the resolved settings (no urls, no keys) and exits 0 before anything starts. Keys are files; nothing secret is printed.
#   required env: LEAN_STACK_MANIFEST (public stack manifest json, has programs/dex/genesisHash), LEAN_KEYPAIR (liquidator/payer key file), SVC_DIR (state + logs)
#   optional env: LEAN_RPC_URL (default https://api.devnet.solana.com), LEAN_RPC_FALLBACKS, LEAN_RPC_FALLBACK_FILE (file whose first line is one more fallback url; never logged),
#                 LIQ_PORTFOLIO_FILE (takeover portfolio addresses, one per line), DISCOVER_SECS (180)
# LEAN_SERVICE_SET=user runs an instance for USER-TOKEN markets only (keeper LEAN_ROLE=user on adapter.json + rc.json; docs/lean-user-markets.md). It is a second instance of this script with its own SVC_DIR,
#   LEAN_KEYPAIR and LEAN_RPC_URL; LEAN_USER_MARKETS_MAX (200). Unset / relay = the Pyth markets, and no user market at all: neither instance can slow the other down.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); cd "$HERE"
: "${LEAN_STACK_MANIFEST:?}" "${LEAN_KEYPAIR:?}" "${SVC_DIR:?}"
# mainnet-beta endpoint rule: https, or plain http only to loopback (anchored: http://localhost.example.com is NOT loopback)
# a userinfo '@' anywhere in the authority (http://localhost:1@evil.example.com) is refused for http; https is not loopback-checked here, the keeper parses the host
rpc_ok() { case "$1" in
    http://*) auth=${1#http://}; auth=${auth%%/*}; auth=${auth%%\?*}; auth=${auth%%#*}; case "$auth" in *@*|*\\*) return 1 ;; esac ;;
  esac
  case "$1" in https://*|http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost|http://localhost:*|http://localhost/*) return 0 ;; *) return 1 ;; esac; }
case "${LEAN_CLUSTER:-devnet}" in
  devnet) CLUSTER=devnet; LIVE_ARG=--live ;;
  mainnet|mainnet-beta) CLUSTER=mainnet-beta; LIVE_ARG=""
    [ -n "${LEAN_RPC_URL:-}" ] || { echo "lean-service: LEAN_RPC_URL is required on mainnet-beta (no default endpoint)"; exit 2; }
    [ "${CONFIRM_MAINNET:-}" = yes ] || { echo "lean-service: mainnet-beta needs CONFIRM_MAINNET=yes"; exit 2; }
    rpc_ok "$LEAN_RPC_URL" || { echo "lean-service: the mainnet-beta RPC url must be https"; exit 2; }
    if [ "${LEAN_SERVICE_LIVE:-0}" = 1 ]; then LIVE_ARG=--live; else unset LEAN_LIVE; fi ;;  # an inherited LEAN_LIVE=1 must not make the keeper sign: dry unless LEAN_SERVICE_LIVE=1
  *) echo "lean-service: LEAN_CLUSTER must be devnet | mainnet-beta"; exit 2 ;;
esac
[ "${LEAN_PRICE_SOURCE:-pyth}" = pyth ] || { echo "lean-service: the service runs LEAN_PRICE_SOURCE=pyth only"; exit 2; }
export LEAN_CLUSTER=$CLUSTER LEAN_PRICE_SOURCE=pyth
# what this instance serves: the keeper role that cranks and liquidates, and the file with its markets
case "$(printf %s "${LEAN_SERVICE_SET:-relay}" | tr A-Z a-z)" in
  relay) export LEAN_SERVICE_SET=relay; MAIN=relay; SET_FILE=relay.json ;;
  user) export LEAN_SERVICE_SET=user; MAIN=user; SET_FILE=adapter.json ;;
  *) echo "lean-service: LEAN_SERVICE_SET must be relay | user"; exit 2 ;;
esac
if [ "$CLUSTER" = devnet ]; then export LEAN_RPC_URL=${LEAN_RPC_URL:-https://api.devnet.solana.com}; FB=${LEAN_RPC_FALLBACKS:-https://devnet.rpcpool.com}; else FB=${LEAN_RPC_FALLBACKS:-}; fi
[ -n "${LEAN_RPC_FALLBACK_FILE:-}" ] && [ -f "$LEAN_RPC_FALLBACK_FILE" ] && FB="${FB:+$FB,}$(head -1 "$LEAN_RPC_FALLBACK_FILE" | tr -d ' \r\n')"
export LEAN_RPC_FALLBACKS="${FB:-off}"
# mainnet-beta: the same https rule for every fallback (LEAN_RPC_FALLBACKS and the first line of LEAN_RPC_FALLBACK_FILE)
if [ "$CLUSTER" = mainnet-beta ] && [ "$LEAN_RPC_FALLBACKS" != off ]; then
  IFS=',' read -r -a FBS <<< "$LEAN_RPC_FALLBACKS"
  for u in "${FBS[@]}"; do u=$(echo "$u" | tr -d ' '); [ -z "$u" ] || [ "$u" = off ] || rpc_ok "$u" || { echo "lean-service: every mainnet-beta RPC fallback url must be https"; exit 2; }; done
fi
# the shared fail-safe dry-run switch (src/dry-run-switch.ts): DRY_RUN / KEEPER_DRY_RUN unset, empty, off, 0, false or no = off; ANYTHING ELSE = dry. A dry service starts its keepers
# with --dry-run and never --live (a standby service must not sign or race the primary); the keeper entry point applies the same rule itself, this keeps the intent visible in the process list.
# MODE_ARG is what the keepers get: the cluster's LIVE_ARG (devnet --live; mainnet-beta only with LEAN_SERVICE_LIVE=1), replaced by --dry-run when the switch is on.
MODE_ARG=$LIVE_ARG; DRY_SWITCH=0
for v in "${DRY_RUN:-}" "${KEEPER_DRY_RUN:-}"; do
  v=$(printf %s "$v" | tr -d ' \t\r\n' | tr '[:upper:]' '[:lower:]')
  case "$v" in ""|off|0|false|no) ;; *) MODE_ARG=--dry-run; DRY_SWITCH=1; unset LEAN_LIVE ;; esac
done
# the effective mode: what the keeper will really do (--live on its command line; on mainnet LEAN_LIVE is unset above and the keeper ignores it anyway; the dry-run switch wins over everything)
EFFECTIVE=dry; { [ "$DRY_SWITCH" = 0 ] && { [ -n "$LIVE_ARG" ] || { [ "$CLUSTER" != mainnet-beta ] && [ "${LEAN_LIVE:-0}" = 1 ]; }; }; } && EFFECTIVE=live
if [ "${LEAN_SERVICE_CHECK_ONLY:-0}" = 1 ]; then echo "lean-service: cluster=$CLUSTER mode=$EFFECTIVE price=pyth fallbacks=$(echo "$LEAN_RPC_FALLBACKS" | tr ',' '\n' | grep -vc '^off$')"; exit 0; fi
DISCOVER_SECS=${DISCOVER_SECS:-180}
mkdir -p "$SVC_DIR/run" "$SVC_DIR/logs"; R="$SVC_DIR/run"
TSX="$HERE/node_modules/.bin/tsx"
# single instance per SVC_DIR (two services would crank the same markets twice)
if ! mkdir "$R/lock" 2>/dev/null; then
  op=$(cat "$R/lock/pid" 2>/dev/null)
  # a lock with no pid yet is a starter that is still writing it: leave it alone unless it is older than a minute
  if [ -z "$op" ] && [ -n "$(find "$R/lock" -maxdepth 0 -mmin -1 2>/dev/null)" ]; then echo "lean-service: a starter holds a fresh lock"; exit 1; fi
  # alive AND really a lean-service (a reused pid after a reboot must not lock the service out for ever)
  if [ -n "$op" ] && kill -0 "$op" 2>/dev/null && ps -p "$op" -o command= 2>/dev/null | grep -q "lean-service.sh"; then echo "lean-service already running (pid $op)"; exit 1; fi
  # take over the stale lock: only the starter whose rename succeeds goes on, and only if the lock it moved is the stale one it judged (not a fresh lock another starter just made)
  mv "$R/lock" "$R/lock.stale.$$" 2>/dev/null || { echo "lean-service: another starter is taking the lock"; exit 1; }
  if [ "$(cat "$R/lock.stale.$$/pid" 2>/dev/null)" != "$op" ]; then mv "$R/lock.stale.$$" "$R/lock" 2>/dev/null; echo "lean-service: the lock changed hands"; exit 1; fi
  rm -rf "$R/lock.stale.$$"
  mkdir "$R/lock" 2>/dev/null || { echo "lean-service: another instance took the lock"; exit 1; }
fi
echo $$ > "$R/lock/pid"
ts() { date -u +%FT%TZ; }
rotate() { [ -f "$1" ] && [ "$(wc -c < "$1")" -gt 20000000 ] && mv -f "$1" "$1.1"; return 0; }
say() { echo "$(ts) svc: $*"; }
[ "$MODE_ARG" = --dry-run ] && say "DRY-RUN (DRY_RUN / KEEPER_DRY_RUN is set): the keepers run without --live; nothing is signed or sent"
PIDS=(); PID_RELAY=""; PID_RC=""; PID_FAST=""
# LEAN_FASTPATH=0 (also off / false / no, any case) turns the new-market fast path off
fast_off() { case "$(printf %s "${LEAN_FASTPATH:-1}" | tr A-Z a-z)" in 0|off|false|no) return 0;; esac; return 1; }
# keepers re-read relay.json / rc.json every LEAN_RELOAD_MS: 2 s with the new-market fast path (a fast admission is served within seconds), the old 5 s without it (LEAN_FASTPATH=0 = the old behaviour)
RELOAD_DEFAULT=2000
if fast_off; then
  RELOAD_DEFAULT=5000
  # no leftovers of an earlier run with the fast path: lean-health.sh would report a stale fast path, and a stale fast.json would still be merged by the discover pass
  rm -f "$R/fastpath-health.json" "$R/fast.json" "$R/fast-user.json" "$R/fast-state.json"
fi
stop_all() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; for i in $(seq 1 25); do alive=0; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -0 "$p" 2>/dev/null && alive=1; done; [ $alive = 0 ] && break; sleep 1; done; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -9 "$p" 2>/dev/null; done; PIDS=(); PID_RELAY=""; PID_RC=""; }
trap 'say "signal: stopping keepers"; stop_all; [ -n "$PID_FAST" ] && kill "$PID_FAST" 2>/dev/null; [ "$(cat "$R/lock/pid" 2>/dev/null)" = "$$" ] && rm -rf "$R/lock"; exit 0' INT TERM
start_keeper() { # role; `relay` = the keeper that cranks and liquidates this instance's set (LEAN_ROLE=user in a user instance)
  local role=$1 extra=()
  if [ "$role" = relay ] && [ "$MAIN" = user ]; then role=user; extra=(LEAN_ADAPTER_FILE="$R/adapter.json" LEAN_ADAPTER_POLL_MS=${LEAN_ADAPTER_POLL_MS:-6000} LEAN_RPC_SHARE=${LEAN_USER_RPC_SHARE:-0.25})
  elif [ "$role" = relay ]; then extra=(LEAN_RELAY_FILE="$R/relay.json" LEAN_RELAY_POLL_MS=${LEAN_RELAY_POLL_MS:-6000} LEAN_RELAY_FUND_MS=${LEAN_RELAY_FUND_MS:-60000} LEAN_RPC_SHARE=${LEAN_RELAY_RPC_SHARE:-0.35}); else extra=(LEAN_RC_FILE="$R/rc.json" LEAN_RC_POLL_MS=${LEAN_RC_POLL_MS:-10000} LEAN_RC_CRANK_MS=${LEAN_RC_CRANK_MS:-60000} LEAN_RC_SYNC_MS=${LEAN_RC_SYNC_MS:-300000} LEAN_RPC_SHARE=${LEAN_RC_RPC_SHARE:-0.2}); fi
  # LIQ_PORTFOLIO_FILE: one takeover portfolio address per line (8 leg slots each; the first line is also LIQ_PORTFOLIO for older keepers)
  if [ -n "${LIQ_PORTFOLIO_FILE:-}" ] && [ -f "$LIQ_PORTFOLIO_FILE" ]; then
    local liqs; liqs=$(sed 's/#.*//' "$LIQ_PORTFOLIO_FILE" | tr -d '\r' | awk '{gsub(/[[:space:]]/,""); if ($0!="") print}')
    [ -n "$liqs" ] && extra+=(LIQ_PORTFOLIO="$(printf '%s\n' "$liqs" | head -1)" LIQ_PORTFOLIOS="$(printf '%s\n' "$liqs" | paste -sd, -)")
  fi
  rotate "$SVC_DIR/logs/keeper-$role.log"
  # exec: the background pid IS the node process running the keeper (a tsx wrapper pid would leave the real keeper behind on a kill)
  ( exec env LEAN_MANIFEST="$R/manifest.json" LEAN_ROLE=$role LEAN_HEALTH_FILE="$R/health-$role.json" LEAN_HEALTH_MS=5000 LEAN_STATS_MS=60000 LEAN_RELOAD_MS=${LEAN_RELOAD_MS:-$RELOAD_DEFAULT} LEAN_KEEPER_NAME="lean-keeper-$role" "${extra[@]}" \
    node --import tsx/esm src/lean-keeper.ts $MODE_ARG >> "$SVC_DIR/logs/keeper-$role.log" 2>&1 ) &
  PIDS+=($!); [ "$role" = rc ] && PID_RC=$! || PID_RELAY=$!; say "started $role keeper pid $!"
}
# restart a keeper that died, on the files already written: independent of discovery (a failing RPC must not leave the keepers dead)
ensure_children() {
  local p
  if [ -n "$PID_RELAY" ] && ! kill -0 "$PID_RELAY" 2>/dev/null && grep -q '"cfg"' "$R/$SET_FILE" 2>/dev/null; then say "$MAIN keeper died: restarting on the current files"; start_keeper relay; fi
  if [ -n "$PID_RC" ] && ! kill -0 "$PID_RC" 2>/dev/null && grep -q '"cfg"' "$R/rc.json" 2>/dev/null; then say "rc keeper died: restarting on the current files"; start_keeper rc; fi
  PIDS=(); [ -n "$PID_RELAY" ] && PIDS+=("$PID_RELAY"); [ -n "$PID_RC" ] && PIDS+=("$PID_RC"); ensure_fast; return 0
}
# the new-market fast path (scripts/lean-fastpath.ts, docs/lean-keeper.md): polls the Launcher cfg's marketCount every LEAN_FASTPATH_MS (2 s) and appends a newly launched + activated market to
# relay.json within seconds, instead of waiting for the next full discover pass (3-4.5 min on devnet; a market goes stale after maxStaleness slots). Read-only on chain; the full pass below stays the
# safety net and merges its output. LEAN_FASTPATH=0 turns it off (the pre-fast-path behaviour). It is independent of the keepers: a keeper restart does not touch it.
# the signature of the programs (and of the Core's liquidation rules) the keepers run with: a change needs a restart (same text the pass below compares)
prog_sig() { { grep -h '"program"\|"pushfeed"\|"set"' "$R/$SET_FILE" "$R/rc.json"; grep -h '"percolator"\|"dex"\|"coreRules"' "$R/manifest.json"; } 2>/dev/null | tr -d ' \n'; }
# the fast path appended a market to an EMPTY relay.json (the first market of a stack, or after every market was wound down): no keeper is running yet (the pass below starts them only after IT
# found something), so start them on the current files now instead of waiting for the next pass. Checked every 5 s in the sleep loop; a no-op while a keeper runs or LEAN_FASTPATH=0.
ensure_relay_keeper() {
  fast_off && return 0
  [ -n "${OKONCE:-}" ] || return 0   # only after a pass succeeded in THIS run: a failing first pass must not start keepers on files left by an earlier run
  [ -z "$PID_RELAY" ] || return 0
  grep -q '"cfg"' "$R/$SET_FILE" 2>/dev/null || return 0
  [ -f "$R/manifest.json" ] || return 0
  say "$SET_FILE has markets but no $MAIN keeper is running (fast-path admission into an empty set): starting the keepers on the current files"
  start_keeper relay; grep -q '"cfg"' "$R/rc.json" 2>/dev/null && start_keeper rc
  LAST=$(cat "$R/$SET_FILE" "$R/rc.json" 2>/dev/null | shasum | cut -c1-16); LASTPROG=$(prog_sig)
}
start_fast() {
  fast_off && return 0
  rotate "$SVC_DIR/logs/fastpath.log"
  ( exec node --import tsx/esm scripts/lean-fastpath.ts --stack "$LEAN_STACK_MANIFEST" --out "$R" >> "$SVC_DIR/logs/fastpath.log" 2>&1 ) &
  PID_FAST=$!; say "started fast path pid $PID_FAST"
}
ensure_fast() {
  fast_off && return 0
  if [ -z "$PID_FAST" ] || ! kill -0 "$PID_FAST" 2>/dev/null; then [ -n "$PID_FAST" ] && say "fast path died: restarting"; start_fast; fi
}
LAST=""; LASTPROG=""; PROG=""
# Restart on the files of the last full discovery: the relay markets are cranked within seconds, not after the 3-10 min discovery pass (soak 22 Dec: markets were
# 1,400 slots old, past maxStaleness, after a keeper restart). The first discovery then reloads in place or restarts only if the programs changed.
# OPT-IN (LEAN_START_FROM_FILES=1): by default the service waits for one successful discovery before it starts keepers, because files an earlier run left behind
# can be for another stack (test "a FAILING first discovery does not start keepers on files an earlier run left behind"). Devnet soak sets it in keeper-run.sh.
if [ "${LEAN_START_FROM_FILES:-0}" = 1 ] && [ -s "$R/manifest.json" ] && grep -q '"cfg"' "$R/$SET_FILE" 2>/dev/null; then
  LAST=$(cat "$R/$SET_FILE" "$R/rc.json" 2>/dev/null | shasum | cut -c1-16); LASTPROG=$(prog_sig)
  say "starting keepers from the files of the last discovery (set $LAST) before the first discovery pass"
  start_keeper relay; grep -q '"cfg"' "$R/rc.json" 2>/dev/null && start_keeper rc
fi
while true; do
  ensure_fast   # the fast path runs beside the discover loop (started before the first, slow, pass)
  rotate "$SVC_DIR/logs/discover.log"
  if "$TSX" scripts/lean-discover.ts --stack "$LEAN_STACK_MANIFEST" --out "$R" >> "$SVC_DIR/logs/discover.log" 2>&1; then rc=0; else rc=$?; fi
  tail -1 "$SVC_DIR/logs/discover.log" > "$R/last-discover.txt"; date +%s > "$R/last-discover-ts"
  [ $rc = 0 ] && { date +%s > "$R/last-discover-ok-ts"; OKONCE=1; }   # health reads THIS one: a failing discovery must not look healthy
  if [ $rc = 0 ]; then
    SIG=$(cat "$R/$SET_FILE" "$R/rc.json" 2>/dev/null | shasum | cut -c1-16); PROG=$(prog_sig); N=$(grep -c '"cfg"' "$R/$SET_FILE" 2>/dev/null || true); N=${N:-0}
    dead=0; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && ! kill -0 "$p" 2>/dev/null && dead=1; done
    if [ "$N" -eq 0 ]; then
      if [ ${#PIDS[@]} -gt 0 ]; then say "nothing to serve: stopping keepers"; stop_all; fi; LAST=""
    elif [ $dead = 1 ] || [ ${#PIDS[@]} = 0 ] || [ "$PROG" != "$LASTPROG" ]; then
      say "serving $N $MAIN market(s) (set $SIG, was ${LAST:-none}, dead child $dead, programs changed $([ "$PROG" != "$LASTPROG" ] && echo yes || echo no)): (re)starting keepers"
      stop_all; start_keeper relay; grep -q '"cfg"' "$R/rc.json" && start_keeper rc; LAST=$SIG; LASTPROG=$PROG
    elif [ "$SIG" != "$LAST" ]; then
      # same programs, other markets: the running keepers re-read relay.json / rc.json themselves (LEAN_RELOAD_MS, default 2 s, or 5 s with LEAN_FASTPATH=0) - no restart, no lost cranks
      say "serving $N $MAIN market(s) (set $SIG, was $LAST): the keepers reload in place"
      if [ -z "$PID_RC" ] || ! kill -0 "$PID_RC" 2>/dev/null; then grep -q '"cfg"' "$R/rc.json" 2>/dev/null && start_keeper rc; fi
      # no RC markets left: the rc keeper (which would keep serving its old set: an empty list is refused as a reload) is stopped
      if ! grep -q '"cfg"' "$R/rc.json" 2>/dev/null && [ -n "$PID_RC" ] && kill -0 "$PID_RC" 2>/dev/null; then say "no rc markets: stopping the rc keeper"; kill "$PID_RC" 2>/dev/null; PID_RC=""; PIDS=(); [ -n "$PID_RELAY" ] && PIDS+=("$PID_RELAY"); fi
      LAST=$SIG
    fi
  else say "discover rc=$rc (keeping the running keepers)"; fi
  # sleep in 5 s steps: a signal is handled quickly; every 30 s a crashed keeper is restarted (no discovery needed)
  waited=0; while [ $waited -lt "$DISCOVER_SECS" ]; do
    sleep 5; waited=$((waited + 5))
    ensure_relay_keeper
    [ $((waited % 30)) -eq 0 ] && ensure_children
  done
done
