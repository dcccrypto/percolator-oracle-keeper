# Percolator Devnet Keeper Kit

Anyone with a Solana devnet wallet can keep Percolator's devnet launch markets alive. No special permission or allowlist is needed.

## Run it (one command)

```bash
git clone https://github.com/dcccrypto/percolator-oracle-keeper.git && cd percolator-oracle-keeper && pnpm install
pnpm keeper-kit                     # dry run (default): simulates only, sends nothing
pnpm keeper-kit --live              # live on devnet: signs and sends transactions
```

Or run `bin/keeper-kit.mjs` directly from any empty folder.

## What it does, costs, and earns

- **Does:** Reads all live devnet markets (`dex 5CuDem...`, RiskController `6974447d`, FeedRelay `7047de28`), updates stale mark prices, closes seats below maintenance margin, and unwinds winners when a pool hits its stop.
- **Costs:** ~`0.34` devnet SOL/day typical (1 RPC node, 4 active markets; ~`0.0000053` SOL/tx lowest fee). Daily priority fees above the lowest fee are capped at `1 SOL/day` (`--fee-day`).
- **Earns:** **`0 SOL/day` (nothing).** The devnet programs pay no keeper bounty; trading fees go to the protocol, market creator, loss buffer, and pool. You spend free devnet SOL to keep markets healthy or protect your own positions.
- **Purse alerts:** Warns when your wallet drops below `0.5 SOL`, alerts critical below `0.1 SOL`, and notifies if today's priority-fee purse runs low.

## Wallet & safety

- **Own key, never printed:** On first run, creates `~/.percolator-keeper/devnet-keypair.json` (mode `0600`) or reads `--key <path>`. Secret key bytes and RPC API keys are never printed. Fund it with `solana airdrop 2 <PUBKEY> --url devnet`.
- **Dry run by default:** Without `--live`, nothing is signed or sent (`--dry-run` / `DRY_RUN=1` always overrides `--live`).
- **Refuses mainnet:** Rejects mainnet flags, env vars, RPC URLs, manifests, and any RPC whose `getGenesisHash` is not Solana devnet.

## Useful options

| Flag | Default | Purpose |
|---|---|---|
| `--live` | off (dry run) | Sign and send transactions on devnet |
| `--key <path>` | `~/.percolator-keeper/devnet-keypair.json` | Solana keypair JSON file path (0600) |
| `--rpc <url>` | `https://api.devnet.solana.com` | Devnet RPC URL (repeat or comma-separate for failover) |
| `--rpm <n>` | `60` | Requests/min per node (`120`–`240` for a private RPC) |
| `--role <name>` | `saver` | `saver` (keep pools/seats safe), `helper` (idle marks/fees), `outsider` (read-only) |
| `--manifest <path\|url>` | shipped `devnet-launch.json` | Custom devnet manifest file or `https://` URL |
| `--duration <sec>` | unlimited | Stop cleanly after N seconds (good for dry-run checks) |
| `--explain` | — | Print plain-words summary of role, cost, and earnings, then exit |
