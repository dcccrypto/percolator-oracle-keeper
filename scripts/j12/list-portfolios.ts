// READ-ONLY: list every portfolio of each registry market (one getProgramAccounts per market), with owner and flat/LP flags.
import { Connection, PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { parsePortfolioV17 } from "@percolatorct/sdk";
import { fetchMarketPortfolios } from "../../src/cross-cluster/recovery-cranker.ts";
import { SDK_PORTFOLIO_LENS } from "../../src/cross-cluster/market-layout.ts";
const reg = JSON.parse(readFileSync(process.argv[2], "utf8"));
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "confirmed");
const out: any = {};
for (const m of reg.markets) {
  const rows: any[] = [];
  for (const len of SDK_PORTFOLIO_LENS) {
    const list = await fetchMarketPortfolios(conn, new PublicKey(m.marketAddress), len);
    for (const { pubkey, account } of list) {
      let p: any; try { p = parsePortfolioV17(account.data); } catch { rows.push({ pk: pubkey.toBase58(), undecodable: true }); continue; }
      rows.push({ pk: pubkey.toBase58(), owner: p.owner.toBase58(), legs: p.legs.filter((l: any) => l.active).length, matcher: !!p.matcherEnabled });
    }
  }
  out[m.symbol] = { market: m.marketAddress, portfolios: rows };
  console.log(m.symbol, m.marketAddress.slice(0, 8), JSON.stringify(rows));
}
