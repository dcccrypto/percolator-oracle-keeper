#!/bin/bash
# run-v22fresh1106.sh — launcher for the NEW v2.2 keeper on the fresh-address set (wrapper 5NGgnU2j), 2026-11-06. Copy of run-v22fresh.sh with new ids/port/registry.
#
#   ./run-v22fresh1106.sh --dry-run   boots the real entrypoint with DRY_RUN=true (connections refuse sends), on port 18798
#   ./run-v22fresh1106.sh             LIVE (what launchd runs): requires a non-empty registry whose slabs are all owned by the fresh wrapper
#
# No secret lives in this file or in the plist: the Helius keeper key is read from deploy-tokens.env at runtime.
#
# What can be overridden from the environment: only the lines written `X="${X:-default}"` below (CC_HEALTH_PORT,
# CC_MARK_WINDOW_MS, CRANK_INTERVAL_MS, CRANK_ENABLED, the J12 KEEPER_COMMIT_* / KEEPER_CLOCK_* / KEEPER_V22_ACCRUE_ANCHORS /
# KEEPER_V22_LP_TAIL_ALL lines, and most KEEPER_V22_* layer flags). HARD-SET (an env value is IGNORED): REGISTRY_PATH (forced,
# 2026-12-08: the launchd plist still names the old 4059-B registry), CC_INTERVAL_MS=1500 and the push-gate / stream / depth-gate
# block at the end (lane #542/#544), KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP, KEEPER_V22_ADL_WIND_DOWN, KEEPER_V22_TICK_INGEST,
# KEEPER_V22_RECOVERY_EXIT=off.
#
# Owners of the live settings in this file (one machine, one keeper, several lanes; see each block's dated comment):
#   - J12 (this PR, dcccrypto/percolator-oracle-keeper#546): CRANK_ENABLED=true, KEEPER_V22_ACCRUE_ANCHORS, KEEPER_COMMIT_ON_PUSH,
#     KEEPER_CLOCK_KEEPER(_MS), KEEPER_COMMIT_LAG_ALERT_SLOTS, KEEPER_CLOCK_LAG_ALERT_SLOTS, ALERT_LIQ_TARGET_MAX_AGE_MS,
#     KEEPER_V22_LP_TAIL_ALL, KEEPER_V22_REFUSE_STABLECOIN_UNDERLYINGS (moved here from the plist, unchanged value).
#   - lane #542/#544 (push gate, mainnet stream, depth gate, 1.5 s cadence, 2026-12-08): the block at the end. Not J12's.
#   - keeper ops 2026-12-08 (RPC fallbacks, forced registry, 5 s / 30 s cadences): their dated blocks. Not J12's.
#   - bigtest F2 (Khubair GO 2026-11-06): KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP=on.
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

MODE=live
[[ "${1:-}" == "--dry-run" ]] && MODE=dry

# --- code identity + tsx cache isolation (stale-transpile hazard) ---
# J12 r3: a dirty tree is identified by CONTENT (sha256 of the tracked src diff + every untracked src file), so two different dirty
# builds never log the same tag (round-2 finding: eight restarts all logged 56e6b14-dirty).
# J12 r3 F9: a tree assembled from merged/PR commits is named by THOSE commits. BUILD_SRC (untracked, next to this script):
#   base <commit>                 every non-test src/*.ts + package.json must equal <commit>
#   overlay <commit> <path>       except <path>, which must equal <commit>:<path>
# Verified file by file at start (git blobs; no network). Any mismatch, or a non-test src .ts file the base does not have,
# falls back to the content-addressed -dirty tag below. Tag: v22fresh1106-<base7>[+<overlay7>...].
_verified=""
if [[ -s "$HERE/BUILD_SRC" ]]; then
  _base="$(awk '$1=="base"{print $2; exit}' "$HERE/BUILD_SRC")"
  _ok=1; _tag=""; _ovpaths=""
  if [[ -n "$_base" ]] && git cat-file -e "$_base^{commit}" 2>/dev/null; then
    _tag="$(git rev-parse --short=7 "$_base")"
    while read -r _k _c _p; do
      [[ "$_k" == "overlay" ]] || continue
      if git show "$_c:$_p" 2>/dev/null | cmp -s - "$_p"; then
        _ovpaths="$_ovpaths|$_p|"; _s="$(git rev-parse --short=7 "$_c")"; [[ "$_tag" == *"+$_s"* ]] || _tag="$_tag+$_s"
      else _ok=0; fi
    done < "$HERE/BUILD_SRC"
    while read -r _f; do
      [[ "$_ovpaths" == *"|$_f|"* ]] && continue
      git show "$_base:$_f" 2>/dev/null | cmp -s - "$_f" || { _ok=0; break; }
    done < <(git ls-tree -r --name-only "$_base" -- src package.json | grep -v '\.test\.ts$')
    while read -r _f; do
      [[ "$_ovpaths" == *"|$_f|"* ]] && continue
      git cat-file -e "$_base:$_f" 2>/dev/null || { _ok=0; break; }
    done < <(find src -name '*.ts' ! -name '*.test.ts' | LC_ALL=C sort)
    [[ "$_ok" == 1 ]] && _verified="$_tag"
  fi
