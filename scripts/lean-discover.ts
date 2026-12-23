/**
 * lean-discover.ts — which markets of a Lean stack should the persistent keeper serve right now?
 *
 *   tsx scripts/lean-discover.ts --stack <public stack manifest json> --out <dir>
 *   env: LEAN_RPC_URL (required), LEAN_RPC_FALLBACKS (comma list), LEAN_DISCOVER_RECENT_DAYS (default 3), LEAN_DISCOVER_MAX (default 40)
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
import { DEFAULT_DUST_NOTIONAL, admittedAfter, deployedProgramId, isEligibleRecord, isServableMarket, isServedRelayCfg, mergeFastEntries, oneCfgPerMarket, recordBindsRelay, relayEntry, selectServedRelays, type FastEntry } from "../src/lean/discover.js";
import { parseCoreRules } from "../src/lean/config.ts";
import { putJson, withDirLock } from "../src/lean/runlock.ts";
import { emptyRankOf, readUserCandidates, selectUserMarkets, servicePins, userFile, type UserEntry, type UserPins, type UserRecord } from "../src/lean/user-market.ts";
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
  let coreRules; try { coreRules = parseCoreRules(stack.coreRules); } catch (e) { console.error((e as Error).message); process.exit(2); } // the liquidator's health test, passed on to the keepers
  const rcId = deployedProgramId(stack, "risk_controller"); // NOT_DEPLOYED in a release that leaves RiskController out: no RC keeper
  // open interest below this notional (quote atoms) is dust: it ranks behind every market with real open interest when the cap cuts
  const dustRaw = process.env.LEAN_DISCOVER_DUST_NOTIONAL ?? String(DEFAULT_DUST_NOTIONAL);
  if (!/^\d+$/.test(dustRaw)) { console.error("LEAN_DISCOVER_DUST_NOTIONAL must be a non-negative integer (quote atoms)"); process.exit(2); }
  const dustNotional = BigInt(dustRaw);
  const pins = servicePins(stack, process.env); // set in a LEAN_SERVICE_SET=user instance (user markets only), null in the relay instance (no user market at all)
  const userMax = Number(process.env.LEAN_USER_MARKETS_MAX ?? 200);
  if (pins && (!Number.isInteger(userMax) || userMax <= 0)) { console.error("LEAN_USER_MARKETS_MAX must be a positive integer"); process.exit(2); }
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
      const relays = pins ? [] : (await conn.getProgramAccounts(RP, { commitment: "confirmed", filters: [{ dataSize: RELAY_CFG_SIZE }] }))
        .flatMap((a) => { try { const c = parseRelayCfg(Buffer.from(a.account.data)); return isServedRelayCfg(c, P, RELAY_VERSION) ? [{ key: a.pubkey, c }] : []; } catch { return []; } });
      const mk = new Map<string, ReturnType<typeof parseMarket>>();
      for (let i = 0; i < relays.length; i += 90) {
        const infos = await conn.getMultipleAccountsInfo(relays.slice(i, i + 90).map((r) => r.c.market), "confirmed");
        infos.forEach((a, k) => { if (a && a.owner.equals(P)) { try { mk.set(relays[i + k].c.market.toBase58(), parseMarket(Buffer.from(a.data))); } catch { /* not a market */ } } });
      }
      // Launcher MarketRecords of the stack's canonical cfgs: the only way a market is served (CreateMarket / InitRelay are permissionless, a record is written by the Launcher alone)
      // ALL class-1 records of the canonical cfgs are read here with their `verified` byte; admission (sticky, admitted.json) is applied LATER, under the run lock, from a fresh read of
      // admitted.json: the new-market fast path (scripts/lean-fastpath.ts) may have admitted a market while this pass was running, and this pass must neither lose nor overwrite that.
      const admittedFile = path.join(outDir, "admitted.json");
      // admitted.json: absent = first run; present but unreadable / not a string list = REFUSE (exit 3, files and running keepers untouched): reading it as empty would silently drop every admitted market that Unverify reset
      const readAdmitted = (): string[] => {
        if (!fs.existsSync(admittedFile)) return [];
        const a = JSON.parse(fs.readFileSync(admittedFile, "utf8"));
        if (!Array.isArray(a) || !a.every((x) => typeof x === "string")) throw new Error("admitted.json is not a list of market keys: refusing to continue without it");
        return a;
      };
      /** the user markets served now (adapter.json of the same pins) */
      const servedUsers = (p: UserPins): UserEntry[] => { try { const f = JSON.parse(fs.readFileSync(path.join(outDir, "adapter.json"), "utf8")); return f.program === p.oracleAdapter.toBase58() && f.set === p.set.toBase58() && f.pushfeed === p.pushfeed.toBase58() && Array.isArray(f.markets) ? f.markets as UserEntry[] : []; } catch { return []; } };
      readAdmitted(); // refuse early (before the RPC scans) when it is unusable
      const recs = new Map<string, { launchSlot: bigint; adapterCfg: string; verified: number }>();
      const userRecs: UserRecord[] = [];
      for (const size of [MARKET_RECORD_SIZE, MARKET_RECORD_SIZE_V5, MARKET_RECORD_SIZE_V3]) {
        for (const a of await conn.getProgramAccounts(LAUNCHER, { commitment: "confirmed", filters: [{ dataSize: size }] })) {
          try { const r = parseMarketRecord(Buffer.from(a.account.data)); if (pins) { if (canonicalCfgs.has(r.cfg.toBase58()) && r.oracleClass === 0) userRecs.push(r); }
          else if (canonicalCfgs.has(r.cfg.toBase58()) && r.oracleClass === 1) {
            // one market, two records (a stranger can hold a second, un-activated one): an ACTIVATED record is never displaced by an un-activated one (the pre-fast-path code only kept activated or admitted records)
            const m = r.market.toBase58(), prev = recs.get(m), act = (v: number) => v === 1 || v === 2;
            if (!(prev && act(prev.verified) && !act(r.verified))) recs.set(m, { launchSlot: r.launchSlot, adapterCfg: r.adapterCfg.toBase58(), verified: r.verified });
          } } catch { /* not a record */ }
        }
      }
      const launchedAll = relays.filter((r) => { const x = recs.get(r.c.market.toBase58()); return !!x && recordBindsRelay({ market: r.c.market, adapterCfg: x.adapterCfg }, r.key, r.c, owner); });
      const userSeen = pins ? await readUserCandidates((keys) => conn.getMultipleAccountsInfo(keys, "confirmed"), userRecs, pins, new Set(servedUsers(pins).map((e) => e.market))) : [];
      // RC cfgs of this Core + dex (the served subset is picked after the selection)
      const rcAll = !RC ? [] : (await conn.getProgramAccounts(RC, { commitment: "confirmed", filters: [{ dataSize: RC_CFG_SIZE }] }))
        .flatMap((a) => { try { const c = parseRiskCfg(Buffer.from(a.account.data)); return c.percolator.equals(P) && c.dex.equals(DEX) ? [{ key: a.pubkey, market: c.market }] : []; } catch { return []; } });
      const nm = (k: PublicKey) => k.toBase58();
      fs.mkdirSync(outDir, { recursive: true });
      const put = (f: string, o: unknown) => putJson(path.join(outDir, f), o);
      // ---- the short critical section (files only, no RPC): fresh admitted.json + fast.json, selection, merge, write
      const done = await withDirLock(path.join(outDir, "relay.lock"), () => {
        const prevAdmitted = readAdmitted(), admitted = new Set(prevAdmitted);
        const verifiedNow = [...recs.entries()].filter(([, v]) => v.verified === 1 || v.verified === 2).map(([m]) => m);
        const launched = launchedAll.filter((r) => isEligibleRecord(recs.get(r.c.market.toBase58())!.verified, r.c.market.toBase58(), admitted));
        const { served, cut, cutWithOi, cutRealOi } = selectServedRelays(launched.map((r) => ({ ...r, key: r.key, market: r.c.market, launchSlot: recs.get(r.c.market.toBase58())!.launchSlot })), mk, { dex: DEX, max: maxN, dustNotional });
        if (cut > 0) console.error(`ALARM DISCOVER served set capped at ${maxN}: ${cut} eligible market(s) are NOT served and NOT cranked (${cutWithOi} with open interest, ${cutRealOi} above the dust floor); raise LEAN_DISCOVER_MAX`);
        if (cutRealOi > 0) console.error(`ALARM DISCOVER CRITICAL ${cutRealOi} market(s) with real open interest are cut by the cap: no crank, no liquidation for them (raise LEAN_DISCOVER_MAX now)`);
        // user markets: same ranking (real OI, any OI, then emptyRankOf), their own cap, so neither kind can push the other out
        const okUsers = new Map(userSeen.flatMap((c) => (c.state === "ok" ? [[c.entry.market, c] as const] : [])));
        const emptyRank = emptyRankOf([...okUsers].map(([market, c]) => ({ market, feed: c.entry.feed, launchSlot: c.record.launchSlot })), new Set(rcAll.map((c) => c.market.toBase58())));
        const userSel = pins ? selectServedRelays([...okUsers.values()].map((c) => ({ key: c.record.adapterCfg, market: c.record.market, launchSlot: c.record.launchSlot, entry: c.entry })), new Map([...okUsers].map(([m, c]) => [m, c.market])), { dex: DEX, max: userMax, dustNotional, emptyRank: (r) => emptyRank.get(r.market.toBase58()) ?? 0 }) : null;
        let userEntries: UserEntry[] = [], userFastKept = 0, userCut = 0;
        if (pins && userSel) {
          // a served market whose accounts this node did not show keeps its place for a while (it can hold user funds): a refusal is what drops one, not a lagging read
          // matched on [market, adapter cfg]: a stranger's second record for the same market neither holds nor excludes the served one
          const pair = (market: string, cfg: string) => `${market}:${cfg}`;
          const seenAs = (state: "wait" | "refused") => new Set(userSeen.flatMap((c) => (c.state === state ? [pair(c.record.market.toBase58(), c.record.adapterCfg.toBase58())] : [])));
          const unread = seenAs("wait"), no = seenAs("refused");
          const before = servedUsers(pins);
          const fast = (() => { try { const f = JSON.parse(fs.readFileSync(path.join(outDir, "fast-user.json"), "utf8")); return Array.isArray(f?.markets) ? f.markets as (UserEntry & { atMs: number })[] : []; } catch { return []; } })();
          // a market the fast path admitted is missed like a served one: closed at once, it must not come back with every pass while its entry is fresh
          const kept = new Map([...fast.filter((f) => !!f && typeof f.market === "string"), ...before].map((e) => [e.market, { name: e.name, cfg: e.cfg, market: e.market, feed: e.feed }]));
          const sinceFile = path.join(outDir, "user-missing.json");
          const since = (() => { try { const f = JSON.parse(fs.readFileSync(sinceFile, "utf8")); return Object.fromEntries(Object.entries(f?.since ?? {}).filter((x): x is [string, number] => typeof x[1] === "number" && x[1] <= Date.now())); } catch { return {}; } })();
          const sel = selectUserMarkets({ ranked: userSel.ranked.map((x) => x.r.entry), withOi: userSel.ranked.filter((x) => x.hasOi).length, missing: [...kept.values()].filter((e) => unread.has(pair(e.market, e.cfg)) && !okUsers.has(e.market)),
            seen: userSeen.filter((c) => c.state !== "wait" || c.shown).length, since, nowMs: Date.now(), max: userMax });
          put("user-missing.json", { since: sel.since });
          if (sel.closed.length) console.log(`DISCOVER ${sel.closed.length} user market(s) are gone from the chain and no longer served: ${sel.closed.slice(0, 5).map((e) => e.market.slice(0, 8)).join(",")}`);
          const ranked = sel.markets, inSet = new Set(ranked.map((e) => e.market)), out = userSel.ranked.filter((x) => !inSet.has(x.r.entry.market)), real = out.filter((x) => x.real).length;
          userCut = out.length + sel.held.filter((e) => !inSet.has(e.market)).length;
          if (userCut > 0) console.error(`ALARM DISCOVER user markets capped at ${userMax}: ${userCut} eligible market(s) are NOT served and NOT cranked (${out.filter((x) => x.hasOi).length} with open interest, ${real} above the dust floor); raise LEAN_USER_MARKETS_MAX`);
          if (real > 0) console.error(`ALARM DISCOVER CRITICAL ${real} user market(s) with real open interest are cut by the cap: no crank, no liquidation for them (raise LEAN_USER_MARKETS_MAX now)`);
          const refused = new Set([...fast.filter((f) => no.has(pair(f.market, f.cfg))).map((f) => f.market), ...sel.closed.map((e) => e.market)]);
          userEntries = mergeFastEntries<UserEntry>(ranked, fast, { nowMs: Date.now(), keepMs: Number(process.env.LEAN_FASTPATH_KEEP_MS ?? 15 * 60_000), excluded: refused, max: userMax, row: (f) => ({ name: f.name, cfg: f.cfg, market: f.market, feed: f.feed }) });
          userFastKept = userEntries.length - ranked.length;
        }
        const servedMarkets = new Set([...served.map((r) => r.c.market.toBase58()), ...userEntries.map((e) => e.market)]);
        const { picked: rcs, ambiguous } = oneCfgPerMarket(rcAll.filter((c) => servedMarkets.has(c.market.toBase58())));
        if (ambiguous.length) console.error(`ALARM DISCOVER ${ambiguous.length} market(s) have several RiskCfgs and get no RC keeper: ${ambiguous.map((m) => m.slice(0, 8)).join(",")}`);
        // markets the fast path admitted since this pass took its snapshot stay served (see mergeFastEntries); one this pass saw as not Active / on another dex is excluded
        const fastEntries = (() => { try { const f = JSON.parse(fs.readFileSync(path.join(outDir, "fast.json"), "utf8")); return Array.isArray(f?.markets) ? f.markets as FastEntry[] : []; } catch { return []; } })();
        const excluded = new Set(fastEntries.filter((f) => { const m = mk.get(f.market); return !!m && !isServableMarket(m, DEX); }).map((f) => f.market));
        const baseEntries = served.map((r) => relayEntry(r.c.market, r.key));
        const entries = mergeFastEntries(baseEntries, fastEntries, { nowMs: Date.now(), keepMs: Number(process.env.LEAN_FASTPATH_KEEP_MS ?? 15 * 60_000), excluded, max: maxN });
        const fastKept = entries.length - baseEntries.length;
        const relayJson = { program: RP.toBase58(), markets: entries };
        const rcJson = { program: RC?.toBase58() ?? "", markets: rcs.map((r) => ({ name: `rc-${nm(r.market)}`, cfg: r.key.toBase58() })) };
        if (new Set(relayJson.markets.map((m) => m.name)).size !== relayJson.markets.length) throw new Error("duplicate keeper names");
        const first = relayJson.markets[0] ?? (userEntries[0] ? { symbol: userEntries[0].market.toUpperCase(), market: userEntries[0].market } : undefined);
        const manifest = { cluster, ...(cluster === "local" ? {} : { genesisHash: GENESIS_HASH[cluster] }), percolator: P.toBase58(), dex: DEX.toBase58(), ...(stack.coreRules === undefined ? {} : { coreRules }), markets: first ? { [first.symbol]: { market: first.market } } : {},
          ...(stack.liquidatorPortfolio ? { liquidator: { portfolios: { shared: stack.liquidatorPortfolio } } } : {}) };
        // health reads this: a market cut by LEAN_DISCOVER_MAX is NOT cranked, and keepers that are up must not hide that
        fs.writeFileSync(path.join(outDir, "discover-cut.tmp"), `${cut + userCut}\n`); fs.renameSync(path.join(outDir, "discover-cut.tmp"), path.join(outDir, "discover-cut"));
        const userChanged = pins ? put("adapter.json", userFile(pins, userEntries)) : false;
        const changed = [userChanged, put("admitted.json", admittedAfter(prevAdmitted, verifiedNow)), put("relay.json", relayJson), put("rc.json", rcJson), put("manifest.json", manifest)].some(Boolean);
        return { served, cut, rcs, ambiguous, changed, fastKept, nServed: entries.length + userEntries.length, user: pins ? { n: userEntries.length, cut: userCut, fastKept: userFastKept } : null };
      });
      if (!done.nServed) { console.log(`DISCOVER ${new Date().toISOString()} relay cfgs ${relays.length} launcher-bound ${launchedAll.length} served 0 rc 0 (nothing to serve yet)`); }
      console.log(`DISCOVER ${new Date().toISOString()} slot ${slot} relay cfgs ${relays.length} launcher-bound ${launchedAll.length} served ${done.served.length} (cut ${done.cut}) (oi>0: ${done.served.filter((r) => { const m = mk.get(r.c.market.toBase58())!; return m.oiLong > 0n || m.oiShort > 0n; }).length}) rc cfgs served ${done.rcs.length} (ambiguous ${done.ambiguous.length}) ${done.fastKept ? `fast-admitted kept ${done.fastKept} ` : ""}${done.user ? `user markets ${done.user.n} (cut ${done.user.cut}${done.user.fastKept ? `, fast-admitted kept ${done.user.fastKept}` : ""}) ` : ""}${done.changed ? "CHANGED" : "same"}`);
      return;
    } catch (e) { lastErr = e; }
  }
  console.error(`DISCOVER FAILED on all ${urls.length} endpoint(s): ${mask(String((lastErr as Error)?.message ?? lastErr)).slice(0, 200)}`);
  process.exit(3);
}
main().catch((e) => { console.error(`DISCOVER FATAL ${mask(String(e?.message ?? e)).slice(0, 300)}`); process.exit(2); });
