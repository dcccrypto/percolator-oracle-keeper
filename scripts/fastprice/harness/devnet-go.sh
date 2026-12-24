#!/bin/bash
# devnet-go.sh : the ONE step for the devnet run. Needs a file with the Hermes key (first line), e.g.  HERMES_KEY_FILE=~/hermes.key ./devnet-go.sh
# It asks the devnet faucet for SOL for the test payer (retries for 10 minutes; if the faucet stays shut it tells you to send 0.3 devnet SOL to the printed address), runs the fast pusher on devnet
# for 35 minutes on its own shard 9 through the shared gateway (label fastprice, about 0.5 requests/s), observes shard 0 (the live feeds) and shard 9 side by side, and writes run/devnet/RESULT-devnet.json.
export PATH=$HOME/.local/share/solana/install/active_release/bin:$PATH
S=$(cd "$(dirname "$0")" && pwd); H=${FASTPRICE_HARNESS:?set FASTPRICE_HARNESS to the harness work dir (dump/ keys/ run/ gs0.json cert.pem local-manifest.json live there; see ../README.md)}; : "${HERMES_KEY_FILE:?set HERMES_KEY_FILE}"; [ -s "$HERMES_KEY_FILE" ] || { echo "empty key file"; exit 2; }
P=$(solana-keygen pubkey $H/keys/devnet-fast.json); echo "payer $P"
for i in $(seq 1 10); do b=$(solana balance -u http://127.0.0.1:8821/fastprice $P 2>/dev/null | awk '{print $1}'); [ "${b%.*}" -ge 0 ] 2>/dev/null && [ "$(echo "$b >= 0.3" | bc -l 2>/dev/null)" = "1" ] && break; solana airdrop 1 -u http://127.0.0.1:8821/fastprice -k $H/keys/devnet-fast.json >/dev/null 2>&1; sleep 60; done
b=$(solana balance -u http://127.0.0.1:8821/fastprice $P | awk '{print $1}'); echo "balance $b SOL"; [ "$(echo "$b >= 0.3" | bc -l)" = "1" ] || { echo "send 0.3 devnet SOL to $P and run again"; exit 3; }
$S/run-devnet.sh 35
cd $S/../../.. && python3 -I scripts/fastprice/analyze.py - $H/run/devnet/obs.jsonl --skip 60 --labels 0=live-pusher,9=fast-pusher --out $H/run/devnet/RESULT-devnet.json
python3 -I scripts/fastprice/cost.py $H/run/devnet/fast-metrics.jsonl
