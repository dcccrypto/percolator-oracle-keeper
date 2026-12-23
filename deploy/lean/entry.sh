#!/bin/bash
# entry.sh ROLE   (ROLE = keeper | pusher | obs-selftest; or env ROLE)
# Starts the role and the HTTP health server (health-http.mjs); if either dies the container exits non-zero so the restart policy restarts it.
# Secrets are FILES (default dir /run/secrets): never env values, never printed. This script must not run with `set -x`.
#   keeper-keypair.json / pusher-keypair.json  LEAN_KEYPAIR (default by role)
#   LEAN_RPC_URL_FILE   first line = keyed RPC url -> LEAN_RPC_URL (public endpoints stay as LEAN_RPC_FALLBACKS)
#   HERMES_KEY_FILE     Hermes API key file (pusher, and the keeper on mainnet); defaults to /run/secrets/hermes-key when that file exists
#   SENTRY_DSN_FILE     Sentry DSN file (first line); defaults to /run/secrets/sentry-dsn when that file exists. Error reporting is on only then. The DSN stays in the
#                       file: deploy/lean/obs/obs.mjs reads it inside the service process, it is never put in the environment (see that file).
# obs-selftest: sends one test event to Sentry with the same wiring and exits 0 (rc 3 when there is no DSN file). Use it to check a DSN from inside a task.
# Runs with a read-only root filesystem: it writes only under SVC_DIR (/data) and /tmp (mount both as volumes).
# Other env: SVC_DIR (/data), LEAN_STACK_MANIFEST (/config/stack-manifest.public.json, public), HEALTH_PORT (8080), LEAN_CLUSTER and the lean-service.sh settings.
set -u
set +x
ROLE=${1:-${ROLE:-}}
SECRETS_DIR=${SECRETS_DIR:-/run/secrets}
export SVC_DIR=${SVC_DIR:-/data}
die() { echo "entry: $*" >&2; exit 2; }
case "$ROLE" in keeper|pusher|obs-selftest) ;; *) die "ROLE must be keeper, pusher or obs-selftest (got '${ROLE}')" ;; esac

# Sentry: the DSN is a file (default /run/secrets/sentry-dsn). Only the file's PATH is exported; obs.mjs reads it in-process. A DSN given as an env value is dropped.
unset SENTRY_DSN SENTRY_AUTH_TOKEN
if [ -z "${SENTRY_DSN_FILE:-}" ] && [ -r "$SECRETS_DIR/sentry-dsn" ]; then export SENTRY_DSN_FILE="$SECRETS_DIR/sentry-dsn"; fi
if [ -n "${SENTRY_DSN_FILE:-}" ]; then
  [ -r "$SENTRY_DSN_FILE" ] || die "SENTRY_DSN_FILE $SENTRY_DSN_FILE is not readable"
  export OBS_COMPONENT=${OBS_COMPONENT:-$ROLE} OBS_ENV=${OBS_ENV:-$([ "${LEAN_CLUSTER:-devnet}" = devnet ] && echo devnet || echo mainnet)}
  # only the service process reports (not tsx wrappers, discovery scripts, the health server)
  case "$ROLE" in keeper) export OBS_ENTRY_MATCH=${OBS_ENTRY_MATCH:-'lean-keeper\.ts$'} ;; pusher) export OBS_ENTRY_MATCH=${OBS_ENTRY_MATCH:-'lean-pyth-pusher\.ts$'} ;; esac
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--import file:///app/deploy/lean/obs/obs.mjs"
fi
if [ "$ROLE" = obs-selftest ]; then
  [ -n "${SENTRY_DSN_FILE:-}" ] || { echo "entry: obs-selftest: no SENTRY_DSN_FILE and no $SECRETS_DIR/sentry-dsn" >&2; exit 3; }
  cd /app || die "no /app"
  exec node -e "console.error('obs-selftest: test event from ' + (process.env.OBS_COMPONENT||'?') + ' at ' + new Date().toISOString())"
fi

[ -d "$SVC_DIR" ] && [ -w "$SVC_DIR" ] || die "SVC_DIR $SVC_DIR is not a writable directory"
mkdir -p "$SVC_DIR/run" "$SVC_DIR/logs" || die "cannot create $SVC_DIR/run, $SVC_DIR/logs"

# keypair: a file, by role unless LEAN_KEYPAIR is already set
export LEAN_KEYPAIR=${LEAN_KEYPAIR:-$SECRETS_DIR/$ROLE-keypair.json}
[ -r "$LEAN_KEYPAIR" ] || die "keypair file $LEAN_KEYPAIR is not readable"
[ -r "${LEAN_STACK_MANIFEST:?}" ] || die "stack manifest $LEAN_STACK_MANIFEST is not readable"

