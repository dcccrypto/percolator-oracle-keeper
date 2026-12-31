#!/usr/bin/env bash
# The change's rows on the files of before (must fail) and on the head (must pass). Writes red.log and green.log.
set -uo pipefail
export TSX_DISABLE_CACHE=1 LEAN_REAL_PROGRAMS=1
BASE=4e3d86ff   # rw/feed-room-devnet: what this change lands on
bad=0
: > /tmp/red.log; : > /tmp/green.log
run() { # log, pattern, test files...
  local pat=$2; shift 2
  node --import tsx/esm --test --test-reporter=spec ${pat:+"--test-name-pattern=$pat"} "$@" > /tmp/out.log 2>&1
}
pair() { # name, rev of the old files, old files, test files, name pattern
  local name=$1 rev=$2 pat=$5 rc; read -ra old <<< "$3"; read -ra tests <<< "$4"
  { echo "== $name: ${old[*]} as of $rev"; for f in "${old[@]}"; do git show "$rev:$f" > "$f"; done; sha256sum "${old[@]}" "${tests[@]}"; } >> /tmp/red.log
  run red "$pat" "${tests[@]}"; rc=$?
  { grep -E "^ℹ (tests|pass|fail)|^ *✖|AssertionError|Error:|Missing expected" /tmp/out.log | cut -c1-300 | head -60; echo "exit=$rc"; } >> /tmp/red.log
  [ "$rc" != 0 ] || { echo "$name: the old files PASS" >> /tmp/red.log; bad=1; }
  git checkout -q -- "${old[@]}"
  { echo "== $name: head $(git rev-parse HEAD)"; sha256sum "${old[@]}" "${tests[@]}"; } >> /tmp/green.log
  run green "$pat" "${tests[@]}"; rc=$?
  { grep -E "^ℹ (tests|pass|fail|skipped)|^ *✖|AssertionError" /tmp/out.log | cut -c1-300 | head -30; echo "exit=$rc"; } >> /tmp/green.log
  [ "$rc" = 0 ] || bad=1
}
S=src/lean/solprice; R=src/lean/rewrite; P=src/lean/pushfeed
pair pool-share $BASE "$R/payouts.ts $R/keeper.ts" "$R/e2e/pool-share.test.ts" ""
pair devnet-robot-loop $BASE "$P/endpoints.ts $P/pusher.ts $P/batch.ts" "$P/pusher.test.ts $P/misc.test.ts" ""
pair node-client $BASE "src/lean/price/nodes.ts" "$S/sources.test.ts src/lean/price/corpus/price.test.ts" ""
pair lock-bit-and-band d262627d "$S/market.ts" "$S/orders.test.ts" "program's own bit|as the program can hold it"
pair pools-node-operator 97ab7154 "$S/settings.ts" "$S/orders.test.ts" "operator of its own"
pair bare-sol 97ab7154 "$R/payouts.ts" "$R/e2e/pool-share.test.ts" "SHARE_BARE_SOL"
pair clock-set-back 9a97d2a0 "$S/prices.ts $S/sources.ts src/lean/price/nodes.ts src/lean-sol-orders.ts" "$S/setback.test.ts" ""
cat /tmp/red.log; echo ----- green; cat /tmp/green.log
exit $bad
