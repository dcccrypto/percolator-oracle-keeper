# Percolator Devnet Keeper Kit

Anyone with a Solana devnet wallet can keep Percolator's devnet launch markets alive. No allowlist is needed. Requires **Node >= 20** and **pnpm** (`corepack enable pnpm`).

## Run it (works from any empty folder)

```bash
git clone https://github.com/dcccrypto/percolator-oracle-keeper.git && pnpm --dir percolator-oracle-keeper install
KEEPER="$PWD/percolator-oracle-keeper/bin/keeper-kit.mjs"
"$KEEPER" --init                               # 1. creates 0600 devnet wallet, prints <PUBKEY>, exits
solana airdrop 2 <PUBKEY> --url devnet         # 2. fund on devnet (or https://faucet.solana.com)
"$KEEPER" --live                               # 3. live on devnet: signs and sends
```

For private or failover devnet RPC nodes, store them in a file or enter them at a prompt (never on the command line):
`"$KEEPER" --rpc-prompt` (saves mode `0600` `~/.percolator-keeper/rpc-urls.txt`) or `"$KEEPER" --rpc-file <existing-file>`.

## What it does, costs, and earns

- **Does:** Reads live devnet markets (`dex 5CuDem...`, RiskController `6974447d`, FeedRelay `7047de28`), updates stale marks, closes under-margin seats, and unwinds winners when a pool hits its stop.
- **Costs:** ~`0.34` devnet SOL/day typical (1 node, 4 active markets; ~`0.0000053` SOL/tx lowest fee). The stated daily ceiling (`1.46` SOL/day default: `0.46` base + `1.00` `--fee-day`) is a **hard 24h sum** over all fees, ATA rent, starts, and restarts, persisted in a file.
- **Earns:** **`0 SOL/day` (nothing).** Devnet programs pay no keeper bounty; you spend free devnet SOL.
- **Purse floor:** Refuses `--live` and stops sending if balance is unread or below the stated 1-hour floor (`ceiling / 24`, e.g. `0.0609` SOL default). Warns below `0.5` SOL, critical below `0.1` SOL.

## Safety

- **Secrets:** Never prints or stores what you typed. Keys come only from the default `0600` file or an existing valid `0600` keypair file. Nodes print as host only; node answers never print (kind/code only).
- **Devnet only & one key, one keeper:** Dry run is default (`--dry-run` / `DRY_RUN=1` beats `--live`). Re-checks devnet genesis before each send, within a minute, and on every node change; non-devnet stops with no key used. A per-key lock stops a second copy.

## Useful options

| Flag (`--flag val` or `--flag=val`) | Default | Purpose |
|---|---|---|
| `--init` | off | Create/show devnet wallet, cost, floor, and exit |
| `--live` | off (dry run) | Sign and send on devnet (requires balance >= floor) |
| `--rpc-prompt` / `--rpc-file <file>` | `api.devnet.solana.com` | Read devnet `https://` RPC nodes from prompt or existing file |
| `--key <existing-file>` | `~/.percolator-keeper/devnet-keypair.json` | Existing `0600` Solana keypair `.json` file (`~` expanded) |
| `--role <name>` / `--rpm <n>` / `--fee-day <sol>` | `saver` / `60` / `1` | Role (`saver`/`helper`/`outsider`), rate, and daily priority cap |
| `--manifest <file\|url>` / `--health [file]` | shipped / off | Devnet manifest or health JSON (default or existing file) |
| `--duration <sec>` / `--explain` | unlimited | Stop cleanly after N seconds, or print summary and exit |
