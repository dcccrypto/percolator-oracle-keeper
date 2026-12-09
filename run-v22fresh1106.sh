#!/bin/bash
# run-v22fresh1106.sh — launcher for the NEW v2.2 keeper on the fresh-address set (wrapper 5NGgnU2j), 2026-11-06. Copy of run-v22fresh.sh with new ids/port/registry.
#
#   ./run-v22fresh1106.sh --dry-run   boots the real entrypoint with DRY_RUN=true (connections refuse sends), on port 18798
#   ./run-v22fresh1106.sh             LIVE (what launchd runs): requires a non-empty registry whose slabs are all owned by the fresh wrapper
#
# No secret lives in this file or in the plist: the Helius keeper key is read from deploy-tokens.env at runtime.
# Overridable: REGISTRY_PATH, CC_HEALTH_PORT, CC_INTERVAL_MS, CC_MARK_WINDOW_MS, CRANK_INTERVAL_MS, KEEPER_V22_* flags.
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

MODE=live
[[ "${1:-}" == "--dry-run" ]] && MODE=dry

# --- code identity + tsx cache isolation (stale-transpile hazard) ---
BUILDTAG="v22fresh1106-$(git rev-parse --short HEAD)$([[ -n "$(git status --porcelain -- src package.json)" ]] && echo -dirty || true)"
export BUILDTAG
export TSX_DISABLE_CACHE=1
export TMPDIR="$HOME/wt-fresh-1105/tmp-keeper-fresh1106"
mkdir -p "$TMPDIR" "$HOME/wt-fresh-1105/logs"
rm -rf "$TMPDIR"/tsx-* 2>/dev/null || true

# --- scrub anything inherited that could point this keeper at other markets / the live DB / alerts ---
unset SUPABASE_URL SUPABASE_ANON_KEY SUPABASE_SERVICE_KEY REGISTER_SOURCE_URL TICK_INGEST_URL TICK_INGEST_KEY \
      KEEPER_KEYPAIR PROGRAM_ID KEEPER_DEVNET_V21 KEEPER_ALERT_WEBHOOK_URL KEEPER_ALERT_TELEGRAM_BOT_TOKEN \
      KEEPER_ALERT_TELEGRAM_CHAT_ID DEVNET_RPC_ORIGIN HELIUS_MAINNET_RPC_URL DRY_RUN KEEPER_DRY_RUN

# --- optional: chart ticks to the LOCAL v2.2 price-ws only (v22price 2026-10-22). KEEPER_V22_TICK_INGEST=local posts every
#     landed push to http://127.0.0.1:${PRICE_WS_PORT:-8797}/ingest/ticks with the local key file; nothing else is ever
#     accepted here (the scrub above stays: no live ingest URL can be inherited). Default off.
if [[ "${KEEPER_V22_TICK_INGEST:-off}" == "local" && -s "$HOME/v22-price-ws/tick-ingest.key" ]]; then
  export TICK_INGEST_URL="http://127.0.0.1:${PRICE_WS_PORT:-8797}/ingest/ticks"
  TICK_INGEST_KEY="$(cat "$HOME/v22-price-ws/tick-ingest.key")"
  export TICK_INGEST_KEY
fi

# --- RPC key (runtime only; never echoed) ---
TOK="$HOME/.openclaw/credentials/deploy-tokens.env"
KEY="$(grep -E '^(export )?HELIUS_KEEPER_API_KEY=' "$TOK" | head -1 | sed -E 's/^(export )?HELIUS_KEEPER_API_KEY=//; s/^["'"'"']//; s/["'"'"']$//')"
[[ -n "$KEY" ]] || { echo "[fatal] HELIUS_KEEPER_API_KEY missing from $TOK" >&2; exit 1; }
export DEVNET_RPC_URL="https://devnet.helius-rpc.com/?api-key=${KEY}"
export MAINNET_RPC_URL="https://mainnet.helius-rpc.com/?api-key=${KEY}"
unset KEY

# --- STAGED 2026-12-08 (Q7): mainnet price-read fallback to the public mainnet RPC (no key). APPLIED 2026-12-08 04:01. ---
# Helius keys we have are all over quota (429 "max usage reached") or revoked (401). rpc-failover.ts moves mainnet
# reads to this endpoint while the Helius primary is down and switches back when the primary passes its probe.
export MAINNET_RPC_FALLBACK_URLS="${MAINNET_RPC_FALLBACK_URLS:-https://api.mainnet-beta.solana.com}"
# --- 2026-12-08 04:20 (Khubair approved 04:08): devnet primary = free Helius key on dark@ (…0964); public devnet stays as fallback ---
_DEVF="$HOME/.openclaw/credentials/helius-devnet-dark-0964.url"
if [ -s "$_DEVF" ]; then export DEVNET_RPC_URL="$(head -1 "$_DEVF")"; fi