# keyed RPC: first line of LEAN_RPC_URL_FILE is the primary; the public endpoints are the fallbacks (same as the Mac launchers keeper-run.sh / pusher-run.sh)
if [ -n "${LEAN_RPC_URL_FILE:-}" ]; then
  [ -r "$LEAN_RPC_URL_FILE" ] || die "LEAN_RPC_URL_FILE $LEAN_RPC_URL_FILE is not readable"
  K=$(head -1 "$LEAN_RPC_URL_FILE" | tr -d ' \r\n')
  [ -n "$K" ] || die "LEAN_RPC_URL_FILE is empty"
  export LEAN_RPC_URL="$K"
  # public DEVNET fallbacks only on devnet; any other cluster names its own (off = primary only)
  case "${LEAN_CLUSTER:-devnet}" in
    devnet) export LEAN_RPC_FALLBACKS=${LEAN_RPC_FALLBACKS:-https://api.devnet.solana.com,https://devnet.rpcpool.com} ;;
    *) export LEAN_RPC_FALLBACKS=${LEAN_RPC_FALLBACKS:-off} ;;
  esac
  unset K
fi

# Hermes key: a file only. The macOS keychain path is never used here (no `security` binary on Linux).
unset HERMES_KEYCHAIN_SERVICE HERMES_KEYCHAIN_ACCOUNT HERMES_API_KEY
if [ -z "${HERMES_KEY_FILE:-}" ] && [ -r "$SECRETS_DIR/hermes-key" ]; then export HERMES_KEY_FILE="$SECRETS_DIR/hermes-key"; fi
if [ -n "${HERMES_KEY_FILE:-}" ]; then [ -r "$HERMES_KEY_FILE" ] || die "HERMES_KEY_FILE $HERMES_KEY_FILE is not readable"; fi
[ "$ROLE" = pusher ] && [ -z "${HERMES_KEY_FILE:-}" ] && echo "entry: warning: no HERMES_KEY_FILE; public Hermes answers 401 without a key" >&2

[ "$ROLE" = pusher ] && export LEAN_RPC_URL=${LEAN_RPC_URL:-https://api.devnet.solana.com}  # the pusher is devnet only and needs an url
cd /app || die "no /app"
export PUSH_HEALTH_FILE=${PUSH_HEALTH_FILE:-$SVC_DIR/run/pusher-health.json}
export HEALTH_ROLE=$ROLE HEALTH_PORT=${HEALTH_PORT:-8080}

PIDS=()
STOPPING=0
stop_all() {
  STOPPING=1
  for p in "${PIDS[@]}"; do kill -TERM "$p" 2>/dev/null; done
  # lean-service.sh needs up to ~25 s to stop its keepers
  for _ in $(seq 1 40); do
    alive=0; for p in "${PIDS[@]}"; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ $alive = 0 ] && break; sleep 1
  done
  for p in "${PIDS[@]}"; do kill -KILL "$p" 2>/dev/null; done
}
trap 'echo "entry: signal received, stopping"; stop_all; exit 0' TERM INT

node deploy/lean/health-http.mjs & HEALTH_PID=$!; PIDS+=("$HEALTH_PID")
if [ "$ROLE" = keeper ]; then
  # the keeper service logs to files; mirror them to stdout (docker logs)
  for f in discover keeper-relay keeper-rc; do touch "$SVC_DIR/logs/$f.log"; done
  # a lock left by a previous container on this volume (its pid means nothing in a new pid namespace) is stale: one container per volume
  rm -rf "$SVC_DIR/run/lock"
  /bin/bash scripts/lean-service.sh & ROLE_PID=$!; PIDS+=("$ROLE_PID")
  tail -n 0 -F "$SVC_DIR/logs/discover.log" "$SVC_DIR/logs/keeper-relay.log" "$SVC_DIR/logs/keeper-rc.log" 2>/dev/null & PIDS+=("$!")
else
  ./node_modules/.bin/tsx src/lean-pyth-pusher.ts --live & ROLE_PID=$!; PIDS+=("$ROLE_PID")
fi
echo "entry: role=$ROLE started (health on :$HEALTH_PORT)"

# first of role / health server to exit ends the container
while :; do
  wait -n "$HEALTH_PID" "$ROLE_PID" 2>/dev/null; rc=$?
  [ $STOPPING = 1 ] && exit 0
  kill -0 "$HEALTH_PID" 2>/dev/null && kill -0 "$ROLE_PID" 2>/dev/null && continue
  break
done
which=role; kill -0 "$ROLE_PID" 2>/dev/null && which=health
echo "entry: $which process exited (rc $rc): stopping the container"
stop_all
[ "$rc" = 0 ] && rc=1
exit "$rc"
