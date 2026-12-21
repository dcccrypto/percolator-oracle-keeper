/**
 * lean-discover.ts — which markets of a Lean stack should the persistent keeper serve right now?
 *
 *   tsx scripts/lean-discover.ts --stack <public stack manifest json> --out <dir>
 *   env: LEAN_RPC_URL (required), LEAN_RPC_FALLBACKS (comma list), LEAN_DISCOVER_RECENT_DAYS (default 3), LEAN_DISCOVER_MAX (default 25)
 *
 * Writes <dir>/{manifest,relay,rc}.json in the formats `lean-keeper` reads (LEAN_MANIFEST, LEAN_RELAY_FILE, LEAN_RC_FILE) and prints one summary line.
 * Exit 0 = wrote files (or left them unchanged when the served set is the same); 3 = RPC trouble (files untouched); 2 = bad input.
 *
 * A market is served when ALL of: it has a FeedRelay v3 mode-1 cfg (guardian = the stack's protocolOwner) of the stack's relay program; a Launcher
 * MarketRecord (owned by the stack's launcher program, canonical cfg of the stack, record.market == market, record.adapterCfg == the relay cfg) names
 * it, so a stranger's own CreateMarket + InitRelay is never served; the Market is a Core market of the stack's Core + dex, status Active; and either it
 * ACTIVATED (record.verified 1 or 2 when first seen: Activate runs the canonical checks; an un-activated launch carries the creator's own parameters); once admitted (admitted.json in --out) a market stays served even if Unverify later resets record.verified to 0. It is never dropped for age or idleness (it can hold user funds). At most LEAN_DISCOVER_MAX (default 40), ranked by real notional (open interest x mark; LEAN_DISCOVER_DUST_NOTIONAL is the dust floor, default 1000000 quote atoms) so dust markets never push out a market with real open interest; the number cut is logged as ALARM (CRITICAL when a market with real open interest is cut). RC cfgs are served
 * for a served market only when exactly ONE cfg of the pinned RC binds it. Files are written in market-key order (a priority change restarts nothing).
 * Read-only on chain: it only issues getProgramAccounts / getMultipleAccounts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { parseMarket } from "../src/lean/vendor/percolator-cli/lean/index.js";
import { RELAY_CFG_SIZE, RELAY_VERSION, parseRelayCfg } from "../src/lean/vendor/companions/feedrelay.js";
import { DEFAULT_DUST_NOTIONAL, admittedAfter, deployedProgramId, isEligibleRecord, oneCfgPerMarket, selectServedRelays } from "../src/lean/discover.js";
import { maskUrls, normalizeLeanCluster, resolveStackCluster } from "../src/lean/mainnet-guard.ts";
import { GENESIS_HASH } from "../src/rpc-failover.ts";
import { MARKET_RECORD_SIZE, MARKET_RECORD_SIZE_V3, MARKET_RECORD_SIZE_V5, parseMarketRecord } from "../src/lean/vendor/companions/launcher.js";
import { RC_CFG_SIZE, parseRiskCfg } from "../src/lean/vendor/companions/risk.js";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const need = (v: string | undefined, what: string) => { if (!v) { console.error(`${what} is required`); process.exit(2); } return v; };
/** secrets in a url (api-key query, long path token) never reach a log */
const mask = (t: string) => maskUrls(t, normalizeLeanCluster(process.env.LEAN_CLUSTER) === "mainnet"); // mainnet: origin + /*** only

