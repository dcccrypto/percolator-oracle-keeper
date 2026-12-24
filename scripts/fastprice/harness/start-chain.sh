#!/bin/bash
# local chain for the fast-price harness: devnet's Wormhole, Pyth receiver and push-oracle programs, devnet's receiver config and treasury, OUR guardian set at index 0.
export PATH=$HOME/.local/share/solana/install/active_release/bin:$PATH
S=$(cd "$(dirname "$0")" && pwd); H=${FASTPRICE_HARNESS:?set FASTPRICE_HARNESS to the harness work dir (dump/ keys/ run/ gs0.json cert.pem local-manifest.json live there; see ../README.md)}; D=$H/dump
rm -rf $H/ledger/test-ledger
exec solana-test-validator --reset --ledger $H/ledger/test-ledger --rpc-port 8999 --faucet-port 9901 --gossip-port 8001 --dynamic-port-range 8002-8030 --quiet \
  --bpf-program rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ $D/rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ.so \
  --bpf-program pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT $D/pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT.so \
  --bpf-program HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ $D/HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ.so \
  --account DaWUKXCyXsnzcvLUyeJRWou8KTn7XtadgTsdhJ6RHS7b $D/config.json \
  --account 3FH3hRN128i9gHg6MEpX7CgjwDrpz8cvewL4d3dVYowM $D/treasury7.json \
  --account C7RmcKdjeFscYSyekkmCjvHcnBQd7qJDkeB9RmRtuB3L $H/gs0.json
