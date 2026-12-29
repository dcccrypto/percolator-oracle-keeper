# Run a keeper

It keeps the markets of Percolator on **devnet** going: it moves their prices, closes seats under their line and pools past their stop, and fills the closes that owners ask for on the chain. Anybody may do that, and nobody has to allow it. You need git and Node 20 or newer.

```sh
git clone -b rw/longtail-keeper https://github.com/dcccrypto/percolator-oracle-keeper.git
npx -y pnpm@9 --dir percolator-oracle-keeper install --prod --frozen-lockfile
node percolator-oracle-keeper/keeper-kit/start.mjs
```

The first start makes a purse, shows its address and ends. Send some devnet SOL there (free: https://faucet.solana.com) and start it again with the last line. Ctrl-C ends it.

**What it may spend is what you send to that address, and never more.** It makes the key itself, in `.percolator-keeper/purse.json` in your home folder, and takes no other: no key, no words, no limit, no options. Never copy a wallet of yours there. When the purse is empty (under 0.001 SOL) it says so and ends.

**It earns nothing.** Devnet pays keepers nothing. A transaction costs about 0.000005 SOL; now and then it pays 0.0023 SOL for a token account that somebody's fees need. Each minute it says in one line what it did, what it earned and what it cost:

> Watches 2 markets with 7 seats | sent 5 for prices, 4 for pools past their stop | earned 0 SOL (devnet pays keepers nothing) | cost 0.000048 SOL, 0.999952 left

(The cost is what went out of the purse. SOL that arrives in the same minute hides that minute's.)

**Another node:** put its address, one line beginning with `https://`, into `.percolator-keeper/node.txt` in your home folder. Without that file it uses the public one of devnet. It asks it 57 things a minute at most, never shows the address or what the node answers, and before each transaction asks it which chain it is on: if that is not devnet, it ends.

**Two copies**, with one purse or two, do no harm: the programs let each thing happen once, and the second copy pays fees for nothing.