async function main() {
  const stack = JSON.parse(fs.readFileSync(need(arg("--stack"), "--stack"), "utf8"));
  const outDir = need(arg("--out"), "--out");
  const rpc = need(process.env.LEAN_RPC_URL, "LEAN_RPC_URL");
  const maxN = Number(process.env.LEAN_DISCOVER_MAX ?? 40);
  if (!Number.isInteger(maxN) || maxN <= 0) { console.error("LEAN_DISCOVER_MAX must be a positive integer"); process.exit(2); }
  const cluster = resolveStackCluster(stack, process.env); // the manifest and LEAN_CLUSTER agree; mainnet: explicit, complete, with the mainnet genesis hash
  const rcId = deployedProgramId(stack, "risk_controller"); // NOT_DEPLOYED in a release that leaves RiskController out: no RC keeper
  // open interest below this notional (quote atoms) is dust: it ranks behind every market with real open interest when the cap cuts
  const dustRaw = process.env.LEAN_DISCOVER_DUST_NOTIONAL ?? String(DEFAULT_DUST_NOTIONAL);
  if (!/^\d+$/.test(dustRaw)) { console.error("LEAN_DISCOVER_DUST_NOTIONAL must be a non-negative integer (quote atoms)"); process.exit(2); }
  const dustNotional = BigInt(dustRaw);
  const P = new PublicKey(stack.programs.percolator.id), RP = new PublicKey(stack.programs.feed_relay.id), RC = rcId ? new PublicKey(rcId) : null, DEX = new PublicKey(stack.dex), LAUNCHER = new PublicKey(stack.programs.launcher.id);
  const s1 = stack.singletons ?? {};
  const canonicalCfgs = new Set<string>([s1.launcherCfg, s1.launcherCfgDelay300].filter((x: unknown): x is string => typeof x === "string"));
  if (!canonicalCfgs.size) { console.error("the stack manifest names no launcher cfg (singletons.launcherCfg)"); process.exit(2); }
  const owner = stack.protocolOwner ? String(stack.protocolOwner) : "";
  if (!owner) { console.error("the stack manifest names no protocolOwner: refusing (the relay guardian check needs it)"); process.exit(2); }
  const urls = [rpc, ...(process.env.LEAN_RPC_FALLBACKS ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "off")];
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const conn = new Connection(url, "confirmed");
      const g = await conn.getGenesisHash();
      if (cluster === "local" ? false : g !== GENESIS_HASH[cluster]) throw new Error(`an endpoint is not ${cluster}`);
      if (stack.genesisHash && g !== stack.genesisHash) throw new Error("genesis hash differs from the stack manifest");
      const slot = await conn.getSlot("confirmed");
      const relays = (await conn.getProgramAccounts(RP, { commitment: "confirmed", filters: [{ dataSize: RELAY_CFG_SIZE }] }))
        .flatMap((a) => { try { const c = parseRelayCfg(Buffer.from(a.account.data)); return c.version === RELAY_VERSION && c.mode === 1 && c.percolator.equals(P) ? [{ key: a.pubkey, c }] : []; } catch { return []; } });
      const mk = new Map<string, ReturnType<typeof parseMarket>>();
      for (let i = 0; i < relays.length; i += 90) {
        const infos = await conn.getMultipleAccountsInfo(relays.slice(i, i + 90).map((r) => r.c.market), "confirmed");
        infos.forEach((a, k) => { if (a && a.owner.equals(P)) { try { mk.set(relays[i + k].c.market.toBase58(), parseMarket(Buffer.from(a.data))); } catch { /* not a market */ } } });
      }
      // Launcher MarketRecords of the stack's canonical cfgs: the only way a market is served (CreateMarket / InitRelay are permissionless, a record is written by the Launcher alone)
      const admittedFile = path.join(outDir, "admitted.json");
      // admitted.json: absent = first run; present but unreadable / not a string list = REFUSE (exit 3, files and running keepers untouched): reading it as empty would silently drop every admitted market that Unverify reset
      let prevAdmitted: string[] = [];
      if (fs.existsSync(admittedFile)) {
        const a = JSON.parse(fs.readFileSync(admittedFile, "utf8"));
        if (!Array.isArray(a) || !a.every((x) => typeof x === "string")) throw new Error("admitted.json is not a list of market keys: refusing to continue without it");
        prevAdmitted = a;
      }
      const admitted = new Set(prevAdmitted), verifiedNow: string[] = [];
      const recs = new Map<string, { launchSlot: bigint; adapterCfg: string }>();
      for (const size of [MARKET_RECORD_SIZE, MARKET_RECORD_SIZE_V5, MARKET_RECORD_SIZE_V3]) {
        for (const a of await conn.getProgramAccounts(LAUNCHER, { commitment: "confirmed", filters: [{ dataSize: size }] })) {
          try { const r = parseMarketRecord(Buffer.from(a.account.data)); if (canonicalCfgs.has(r.cfg.toBase58()) && r.oracleClass === 1 && isEligibleRecord(r.verified, r.market.toBase58(), admitted)) { if (r.verified === 1 || r.verified === 2) verifiedNow.push(r.market.toBase58()); recs.set(r.market.toBase58(), { launchSlot: r.launchSlot, adapterCfg: r.adapterCfg.toBase58() }); } } catch { /* not a record */ }
        }
      }
      const launched = relays.filter((r) => { const x = recs.get(r.c.market.toBase58()); return !!x && x.adapterCfg === r.key.toBase58() && r.c.guardian.toBase58() === owner; });
      const { served, cut, cutWithOi, cutRealOi } = selectServedRelays(launched.map((r) => ({ ...r, key: r.key, market: r.c.market, launchSlot: recs.get(r.c.market.toBase58())!.launchSlot })), mk, { dex: DEX, max: maxN, dustNotional });
      if (cut > 0) console.error(`ALARM DISCOVER served set capped at ${maxN}: ${cut} eligible market(s) are NOT served and NOT cranked (${cutWithOi} with open interest, ${cutRealOi} above the dust floor); raise LEAN_DISCOVER_MAX`);
      if (cutRealOi > 0) console.error(`ALARM DISCOVER CRITICAL ${cutRealOi} market(s) with real open interest are cut by the cap: no crank, no liquidation for them (raise LEAN_DISCOVER_MAX now)`);
      const servedMarkets = new Set(served.map((r) => r.c.market.toBase58()));
      const rcAll = !RC ? [] : (await conn.getProgramAccounts(RC, { commitment: "confirmed", filters: [{ dataSize: RC_CFG_SIZE }] }))
        .flatMap((a) => { try { const c = parseRiskCfg(Buffer.from(a.account.data)); return c.percolator.equals(P) && c.dex.equals(DEX) && servedMarkets.has(c.market.toBase58()) ? [{ key: a.pubkey, market: c.market }] : []; } catch { return []; } });
      const { picked: rcs, ambiguous } = oneCfgPerMarket(rcAll);
      if (ambiguous.length) console.error(`ALARM DISCOVER ${ambiguous.length} market(s) have several RiskCfgs and get no RC keeper: ${ambiguous.map((m) => m.slice(0, 8)).join(",")}`);
      const nm = (k: PublicKey) => k.toBase58();
      const relayJson = { program: RP.toBase58(), markets: served.map((r) => ({ name: `relay-${nm(r.c.market)}`, symbol: nm(r.c.market).toUpperCase(), cfg: r.key.toBase58(), market: r.c.market.toBase58() })) };
      const rcJson = { program: RC?.toBase58() ?? "", markets: rcs.map((r) => ({ name: `rc-${nm(r.market)}`, cfg: r.key.toBase58() })) };
      if (new Set(relayJson.markets.map((m) => m.name)).size !== relayJson.markets.length) throw new Error("duplicate keeper names");
      if (!relayJson.markets.length) { console.log(`DISCOVER ${new Date().toISOString()} relay cfgs ${relays.length} launcher-bound ${launched.length} served 0 rc 0 (nothing to serve yet)`); }
      const manifest = { cluster, ...(cluster === "local" ? {} : { genesisHash: GENESIS_HASH[cluster] }), percolator: P.toBase58(), dex: DEX.toBase58(), markets: relayJson.markets.length ? { [relayJson.markets[0].symbol]: { market: relayJson.markets[0].market } } : {},
        ...(stack.liquidatorPortfolio ? { liquidator: { portfolios: { shared: stack.liquidatorPortfolio } } } : {}) };
      fs.mkdirSync(outDir, { recursive: true });
      const put = (f: string, o: unknown) => { const s = JSON.stringify(o, null, 1) + "\n", p = path.join(outDir, f); if (!fs.existsSync(p) || fs.readFileSync(p, "utf8") !== s) { fs.writeFileSync(p + ".tmp", s); fs.renameSync(p + ".tmp", p); return true; } return false; };
      // health reads this: a market cut by LEAN_DISCOVER_MAX is NOT cranked, and keepers that are up must not hide that
      fs.writeFileSync(path.join(outDir, "discover-cut.tmp"), `${cut}\n`); fs.renameSync(path.join(outDir, "discover-cut.tmp"), path.join(outDir, "discover-cut"));
      const changed = [put("admitted.json", admittedAfter(prevAdmitted, verifiedNow)), put("relay.json", relayJson), put("rc.json", rcJson), put("manifest.json", manifest)].some(Boolean);
      console.log(`DISCOVER ${new Date().toISOString()} slot ${slot} relay cfgs ${relays.length} launcher-bound ${launched.length} served ${served.length} (cut ${cut}) (oi>0: ${served.filter((r) => { const m = mk.get(r.c.market.toBase58())!; return m.oiLong > 0n || m.oiShort > 0n; }).length}) rc cfgs served ${rcs.length} (ambiguous ${ambiguous.length}) ${changed ? "CHANGED" : "same"}`);
      return;
    } catch (e) { lastErr = e; }
  }
  console.error(`DISCOVER FAILED on all ${urls.length} endpoint(s): ${mask(String((lastErr as Error)?.message ?? lastErr)).slice(0, 200)}`);
  process.exit(3);
}
main().catch((e) => { console.error(`DISCOVER FATAL ${mask(String(e?.message ?? e)).slice(0, 300)}`); process.exit(2); });
