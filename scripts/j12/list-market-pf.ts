// READ-ONLY: list portfolios of one market (pubkey, owner, active legs).
import { Connection, PublicKey } from "@solana/web3.js";
import { parsePortfolioV17 } from "@percolatorct/sdk";
import { fetchMarketPortfolios } from "../../src/cross-cluster/recovery-cranker.ts";
import { SDK_PORTFOLIO_LENS } from "../../src/cross-cluster/market-layout.ts";
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "confirmed");
for (const len of SDK_PORTFOLIO_LENS) {
  const list = await fetchMarketPortfolios(conn, new PublicKey(process.argv[2]), len);
  for (const { pubkey, account } of list) { let p: any; try { p = parsePortfolioV17(account.data); } catch { console.log(pubkey.toBase58(), "undecodable"); continue; }
    console.log(pubkey.toBase58(), "owner", p.owner.toBase58().slice(0, 8), "legs", p.legs.filter((l: any) => l.active).length); }
}
