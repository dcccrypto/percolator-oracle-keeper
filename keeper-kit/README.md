# Percolator Devnet Keeper Kit

Anyone with a Solana devnet wallet can keep Percolator's devnet launch markets alive. No special permission or allowlist is needed. Requires **Node >= 20** and **pnpm** (`corepack enable pnpm`).

## Run it

```bash
git clone https://github.com/dcccrypto/percolator-oracle-keeper.git && cd percolator-oracle-keeper && pnpm install
./bin/keeper-kit.mjs                           # 1. dry run (default): creates wallet, prints <PUBKEY>, sends nothing
solana airdrop 2 <PUBKEY> --url devnet         # 2. fund on devnet before --live (or use https://faucet.solana.com)
./bin/keeper-kit.mjs --live                    # 3. live on devnet: signs and sends (add --rpc url1,url2 for failover)
```

Works from this folder or any empty folder (`pnpm keeper-kit` also works; direct `./bin/keeper-kit.mjs` avoids `pnpm` echoing CLI flags).

## What it does, costs, and earns

- **Does:** Reads all live devnet markets (`dex 5CuDem...`, RiskController `6974447d`, FeedRelay `7047de28`), updates stale mark prices, closes seats below maintenance margin, and unwinds winners when a pool hits its stop.
- **Costs:** ~`0.34` devnet SOL/day typical (1 RPC node, 4 active markets; ~`0.0000053` SOL/tx lowest fee). Daily priority fees above the lowest fee are capped at `1 SOL/day` (`--fee-day`).
- **Earns:** **`0 SOL/day` (nothing).** The devnet programs pay no keeper bounty; trading fees go to the protocol, market creator, loss buffer, and pool. You spend free devnet SOL to keep markets healthy or protect your own positions.
- **Purse alerts:** Refuses `--live` at `0 SOL`, warns below `0.5 SOL`, alerts critical below `0.1 SOL`, and notifies if today's priority-fee purse runs low.

## Wallet & safety

- **Key file path only, never printed:** Creates `~/.percolator-keeper/devnet-keypair.json` (mode `0600`) or reads `--key <path>.json` (`~` expanded). Never paste a raw secret key or seed phrase — invalid `--key` values are refused without echoing them, and RPC keys/tokens are hidden from logs, errors, and `ps`.
- **Dry run & devnet only:** Dry run is default (`--dry-run` / `DRY_RUN=1` always beats `--live`). Refuses mainnet flags, env vars, URLs, manifests, and non-devnet RPC genesis hashes; continues on healthy nodes if a secondary `--rpc` is down.

## Useful options

| Flag (`--flag val` or `--flag=val`) | Default | Purpose |
|---|---|---|
| `--live` | off (dry run) | Sign and send transactions on devnet (requires funded wallet) |
| `--key <path>` | `~/.percolator-keeper/devnet-keypair.json` | Solana keypair `.json` file path (0600, `~` supported) |
| `--rpc <url>` | `https://api.devnet.solana.com` | Devnet `https://` RPC URL (repeat or comma-separate for failover) |
| `--rpm <n>` | `60` | Requests/min per node (`120`–`240` for a private RPC) |
| `--role <name>` | `saver` | `saver` (keep pools/seats safe), `helper` (idle marks/fees), `outsider` (read-only) |
| `--manifest <path\|url>` | shipped `devnet-launch.json` | Custom devnet manifest file (`~` supported) or `https://` URL |
| `--duration <sec>` | unlimited | Stop cleanly after N seconds (good for dry-run checks) |
| `--explain` | — | Print plain-words summary of role, cost, and earnings, then exit |
