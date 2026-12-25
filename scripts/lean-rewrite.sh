#!/bin/bash
# lean-rewrite.sh — the keeper of the rewritten Core as a service (run by launchd; docs/lean-keeper-rewrite.md). ONE process: it finds launched markets on chain, so there is no discovery pass and no market file.
#   needs   SVC_DIR (state, logs)   LEAN_STACK_MANIFEST (public manifest with coreRules "rewrite-v1")   LEAN_KEYPAIR (key file)   LEAN_RPC_URL
#   may     LIQ_PORTFOLIO_FILE (takeover portfolios, one per line: "<address>" serves the markets of the manifest, "<address> user" the markets that users launched, never both; # = comment)
#           LEAN_RPC_FALLBACKS (default off)   DRY_RUN=1 (signs nothing)   the settings in src/lean/rewrite/config.ts
#           LEAN_SERVICE_CHECK_ONLY=1 prints the settings (no url, no key) and exits
# It restarts the keeper when it ended or wrote no health file for 3 minutes. One instance for each SVC_DIR. Not for mainnet.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd); cd "$HERE" || exit 2
: "${SVC_DIR:?}" "${LEAN_STACK_MANIFEST:?}" "${LEAN_KEYPAIR:?}" "${LEAN_RPC_URL:?}"
case "${LEAN_CLUSTER:-devnet}" in devnet|local) export LEAN_CLUSTER=${LEAN_CLUSTER:-devnet} ;; *) echo "lean-rewrite: LEAN_CLUSTER must be devnet or local"; exit 2 ;; esac
grep -q '"coreRules": *"rewrite-v1"' "$LEAN_STACK_MANIFEST" || { echo "lean-rewrite: $LEAN_STACK_MANIFEST has no coreRules \"rewrite-v1\""; exit 2; }
R=$SVC_DIR/run; L=$SVC_DIR/logs; LOG=$L/keeper.log; HEALTH=$R/health-keeper.json; mkdir -p "$R" "$L"
export LEAN_RPC_FALLBACKS=${LEAN_RPC_FALLBACKS:-off} LEAN_HEALTH_FILE=$HEALTH LEAN_KEEPER_NAME=lean-keeper-rewrite
if [ -n "${LIQ_PORTFOLIO_FILE:-}" ]; then
  [ -f "$LIQ_PORTFOLIO_FILE" ] || { echo "lean-rewrite: no file $LIQ_PORTFOLIO_FILE"; exit 2; }
  class() { sed 's/#.*//' "$LIQ_PORTFOLIO_FILE" | tr -d '\r' | awk -v want="$1" 'NF == 0 { next } { c = NF == 1 ? "official" : $2 } NF > 2 || (c != "official" && c != "user") { print "line " NR ": want \"<address>\" or \"<address> user\"" > "/dev/stderr"; bad = 1; exit }
    ($1 in had) && had[$1] != c { print "line " NR ": " $1 " cannot serve both classes" > "/dev/stderr"; bad = 1; exit } { had[$1] = c } c == want { out = out (out == "" ? "" : ",") $1 } END { if (bad) exit 2; print out }'; }
  if ! LIQ_PORTFOLIOS=$(class official) || ! LIQ_USER_PORTFOLIOS=$(class user); then echo "lean-rewrite: $LIQ_PORTFOLIO_FILE is not a list of takeover portfolios"; exit 2; fi; export LIQ_PORTFOLIOS LIQ_USER_PORTFOLIOS
fi
# DRY_RUN / KEEPER_DRY_RUN: unset, empty, off, 0, false or no = off, anything else = dry (the keeper applies the same rule itself)
MODE=--live; for v in "${DRY_RUN:-}" "${KEEPER_DRY_RUN:-}"; do case "$(printf %s "$v" | tr -d ' \t\r\n' | tr A-Z a-z)" in ""|off|0|false|no) ;; *) MODE=--dry-run ;; esac; done
say() { echo "$(date -u +%FT%TZ) svc: $*"; }
count() { printf %s "$1" | tr ',' '\n' | grep -c .; }
if [ "${LEAN_SERVICE_CHECK_ONLY:-0}" = 1 ]; then echo "lean-rewrite: cluster=$LEAN_CLUSTER mode=$MODE takeover portfolios=$(count "${LIQ_PORTFOLIOS:-}") for users' markets=$(count "${LIQ_USER_PORTFOLIOS:-}")"; exit 0; fi
# one instance: a lock whose owner is alive and is this script wins
if ! mkdir "$R/lock" 2>/dev/null; then
  op=$(cat "$R/lock/pid" 2>/dev/null)
  [ -z "$op" ] && [ -n "$(find "$R/lock" -maxdepth 0 -mmin -1 2>/dev/null)" ] && { echo "lean-rewrite: a starter holds a fresh lock"; exit 1; }
  [ -n "$op" ] && kill -0 "$op" 2>/dev/null && ps -p "$op" -o command= 2>/dev/null | grep -q "lean-rewrite.sh" && { echo "lean-rewrite: already running (pid $op)"; exit 1; }
  mv "$R/lock" "$R/lock.stale.$$" 2>/dev/null || { echo "lean-rewrite: another starter takes the lock"; exit 1; }; rm -rf "$R/lock.stale.$$"
  mkdir "$R/lock" 2>/dev/null || { echo "lean-rewrite: another instance took the lock"; exit 1; }
fi
echo $$ > "$R/lock/pid"
CHILD=""; STARTED=0
# the running keeper appends, so the file is copied and cut (its takeovers and warnings are what one looks for: keep two old files)
rotate() { [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 20000000 ] || return 0; [ -f "$LOG.1" ] && mv -f "$LOG.1" "$LOG.2"; cp "$LOG" "$LOG.1" && : > "$LOG"; }
start() { rotate; STARTED=$(date +%s); node --import tsx/esm src/lean-keeper.ts $MODE >> "$LOG" 2>&1 & CHILD=$!; say "keeper started, pid $CHILD ($MODE)"; }
alive() { [ -n "$CHILD" ] && kill -0 "$CHILD" 2>/dev/null; }
# SIGTERM lets the round end (what was signed needs no record: the program refuses what is not needed any more); after 25 s it is killed
stop() { alive || return 0; kill "$CHILD" 2>/dev/null; for _ in $(seq 1 25); do alive || return 0; sleep 1; done; kill -9 "$CHILD" 2>/dev/null; }
trap 'say "signal: stopping"; stop; [ "$(cat "$R/lock/pid" 2>/dev/null)" = "$$" ] && rm -rf "$R/lock"; exit 0' INT TERM
start
while true; do
  sleep 5 & wait $!   # a signal ends the wait at once
  now=$(date +%s)
  if ! alive; then wait "$CHILD" 2>/dev/null; say "keeper ended with code $?: starting it again"; [ $((now - STARTED)) -lt 30 ] && { sleep 10 & wait $!; }; start; continue; fi
  seen=$(stat -f %m "$HEALTH" 2>/dev/null || stat -c %Y "$HEALTH" 2>/dev/null || echo 0); [ "$seen" -lt "$STARTED" ] && seen=$STARTED
  if [ $((now - seen)) -gt 180 ]; then say "no health file for $((now - seen)) s: restarting the keeper"; stop; start; fi
  rotate
done
