# fast-price harness (fast-price-1224)

Local chain + signed mock Hermes + observer, to compare the old pusher (`src/lean-pyth-pusher.ts`) with the fast one (`src/lean-fast-pusher.ts`) on the same chain, at the same time.

Work dir (any path, `export FASTPRICE_HARNESS=...`): `dump/` (devnet programs and accounts), `keys/` (old.json new.json new2.json obs.json, devnet-fast.json), `gs0.json`, `cert.pem` + `key.pem`, `local-manifest.json`, `run/`.

1. Programs and accounts from devnet, once (through the shared gateway or any devnet RPC):
   `solana program dump -u $RPC <id> dump/<id>.so` for rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ (Pyth receiver), pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT (push oracle), HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ (Wormhole);
   `solana account -u $RPC <addr> --output json-compact -o dump/<name>.json` for the receiver config (PDA "config" of the receiver) and treasury 7 (PDA "treasury",[7]).
2. Our own guardian set at index 0: `GS_OUT=$FASTPRICE_HARNESS/gs0.json node --import tsx/esm scripts/fastprice/mock-hermes.ts` (19 guardians; the layout was read from devnet's own set 0: u32 index, u32 count, 20-byte keys, u64 creation, u64 expiration).
3. `local-manifest.json`: `{"genesisHash": "<local genesis>", "pythFeeds": <pythFeeds of the devnet manifest>}`. `openssl req -x509 ... -subj /CN=localhost` for the https mock (the old pusher refuses an http HERMES_URL).
4. `harness/start-chain.sh` (solana-test-validator on :8999), mock Hermes (`PORT=8443 CERT KEY DELAY_MS=150 SIGS=13 GUARDIANS=19 DEPTH=12 TRUTH=...`), airdrop to the keys, then `harness/run-local.sh RUNDIR 33` (old on shard 0, fast stepwise on shard 1, fast pipelined on shard 2, a 1 % jump every 90 s) or `run-local-1s.sh`.
5. `python3 -I scripts/fastprice/analyze.py run/truth.jsonl RUNDIR/obs.jsonl --labels 0=old,1=fast-stepwise,2=fast-pipelined` and `python3 -I scripts/fastprice/cost.py RUNDIR/*-metrics.jsonl`.
6. Devnet: `HERMES_KEY_FILE=<file> harness/devnet-go.sh` (own payer, own shard 9, never the live shard 0).

DEPTH=12 and SIGS=13 are what make the old packer cut a 3-feed post into 4 transactions, as the live devnet pusher does (4 tx in every log line); a 19-signature VAA does not fit the old packer at all.
