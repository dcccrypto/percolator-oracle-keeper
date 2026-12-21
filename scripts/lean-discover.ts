/**
 * lean-discover.ts — which markets of a Lean stack should the persistent keeper serve right now?
 *
 *   tsx scripts/lean-discover.ts --stack <public stack manifest json> --out <dir>
 *   env: LEAN_RPC_URL (required), LEAN_RPC_FALLBACKS (comma list), LEAN_DISCOVER_RECENT_DAYS (default 3), LEAN_DISCOVER_MAX (default 25)
 *
 * Writes <dir>/{manifest,relay,rc}.json in the formats `lean-keeper` reads (LEAN_MANIFEST, LEAN_RELAY_FILE, LEAN_RC_FILE) and prints one summary line.
 * Exit 0 = wrote files (or left them unchanged when the served set is the same); 3 = RPC trouble (files untouched); 2 = bad input.
 *
 * A market is served when ALL of: it has a FeedRelay v3 mode-1 cfg of the stack's relay program; the Market is a Core market of the stack's
 * Core + dex, status Active; and either it has open interest or its oracle moved within LEAN_DISCOVER_RECENT_DAYS (a retired test market that
 * nobody touches is dropped instead of being cranked for ever; the keeper's own heartbeat keeps a served market "recent"). RC cfgs are served
 * when they bind a served market. Read-only on chain: it only issues getProgramAccounts / getMultipleAccounts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { parseMarket } from "../src/lean/vendor/percolator-cli/lean/index.js";
import { RELAY_CFG_SIZE, RELAY_VERSION, parseRelayCfg } from "../src/lean/vendor/companions/feedrelay.js";
import { selectServedRelays } from "../src/lean/discover.js";
import { RC_CFG_SIZE, parseRiskCfg } from "../src/lean/vendor/companions/risk.js";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const need = (v: string | undefined, what: string) => { if (!v) { console.error(`${what} is required`); process.exit(2); } return v; };
const SLOTS_PER_DAY = 216_000; // 0.4 s slots

async function main() {
  const stack = JSON.parse(fs.readFileSync(need(arg("--stack"), "--stack"), "utf8"));
  const outDir = need(arg("--out"), "--out");
  const rpc = need(process.env.LEAN_RPC_URL, "LEAN_RPC_URL");
  const days = Number(process.env.LEAN_DISCOVER_RECENT_DAYS ?? 3), maxN = Number(process.env.LEAN_DISCOVER_MAX ?? 25);
  const P = new PublicKey(stack.programs.percolator.id), RP = new PublicKey(stack.programs.feed_relay.id), RC = new PublicKey(stack.programs.risk_controller.id), DEX = new PublicKey(stack.dex);
  const urls = [rpc, ...(process.env.LEAN_RPC_FALLBACKS ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "off")];
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const conn = new Connection(url, "confirmed");
      if (stack.genesisHash && (await conn.getGenesisHash()) !== stack.genesisHash) throw new Error("genesis hash differs from the stack manifest");
      const slot = await conn.getSlot("confirmed");
      const relays = (await conn.getProgramAccounts(RP, { commitment: "confirmed", filters: [{ dataSize: RELAY_CFG_SIZE }] }))
        .flatMap((a) => { try { const c = parseRelayCfg(Buffer.from(a.account.data)); return c.version === RELAY_VERSION && c.mode === 1 && c.percolator.equals(P) ? [{ key: a.pubkey, c }] : []; } catch { return []; } });
      const mk = new Map<string, ReturnType<typeof parseMarket>>();
      for (let i = 0; i < relays.length; i += 90) {
        const infos = await conn.getMultipleAccountsInfo(relays.slice(i, i + 90).map((r) => r.c.market), "confirmed");
        infos.forEach((a, k) => { if (a && a.owner.equals(P)) { try { mk.set(relays[i + k].c.market.toBase58(), parseMarket(Buffer.from(a.data))); } catch { /* not a market */ } } });
      }
      const served = selectServedRelays(relays.map((r) => ({ ...r, key: r.key, market: r.c.market })), mk, { dex: DEX, slot, recentSlots: BigInt(Math.round(days * SLOTS_PER_DAY)), max: maxN });
      const servedMarkets = new Set(served.map((r) => r.c.market.toBase58()));
      const rcs = (await conn.getProgramAccounts(RC, { commitment: "confirmed", filters: [{ dataSize: RC_CFG_SIZE }] }))
        .flatMap((a) => { try { const c = parseRiskCfg(Buffer.from(a.account.data)); return c.percolator.equals(P) && c.dex.equals(DEX) && servedMarkets.has(c.market.toBase58()) ? [{ key: a.pubkey, c }] : []; } catch { return []; } });
      const nm = (k: PublicKey) => `m${k.toBase58().slice(0, 6)}`;
      const relayJson = { program: RP.toBase58(), markets: served.map((r) => ({ name: `relay-${nm(r.c.market)}`, symbol: nm(r.c.market).toUpperCase(), cfg: r.key.toBase58(), market: r.c.market.toBase58() })) };
      const rcJson = { program: RC.toBase58(), markets: rcs.map((r) => ({ name: `rc-${nm(r.c.market)}`, cfg: r.key.toBase58() })) };
      if (!relayJson.markets.length) { console.log(`DISCOVER ${new Date().toISOString()} relay cfgs ${relays.length} served 0 rc 0 (nothing to serve yet)`); }
      const manifest = { cluster: stack.network ?? "devnet", percolator: P.toBase58(), dex: DEX.toBase58(), markets: relayJson.markets.length ? { [relayJson.markets[0].symbol]: { market: relayJson.markets[0].market } } : {},
        ...(stack.liquidatorPortfolio ? { liquidator: { portfolios: { shared: stack.liquidatorPortfolio } } } : {}) };
      fs.mkdirSync(outDir, { recursive: true });
      const put = (f: string, o: unknown) => { const s = JSON.stringify(o, null, 1) + "\n", p = path.join(outDir, f); if (!fs.existsSync(p) || fs.readFileSync(p, "utf8") !== s) { fs.writeFileSync(p + ".tmp", s); fs.renameSync(p + ".tmp", p); return true; } return false; };
      const changed = [put("relay.json", relayJson), put("rc.json", rcJson), put("manifest.json", manifest)].some(Boolean);
      console.log(`DISCOVER ${new Date().toISOString()} slot ${slot} relay cfgs ${relays.length} served ${served.length} (oi>0: ${served.filter((r) => { const m = mk.get(r.c.market.toBase58())!; return m.oiLong > 0n || m.oiShort > 0n; }).length}) rc cfgs served ${rcs.length} ${changed ? "CHANGED" : "same"}`);
      return;
    } catch (e) { lastErr = e; }
  }
  console.error(`DISCOVER FAILED on all ${urls.length} endpoint(s): ${String((lastErr as Error)?.message ?? lastErr).slice(0, 200)}`);
  process.exit(3);
}
main().catch((e) => { console.error(`DISCOVER FATAL ${String(e?.message ?? e).slice(0, 300)}`); process.exit(2); });