# --- 2026-12-08 04:30: devnet fallbacks = public devnet, then keyless OnFinality (the code default is public devnet only, so repeat it). ---
# Also cut devnet call volume (new free Helius key = 1M credits): push cycle 3000->5000 ms (5000/17000 still passes markCadenceCheck), crank + v22 tick 20000->30000 ms.
export DEVNET_RPC_FALLBACK_URLS="${DEVNET_RPC_FALLBACK_URLS:-https://api.devnet.solana.com,https://solana-devnet.api.onfinality.io/public}"

# --- fresh v2.2 programs, explicit (not in the SDK/keeper tables yet, hence the override flag) ---
export WRAPPER_PROGRAM_ID="5NGgnU2j315Ci2tso8VJDEthaVExuiKG3tn4xnur28xe"
export STAKE_PROGRAM_ID="A6DVNubvzMMETQinK6bipekkaTTrkUu2RMw2kBoJrdkE"
export KEEPER_NFT_PROGRAM_ID="DWUNq2iYh6Sdgdv3qv7aWJNJGhoK25FqyQrqDUrDD9zs"
export MATCHER_PROGRAM_ID="DfTxJUT5BbERs1tR33dP82kaUJ1NLymRxXErXAYXcDam"
export KEEPER_ALLOW_PROGRAM_ID_OVERRIDE=1
# the keeper's id table names 5NGgnU2j "v2.1" (those ids were reserved for v2.1 and never deployed until 2026-11-06); the switch only
# selects that id set + a registry tagged "v21". The v2.2 behaviour is the KEEPER_V22_* flags below.
export KEEPER_DEVNET_V21=1
# GH#163: the SOL/USD reference is judged on symbol "SOL/USDC" only; WSOL-quoted pools need it. Pin it explicitly too (SOL/USDC DLMM).
export SOL_USD_REFERENCE_POOL="${SOL_USD_REFERENCE_POOL:-5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6}"
export PERCOLATOR_SDK_ALLOW_PROGRAM_OVERRIDE=1   # the SDK has its own env allowlist (WRAPPER/STAKE/NFT/MATCHER)
export KEEPER_KEYPAIR_PATH="$HOME/.config/solana/percolator-v17-devnet.json"   # FbTbDeGW... (shared with the live keeper)

# --- registry: file only. Supabase/register-poll are scrubbed above, so no other market can ever be admitted. ---
export REGISTRY_PATH="$HERE/registry.v22fresh1208.json"   # 2026-12-08: forced (launchd plist sets the old 4059-B registry; new 4107-B markets live here)
export REGISTRY_RELOAD_INTERVAL_MS="${REGISTRY_RELOAD_INTERVAL_MS:-15000}"

# --- cadence: modest (the key is shared with the live keeper). 3000/17000 passes markCadenceCheck as "ok". ---
export CC_INTERVAL_MS="${CC_INTERVAL_MS:-5000}"
export CC_MARK_WINDOW_MS="${CC_MARK_WINDOW_MS:-17000}"
export CRANK_INTERVAL_MS="${CRANK_INTERVAL_MS:-30000}"
# 2026-12-08: the new 4107-B markets have no LP-vault portfolio yet ("no LP-vault portfolio found yet" -> a getProgramAccounts scan per market per cycle, ~36/min). Crank off until LPs exist; set CRANK_ENABLED=true to restore.
# 2026-12-09 J12: crank back ON. LP discovery now backs off 20 s x 2^misses (10 min cap) on LP-less markets, and every market is
# committed through the keeper's flat accrue anchor (below), not the LP. Rollback: cp run-v22fresh1106.sh.bak-pre-j12-1209 run-v22fresh1106.sh
export CRANK_ENABLED="${CRANK_ENABLED:-true}"
# J12: one keeper-owned flat anchor per market (created 2026-12-09 with src/v22-create-anchor.ts, 10,607 B, owner FbTbDeGW).
export KEEPER_V22_ACCRUE_ANCHORS="${KEEPER_V22_ACCRUE_ANCHORS:-2xM857tp7Epu4cinmd6hRZbwNR64iC3u94Eoxrote4fT:4aZxUSK1wtZfP5Ft5rfPiBkDGQeugxGiLCqK1X5ebuFr,98ymywtvKDQZaMqMJBYAR58Szb9fkPzexRyPGC6kUqEN:7Q15cuVMV1LXTthB4yDjZLfKH8gJAqA4aAbpDuyAfRh7,8GmcpdiuKbckJg35PQdGnVMiR2WrbLpvGfpQXfqnfLvC:F1ifw8M3tpU1jKVku21WqSjcq2huJpSRqtmGogSEg8we,HmDNwiW68wUogboAirtm1jCTSfHs2eUbFUR4AyRJmDqV:Aw4EpKhMU9CFBcfiUx6qFcTtiLx6pWfq3B7UTVVpDeFG,8xq6865XB8sTaVvq9SJ9w7He3YEKH45zHdC8ihfq3wXB:HUtqvhm1bJuEnQkyq9dFgRotqL1es8x6V7BE28L42BjR,FAR62Ws8u6xpTHeFAkuX1ALiqKUTQmwhHcV66wnePm3Z:FWom8JRqrAob4vzqwqyGEWgtiPewdCVTGxsJDyweUKBX}"
# J12: commit each push in the same tx (commit lag 0), and the clock keeper (catch-up, lag alerts, liquidation watch).
export KEEPER_COMMIT_ON_PUSH="${KEEPER_COMMIT_ON_PUSH:-on}"
export KEEPER_CLOCK_KEEPER="${KEEPER_CLOCK_KEEPER:-on}"
export KEEPER_CLOCK_KEEPER_MS="${KEEPER_CLOCK_KEEPER_MS:-2000}"
export KEEPER_COMMIT_LAG_ALERT_SLOTS="${KEEPER_COMMIT_LAG_ALERT_SLOTS:-25}"
export KEEPER_CLOCK_LAG_ALERT_SLOTS="${KEEPER_CLOCK_LAG_ALERT_SLOTS:-150}"
export ALERT_LIQ_TARGET_MAX_AGE_MS="${ALERT_LIQ_TARGET_MAX_AGE_MS:-30000}"
export CC_HEALTH_BIND="127.0.0.1"
export CC_HEALTH_PORT="${CC_HEALTH_PORT:-18799}"

