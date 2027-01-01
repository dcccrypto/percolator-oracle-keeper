# Run a keeper

A keeper keeps the markets of Percolator on **devnet** going: it moves each market's price to the latest one of its feed, closes seats under their line and pools past their stop, and fills the closes that owners ask for on the chain. Anybody may do that, and nobody has to allow it. You need git, macOS or Linux, and Node 20.19 or a later 20, or 22.12 or newer.

**Watch first.** No money, no key, nothing is sent:

```sh
git clone --depth 1 -b rw/longtail-keeper https://github.com/dcccrypto/percolator-oracle-keeper.git && node percolator-oracle-keeper/keeper-kit/start.mjs --dry
```

The first start installs what it needs. Then it says once a minute what it saw, and writes the same to a page, `.percolator-keeper/page.html` in your home folder. Open it in a browser. Ctrl-C ends it.

**Then let it work.** The same without `--dry`:

```sh
node percolator-oracle-keeper/keeper-kit/start.mjs
```

The first such start makes a purse, shows its address and ends. Send devnet SOL there (free from https://faucet.solana.com, which limits how often) and start it again. The page then links the latest transactions that it sent, 100 at most.

**What it may spend is what you send to that address, and never more.** It makes the key itself, in `.percolator-keeper/purse.json`, and takes no key, limit or other option from you. Never copy a wallet of yours there. Under 0.001 SOL it says so and ends.

**What it costs.** A transaction costs about 0.000006 SOL. On 1 January it would have sent about 9 a minute for 13 markets: **about 0.08 SOL a day** if every one of them landed, so 1 SOL lasts about twelve days. It sends at most 58 a minute, which keeps the fees under about 1 SOL a day even then. Besides the fees: when a market owes somebody their share and they have no token account that takes it, the keeper opens one and pays about 0.002 SOL for it. A market's creator can make it do that again and again (each time $5 of fees must wait on that market), and so use up what is in the purse. It downloads about 5 GB a day.

**It earns nothing.** Devnet pays keepers nothing.

**What it does not do.** It makes no prices. They come from Percolator's price signers; if those stop, this keeper can not take their place. And a close that an owner asks for in the very minute in which a pool is in trouble can run out before it is filled; they ask again. With many fast markets one can run out in a calm minute too. In our simulation with 13 markets, 22 of 24 closes in a pool's troubled minute were filled in time while a price moved every few seconds, and 16 of 24 while one moved twice a second.

**Devnet only.** It asks the node which chain it is on, at the start and before each transaction, and ends if that is not devnet. It has no way to run on mainnet.

**The node.** Without settings it uses the public devnet node, and asks it two things a second at most, on average. It can refuse requests for some seconds, above all when other programs at your address use it too. A running keeper goes on by itself; one that gets no answer at its start says so and ends, so start it again. A node that allows only one request a second is too slow for it: it goes on, but many of the closes that owners ask for run out. For another node put its address, one line beginning with `https://`, into `.percolator-keeper/node.txt`.

**Two copies**, with one purse or two, do no harm: the programs let each thing happen once, and the second copy pays fees for nothing.
