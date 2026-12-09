// READ-ONLY commit-lag probe (J12). One getMultipleAccountsInfoAndContext per sample for every registry market; never signs or sends.
// Usage: node --import tsx/esm scripts/j12/commit-lag-probe.ts <registry.json> <out.jsonl> <seconds> [intervalMs=1000]
// Env J12_RPC (default public devnet). The URL is never printed.
// Per sample and market it writes: readSlot, slotLast (engine clock), target (committed), effective (P_last), mark, markSlot (last push).
// Summarise with scripts/j12/lag-summary.py.
import { Connection, PublicKey } from "@solana/web3.js";
import { appendFileSync, readFileSync } from "node:fs";
import { decodeCommitView } from "../../src/cross-cluster/commit-crank.ts";

const [regPath, out, secs, iv] = process.argv.slice(2);
const reg = JSON.parse(readFileSync(regPath, "utf8"));
const markets: Array<{ marketAddress: string; symbol?: string; label: string }> = reg.markets;
const conn = new Connection(process.env.J12_RPC ?? "https://api.devnet.solana.com", "processed");
const keys = markets.map((m) => new PublicKey(m.marketAddress));
const end = Date.now() + Number(secs) * 1000;
const interval = Number(iv ?? "1000");
let n = 0;
let errs = 0;
while (Date.now() < end) {
  const t0 = Date.now();
  try {
    const r = await conn.getMultipleAccountsInfoAndContext(keys, "processed");
    const rows = r.value.map((info, i) => {
      const v = info ? decodeCommitView(new Uint8Array(info.data)) : null;
      return v
        ? { m: markets[i].symbol ?? markets[i].label, a: markets[i].marketAddress.slice(0, 8), slotLast: String(v.slotLast), target: String(v.target), eff: String(v.effective), mark: String(v.mark), markSlot: String(v.markSlot), maxDt: String(v.maxAccrualDtSlots) }
        : { m: markets[i].symbol ?? markets[i].label, a: markets[i].marketAddress.slice(0, 8), undecodable: true };
    });
    appendFileSync(out, JSON.stringify({ t: t0, slot: r.context.slot, rows }) + "\n");
    n++;
  } catch (e) {
    errs++;
    if (errs % 10 === 1) console.error(`probe error ${errs}: ${String(e).replace(/api-key=[^&\s"]+/gi, "api-key=***").slice(0, 120)}`);
  }
  const wait = interval - (Date.now() - t0);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}
console.log(`samples ${n} errors ${errs}`);