# --- v2.2 layer (stake v5 sync, paired positioned sweep for the 4-leg cap, bond fee crank) ---
export KEEPER_V22="${KEEPER_V22:-on}"
export KEEPER_V22_SWEEP="${KEEPER_V22_SWEEP:-on}"
export KEEPER_V22_LIQUIDATE="${KEEPER_V22_LIQUIDATE:-on}"   # F1: liquidation crank in the same sweep tx as the refresh (simulate first, falls back to the plain refresh)
export KEEPER_V22_SETTLE_PAIRING="${KEEPER_V22_SETTLE_PAIRING:-prefer}"
export KEEPER_V22_FEE_CRANK_BOND="${KEEPER_V22_FEE_CRANK_BOND:-on}"
export KEEPER_V22_STAKE_SYNC="${KEEPER_V22_STAKE_SYNC:-on}"
export KEEPER_V22_TICK_MS="${KEEPER_V22_TICK_MS:-30000}"
# G8 depth push (44-byte PushAuthMark). ON 2026-10-14 after post-upgrade checks passed; set KEEPER_PUSH_DEPTH=off to revert.
export KEEPER_PUSH_DEPTH="${KEEPER_PUSH_DEPTH:-on}"
# off by default: rent, dust, G9, earn-exit (not part of a first bring-up)
# bigtest F2 latch fix: ON for the fresh set (Khubair GO 2026-11-06 06:23 GMT). The old :18797 keeper keeps it off.
export KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP=on
export KEEPER_V22_ADL_WIND_DOWN=on
export KEEPER_V22_TICK_INGEST=off

if [[ "$MODE" == "dry" ]]; then
  export DRY_RUN=true KEEPER_V22_DRY_RUN=on
  export CC_HEALTH_PORT="${DRY_HEALTH_PORT:-18800}"
  export PREFLIGHT_ALLOW_EMPTY=1
fi

# --- 2026-12-08 #542 live gate-on (1.5 s profile; stream + recovery exit OFF) ---
export CC_INTERVAL_MS=1500
export KEEPER_PUSH_GATE=on
export KEEPER_PUSH_GATE_HEARTBEAT_MS=10000
export KEEPER_PUSH_GATE_MIN_MOVE_BPS=10
export KEEPER_READ_CACHE=on
export KEEPER_MAINNET_WS=on   # 2026-12-08: stream ON after run8 met all 3 targets
export KEEPER_V22_RECOVERY_EXIT=off
export KEEPER_PUSH_GATE_DEPTH=on   # 2026-12-08: depth-gate ON after side A/B passed (#544)

echo "[run-v22fresh] $(date -u +%Y-%m-%dT%H:%M:%SZ) mode=$MODE BUILDTAG=$BUILDTAG registry=$REGISTRY_PATH health=127.0.0.1:$CC_HEALTH_PORT pid=$$"
node --import tsx/esm scripts/preflight-v22fresh.ts
exec node --import tsx/esm src/cross-cluster.ts
