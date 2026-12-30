# Run a keeper

A keeper keeps the markets of Percolator on **devnet** going: it moves each market's price to the latest one of its feed, closes seats under their line and pools past their stop, and fills the closes that owners ask for on the chain. Anybody may do that, and nobody has to allow it. You need git, Node 20 or newer, and macOS or Linux.

**Watch first.** No money, no key, nothing is sent:

```sh
git clone --depth 1 -b rw/longtail-keeper https://github.com/dcccrypto/percolator-oracle-keeper.git && node percolator-oracle-keeper/keeper-kit/start.mjs --dry
```

The first start installs what it needs. Then it says once a minute what it saw, and writes the same to a page, `.percolator-keeper/page.html` in your home folder. Open it in a browser. Ctrl-C ends it.

**Then let it work.** The same without `--dry`:

```sh
node percolator-oracle-keeper/keeper-kit/start.mjs
```

The first such start makes a purse, shows its address and ends. Send devnet SOL there (free from https://faucet.solana.com, which limits how often) and start it again. The page now links each transaction that it sent.

**What it may spend is what you send to that address, and never more.** It makes the key itself, in `.percolator-keeper/purse.json`, and takes no other: no key, no settings, no other option. Never copy a wallet of yours there. Under 0.001 SOL it says so and ends.

**What it costs.** A transaction costs about 0.000006 SOL. On 30 December it would have sent about 16 a minute for 6 markets with positions: **about 0.14 SOL a day** if every one of them landed, so 1 SOL lasts about a week. It can not send more than 28 a minute (about 0.25 SOL a day). Now and then it also pays 0.0023 SOL to open a token account for somebody's fees. It downloads up to about 3 GB a day.

**It earns nothing.** Devnet pays keepers nothing.

**What it does not do.** It makes no prices. They come from Percolator's price signers; if those stop, this keeper can not take their place.

**Devnet only.** It asks the node which chain it is on, at the start and before each transaction, and ends if that is not devnet. It has no way to run on mainnet.

**The node.** Without settings it uses the public devnet node, 57 requests a minute at most. It can refuse requests for some seconds, above all when other programs at your address use it too; the keeper goes on by itself. For another node put its address, one line beginning with `https://`, into `.percolator-keeper/node.txt`.

**Two copies**, with one purse or two, do no harm: the programs let each thing happen once, and the second copy pays fees for nothing.