fi
if [[ -n "$_verified" ]]; then
  BUILDTAG="v22fresh1106-$_verified"
else
  _dirty=""
  if [[ -n "$(git status --porcelain -- src package.json)" ]]; then
    _dirty="-dirty-$( { git diff HEAD -- src package.json; git ls-files --others --exclude-standard -- src | LC_ALL=C sort | while read -r f; do echo "$f"; cat "$f"; done; } | shasum -a 256 | cut -c1-8)"
  fi
  BUILDTAG="v22fresh1106-$(git rev-parse --short HEAD)${_dirty}"
fi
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
# J12 r3: the bound vault LP rides on EVERY counterparty crank (not only flagged ones) + one matched-F1 CU reserve per tx.
# Off = the pre-J12 round tx byte for byte (still needs KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP below to do anything).
export KEEPER_V22_LP_TAIL_ALL="${KEEPER_V22_LP_TAIL_ALL:-on}"
export KEEPER_V22_POSITIONED_FRESH_READ="${KEEPER_V22_POSITIONED_FRESH_READ:-on}"   # J12 r3: off = classify on gPA bytes (runbook step 4)
# Was set only in the launchd plist; kept identical here so the script alone reproduces the live config.
export KEEPER_V22_REFUSE_STABLECOIN_UNDERLYINGS="${KEEPER_V22_REFUSE_STABLECOIN_UNDERLYINGS:-1}"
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
# J1 held mark (#545, D6/D8). Read at boot only: a change needs a restart.
#   KEEPER_HELD_MARK_WITHHOLD        on   off/0/false = J1 off: held / clamped / frozen marks are re-pushed as before (and no HELD flag)
#   KEEPER_FROZEN_SOURCE_WITHHOLD_MS unset = ALERT_SOURCE_FROZEN_MS (2 h); 0 disables only the frozen-source withhold
#   ALERT_MARK_HELD_CRITICAL_MS      CROSS_CLUSTER_SUSTAINED_RELOCATION_MS (300000) + 60000: a hold past this alerts critical
#   ALERT_FROZEN_HELD_CRITICAL_MS    1800000: a frozen-source withhold past this alerts critical
#   KEEPER_V22_PUSH_HELD_FLAG        off  D8: clamp-edge pushes carry PushAuthMark's HELD flag byte (opens stay refused 150 slots after
#                                         the last unheld push). Turn on ONLY after the devnet wrapper accepts the 36/45-byte form
#                                         (prog#838 D8, and >= e44d73ee for OracleStaleOpen): an older wrapper refuses every flagged push.
#                                         Order: wrapper with #838 live -> probe passes (/health pushHeldFlag.probe=supported) -> flag on.
#                                         D8a: with the flag on HELD is always sent; the probe (boot + every KEEPER_V22_HELD_PROBE_MS) only
#                                         alerts. A HELD push the wrapper refuses (InvalidInstructionData) goes out unheld, critical alert.
export KEEPER_HELD_MARK_WITHHOLD="${KEEPER_HELD_MARK_WITHHOLD:-on}"
export KEEPER_V22_PUSH_HELD_FLAG="${KEEPER_V22_PUSH_HELD_FLAG:-off}"
# longtail RC27 (#547). Read at boot only.
#   KEEPER_LT1_HEARTBEAT_SLOTS       400  HELD heartbeat of the on-chain mark for a DEX-pinned unit this keeper withholds, once the chain
#                                         shows no push for this many slots (keeps the wrapper's 1,500-slot LT-1 exit wait armed while
#                                         the keeper is alive). 0/off disables. Sent only with KEEPER_V22_PUSH_HELD_FLAG=on (HELD only).
#   KEEPER_LT2_PIN_STATE_FILE        $HERE/lt2-pins.json  last definitive depth_src pin per market, loaded at boot, so a cold start
#                                         during a depth_src read outage withholds from the last-known pins, not "unknown" everywhere.
export KEEPER_LT2_PIN_STATE_FILE="${KEEPER_LT2_PIN_STATE_FILE:-$HERE/lt2-pins.json}"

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
