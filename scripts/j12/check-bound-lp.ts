// J12 r3, READ-ONLY: for each registry market, the bound vault LP as the wrapper reads it (AssetVaultLpV18 record) vs the
// vault_lp_state LP the keeper uses. They must be equal wherever a vault LP is bound, or the keeper drops the LP tail.
import { Connection, PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { loadV22Market } from "../../src/cross-cluster/v22/market.ts";
import { WRAPPER_PROGRAM_ID } from "../../src/program-ids.ts";
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "confirmed");
const reg = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const m of reg.markets) {
  const r: any = await loadV22Market(conn, { marketAddress: m.marketAddress, label: m.label } as any, WRAPPER_PROGRAM_ID);
  if (!r.ok) { console.log(m.symbol, "not loaded", r.reason ?? ""); continue; }
  const c = r.ctx;
  console.log(m.symbol, "registryBound", c.bound, "stateLp", c.lpPortfolio?.toBase58() ?? null, "wrapperLp", c.wrapperBoundLp?.toBase58() ?? null, "equal", !!(c.lpPortfolio && c.wrapperBoundLp && c.lpPortfolio.equals(c.wrapperBoundLp)));
}
