import { Connection, PublicKey } from "@solana/web3.js";
import { parsePortfolioV17 } from "@percolatorct/sdk";
const conn = new Connection(process.env.J12_RPC!, "confirmed");
const ks = process.argv.slice(2).map((s) => new PublicKey(s));
const infos = await conn.getMultipleAccountsInfo(ks);
infos.forEach((i, n) => { let p: any = null; try { p = i && parsePortfolioV17(i.data); } catch (e) { p = String(e).slice(0, 80); }
  console.log(ks[n].toBase58().slice(0, 8), i ? { len: i.data.length, owner: i.owner.toBase58().slice(0, 8), pfOwner: p?.owner?.toBase58?.().slice(0, 8) ?? p, legs: p?.legs?.filter((l: any) => l.active).length, matcher: p?.matcherEnabled } : null); });
