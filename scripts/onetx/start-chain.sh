#!/bin/bash
# start-chain.sh DIR TICKS PORT : a local validator (Agave 4.x: v1 transactions) with the snapshot of companions/e2e/rw/fastlane-dump.ts in DIR/snap, devnet's Pyth
# programs from PYTH_DUMP, and our own Pyth routers (5 keys, 3 sign: as on devnet and mainnet since 26 Aug 2026). TICKS a slot: 64 = 400 ms, 38 = 238 ms.
D=$1; T=$2; P=$3; S=$(cd "$(dirname "$0")" && pwd); V=${VALIDATOR:-solana-test-validator}; Q=${PYTH_DUMP:?}; mkdir -p $D
[ -f $D/gs5.json ] || (cd $S/../.. && GUARDIANS=5 SIGS=3 GS_OUT=$D/gs5.json node --import tsx/esm scripts/fastprice/mock-hermes.ts) || exit 1
GS=$(python3 -I -c "import json,sys; print(json.load(open(sys.argv[1]))['pubkey'])" $D/gs5.json); SLOT=$(python3 -I -c "import json,sys; print(json.load(open(sys.argv[1]))['slot']+50)" $D/snap.manifest.json)
rm -rf $D/ledger-$P
exec $V --reset --ledger $D/ledger-$P --rpc-port $P --faucet-port $((P+2)) --gossip-port $((P+3)) --dynamic-port-range $((P+10))-$((P+45)) --bind-address 127.0.0.1 --quiet --ticks-per-slot $T --warp-slot $SLOT --account-dir $D/snap \
  --bpf-program rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ $Q/rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ.so \
  --bpf-program pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT $Q/pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT.so \
  --bpf-program HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ $Q/HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ.so \
  --account DaWUKXCyXsnzcvLUyeJRWou8KTn7XtadgTsdhJ6RHS7b $Q/config.json --account 3FH3hRN128i9gHg6MEpX7CgjwDrpz8cvewL4d3dVYowM $Q/treasury7.json --account $GS $D/gs5.json
