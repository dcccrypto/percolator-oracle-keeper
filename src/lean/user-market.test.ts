/** user-token markets: the admission rules, the fast path, the full discover pass (a real process) and the keeper's market set */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { checkUserMarket, parseUserFeed, readUserCandidates, userEntry, userFile, servicePins, userPins, type UserMarketInput } from "./user-market.ts";
import { MktOff } from "./vendor/percolator-cli/lean/constants.js";
import { FastPath } from "./fastpath.ts";
import { relayEntry } from "./discover.ts";
import { loadLeanConfig } from "./config.ts";
import { LeanKeeper } from "./keeper.ts";
import { reloadRefusal } from "./reload.ts";
import { parseAdapterConfig, parseMarket, deriveOracleAuth } from "./vendor/percolator-cli/lean/index.js";
import { RC_CFG_SIZE } from "./vendor/companions/risk.js";
import { FakeChain, adapterBytes, coreMarketBytes, feedBytes, key, launchUser, newIds, recordBytes, serveRpc, userIds, userStack } from "./fastpath-test-helpers.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "user-market-"));
const read = (d: string, f: string) => fs.readFileSync(path.join(d, f), "utf8");
const has = (d: string, f: string) => fs.existsSync(path.join(d, f));

function good() {
  const p = userIds(newIds()), cfg = key(), market = key(), feed = key();
  const input = (): UserMarketInput => ({
    record: { cfg: p.cfgs[0], market, adapterCfg: cfg, oracleClass: 0 },
    adapter: parseAdapterConfig(adapterBytes(p, { cfg, market, feed })), adapterOwner: p.oracleAdapter,
    market: parseMarket(coreMarketBytes({ dex: p.dex, oracleAuth: deriveOracleAuth(p.oracleAdapter, cfg)[0], mark: 1_000_000n, maxStaleness: 1_500n })),
    feed: parseUserFeed(feedBytes({ set: p.set })), feedOwner: p.pushfeed,
  });
  return { p, input };
}

test("checkUserMarket: a market inside the limits is served, also at every limit and with a paused feed", () => {
  const { p, input } = good();
  assert.deepEqual(checkUserMarket(input(), p), { ok: true });
  const edge = input();
  Object.assign(edge.adapter, { maxConfBps: 200n, ewmaAlphaBps: 7_500n, ewmaMaxDevBps: 1_000n, maxFeedAge: 150n });
  Object.assign(edge.market, { maxStaleness: 316n, maxMoveBps: 100n });
  Object.assign(edge.market, { imBps: 1_000n, mmBps: 500n, markPrice: 1_100_000n });
  edge.feed!.paused = true; // temporary: the cranker waits, the market stays served
  assert.deepEqual(checkUserMarket(edge, p), { ok: true });
});

test("checkUserMarket: the rules about the first mark are for admission only; a served market keeps its keeper after a real move, but not outside the other limits", () => {
  const { p, input } = good(), x = input();
  x.market.markPrice = 3_000_000n;
  assert.equal(checkUserMarket(x, p).ok, false);
  assert.deepEqual(checkUserMarket(x, p, true), { ok: true });
  // with positions in it a market is never refused for its mark or a paused feed: its traders need the cranks and the liquidations
  for (const side of ["oiLong", "oiShort"] as const) { const y = input(); y.market.markPrice = 3_000_000n; y.market[side] = 1n; assert.deepEqual(checkUserMarket(y, p), { ok: true }); y.feed!.price = 0n; assert.deepEqual(checkUserMarket(y, p), { ok: true }); }
  x.market.imBps = 7n;
  assert.equal(checkUserMarket(x, p, true).ok, false);
});

const refusals: [string, (x: UserMarketInput) => void, RegExp][] = [
  ["record cfg", (x) => { x.record.cfg = key(); }, /non-canonical/],
  ["record class", (x) => { x.record.oracleClass = 1; }, /class 1/],
  ["adapter owner", (x) => { x.adapterOwner = key(); }, /not owned by the oracle adapter/],
  ["adapter Core", (x) => { x.adapter.percolator = key(); }, /another Core/],
  ["adapter market", (x) => { x.adapter.market = key(); }, /another market/],
  ["adapter bump", (x) => { x.adapter.pdaBump ^= 1; }, /bump/],
  ["feedType", (x) => { x.adapter.feedType = 1; }, /feed type 1/],
  ["quote leg", (x) => { x.adapter.hasQuote = true; }, /two-leg/],
  ["hybrid", (x) => { x.adapter.hybridAfterHours = true; }, /hybrid/],
  ["adapter feedOwner", (x) => { x.adapter.feedOwner = key(); }, /PushFeed program/],
  ["feed account owner", (x) => { x.feedOwner = key(); }, /PushFeed program/],
  ["feed shape", (x) => { x.feed = null; }, /not a PushFeed feed/],
  ["feed set", (x) => { x.feed!.set = key(); }, /pusher set/],
  ["maxFeedAge", (x) => { x.adapter.maxFeedAge = 151n; }, /maxFeedAge/],
  ["maxConfBps", (x) => { x.adapter.maxConfBps = 201n; }, /maxConfBps/],
  ["maxFeedAge low", (x) => { x.adapter.maxFeedAge = 49n; }, /not posted that often/],
  ["maxConfBps low", (x) => { x.adapter.maxConfBps = 49n; }, /normal prices would be refused/],
  ["initial margin", (x) => { x.market.imBps = 999n; }, /margins 999/],
  ["maintenance margin", (x) => { x.market.mmBps = 499n; }, /margins 2000\/499/],
  ["mark far above the feed", (x) => { x.market.markPrice = 1_100_001n; }, /from the feed/],
  ["mark far below the feed", (x) => { x.market.markPrice = 899_999n; }, /from the feed/],
  ["feed without a price", (x) => { x.feed!.price = 0n; }, /no price yet/],
  ["mark too small to move", (x) => { x.feed!.price = x.market.markPrice = 199n; }, /too small to move/],
  ["funding", (x) => { x.adapter.fundingBpsPerStep = 1n; }, /funding/],
  ["alpha low", (x) => { x.adapter.ewmaAlphaBps = 4_999n; }, /alpha/],
  ["alpha high", (x) => { x.adapter.ewmaAlphaBps = 10_001n; }, /alpha/],
  ["alpha without smoothing", (x) => { x.adapter.ewmaAlphaBps = 7_501n; }, /alpha/],
  ["maxDev too wide", (x) => { x.adapter.ewmaMaxDevBps = 1_001n; }, /maxDev 1001 above/],
  ["alpha x maxDev", (x) => { x.adapter.ewmaMaxDevBps = 39n; }, /below the market's move cap/],
  ["maxMove high", (x) => { x.market.maxMoveBps = 101n; }, /maxMoveBps/],
  ["maxMove too slow", (x) => { x.market.maxMoveBps = 49n; }, /maxMoveBps/],
  ["maxMove zero", (x) => { x.market.maxMoveBps = 0n; }, /maxMoveBps/],
  ["staleness low", (x) => { x.market.maxStaleness = 315n; }, /maxStaleness/],
  ["staleness high", (x) => { x.market.maxStaleness = 1_501n; }, /maxStaleness/],
  ["oracleAuth", (x) => { x.market.oracleAuth = key(); }, /oracleAuth/],
  ["dex", (x) => { x.market.dex = key(); }, /another dex/],
  ["status", (x) => { x.market.statusName = "WindDown"; }, /WindDown/],
];
for (const [what, mutate, why] of refusals) test(`checkUserMarket refuses: ${what}`, () => {
  const { p, input } = good(), x = input();
  mutate(x);
  const r = checkUserMarket(x, p);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, why);
});

test("userPins: absent = off; present but malformed = throw", () => {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids);
  assert.equal(userPins(chain.stackManifest()), null);
  assert.equal(userPins(chain.stackManifest(userStack(chain, p)))!.set.toBase58(), p.set.toBase58());
  assert.throws(() => userPins(chain.stackManifest({ userFeeds: { program: p.pushfeed.toBase58() }, programs: userStack(chain, p).programs })), /userFeeds\.set/);
});

function fast(o: { userMax?: number; off?: boolean; max?: number } = {}) {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids), dir = tmp(), logs: string[] = [];
  const relay = chain.launch({ verified: 2 });
  const relayJson = JSON.stringify({ program: ids.relayProgram.toBase58(), markets: [relayEntry(relay.market, relay.relay)] });
  fs.writeFileSync(path.join(dir, "relay.json"), relayJson);
  if (!o.off) fs.writeFileSync(path.join(dir, "adapter.json"), JSON.stringify(userFile(p, [])));
  let now = 1_000_000;
  const fp = new FastPath({ conn: chain, outDir: dir, log: (l) => logs.push(l), now: () => now, rescanEveryMs: 0,
    stack: { percolator: ids.percolator, relayProgram: ids.relayProgram, dex: ids.dex, launcher: ids.launcher, cfgs: [ids.cfg, ids.cfg2], protocolOwner: ids.owner.toBase58(), max: o.max ?? 40, ...(o.off ? {} : { user: { pins: p, max: o.userMax ?? 200 } }) } });
  const users = () => (has(dir, "adapter.json") ? JSON.parse(read(dir, "adapter.json")).markets : []);
  return { ids, chain, p, dir, logs, fp, relayJson, users, tick: () => { now += 2_000; return fp.tick(); } };
}

test("fast path: a class-0 record waits until its adapter exists, then is in adapter.json on the next poll; relay.json is untouched", async () => {
  const f = fast(); await f.tick();
  const u = launchUser(f.chain, f.p);
  assert.deepEqual((await f.tick()).admitted, []);
  assert.equal((await f.tick()).pending, 1, "launch transaction 2 has not landed: pending, not dropped");
  u.adapter();
  assert.deepEqual((await f.tick()).admitted, [u.market.toBase58()]);
  assert.deepEqual(f.users(), [{ name: `user-${u.market.toBase58()}`, cfg: u.cfg.toBase58(), market: u.market.toBase58(), feed: u.feed.toBase58() }]);
  assert.equal(read(f.dir, "relay.json"), f.relayJson);
  assert.equal(f.fp.pendingCount(), 0);
});

test("fast path: a market outside the limits is refused with its reason and not retried", async () => {
  const f = fast(); await f.tick();
  const u = launchUser(f.chain, f.p); u.adapter({ maxFeedAge: 1_000n });
  const r = await f.tick();
  assert.deepEqual([r.admitted, r.pending], [[], 0]);
  assert.ok(f.logs.some((l) => /not served: maxFeedAge/.test(l)));
});

test("fast path: user and relay markets have their own caps and never displace each other", async () => {
  const f = fast({ userMax: 1, max: 1 }); await f.tick();
  const a = launchUser(f.chain, f.p); a.adapter();
  assert.deepEqual((await f.tick()).admitted, [a.market.toBase58()], "relay set is full (max 1), the user market still gets in");
  const b = launchUser(f.chain, f.p); b.adapter();
  assert.deepEqual((await f.tick()).skippedAtCap, [b.market.toBase58()]);
  assert.equal(read(f.dir, "relay.json"), f.relayJson);
});

test("fast path, feature off: a class-0 record is ignored, no adapter.json, relay.json byte-identical", async () => {
  const f = fast({ off: true }); await f.tick();
  launchUser(f.chain, f.p).adapter();
  const r = await f.tick();
  assert.deepEqual([r.admitted, r.pending], [[], 0]);
  assert.equal(has(f.dir, "adapter.json"), false);
  assert.equal(read(f.dir, "relay.json"), f.relayJson);
});

async function pass(chain: FakeChain, run: string, extra: Record<string, unknown>, env: Record<string, string> = {}) {
  const srv = await serveRpc(chain), stack = path.join(tmp(), "stack.json");
  fs.writeFileSync(stack, JSON.stringify(chain.stackManifest({ network: "devnet", genesisHash: GENESIS_HASH.devnet, ...extra })));
  const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/lean-discover.ts", "--stack", stack, "--out", run],
    { cwd: ROOT, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LEAN_CLUSTER: "devnet", LEAN_RPC_URL: srv.url, LEAN_RPC_FALLBACKS: "off", LEAN_SERVICE_SET: "user", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout!.on("data", (x) => (out += x)); child.stderr!.on("data", (x) => (out += x));
  const code = await new Promise<number | null>((res) => child.on("exit", res));
  await srv.close();
  assert.equal(code, 0, out);
  return out;
}

test("full pass: a user instance serves user markets and their RiskCfgs only, a relay instance relay markets only, byte-identical with and without user markets", { timeout: 90_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids), dirs = { user: tmp(), relay: tmp() }, relayEnv = { LEAN_SERVICE_SET: "relay" };
  const relayMarket = chain.launch({ verified: 2 }).market, rcOf = (market: { toBuffer(): Buffer }) => { const k = key(), rc = Buffer.alloc(RC_CFG_SIZE); rc.writeUInt32LE(0x43524c50, 0); ids.percolator.toBuffer().copy(rc, 8); ids.dex.toBuffer().copy(rc, 40); market.toBuffer().copy(rc, 72); chain.set(k, ids.riskProgram, rc); return k.toBase58(); };
  const on = userStack(chain, p), programs = { ...on.programs, risk_controller: { id: ids.riskProgram.toBase58() } }, files = ["relay.json", "rc.json", "manifest.json", "admitted.json", "discover-cut"], rcRelay = rcOf(relayMarket), rcs = (d: string) => JSON.parse(read(d, "rc.json")).markets.map((m: { cfg: string }) => m.cfg);
  await pass(chain, dirs.relay, { programs }, relayEnv); const before = files.map((f) => read(dirs.relay, f));
  const u = launchUser(chain, p); u.adapter();
  const bad = launchUser(chain, p); bad.adapter({ funding: 5n });
  const rcUser = rcOf(u.market);
  await pass(chain, dirs.user, { ...on, programs });
  assert.deepEqual(JSON.parse(read(dirs.user, "adapter.json")), { program: p.oracleAdapter.toBase58(), pushfeed: p.pushfeed.toBase58(), set: p.set.toBase58(),
    markets: [{ name: `user-${u.market.toBase58()}`, cfg: u.cfg.toBase58(), market: u.market.toBase58(), feed: u.feed.toBase58() }] });
  assert.deepEqual([JSON.parse(read(dirs.user, "relay.json")).markets, rcs(dirs.user)], [[], [rcUser]]);
  await pass(chain, dirs.relay, { ...on, programs }, relayEnv);
  assert.deepEqual(files.map((f) => read(dirs.relay, f)), before); assert.deepEqual([rcs(dirs.relay), has(dirs.relay, "adapter.json")], [[rcRelay], false]);
  assert.throws(() => servicePins({ programs }, { LEAN_SERVICE_SET: "user" }), /needs userFeeds/); assert.throws(() => servicePins(on, { LEAN_SERVICE_SET: "usr" }), /relay \| user/); assert.equal(servicePins(on, {}), null);
});

test("full pass: the user cap keeps real open interest first, then the newest; a user market alone is enough for a manifest", { timeout: 90_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids), run = tmp();
  const oi = launchUser(chain, p, { oiLong: 5_000_000n }); oi.adapter();
  chain.slot += 10;
  const old = launchUser(chain, p); old.adapter();
  chain.slot += 10;
  const young = launchUser(chain, p); young.adapter();
  const out = await pass(chain, run, userStack(chain, p), { LEAN_USER_MARKETS_MAX: "2" });
  assert.deepEqual(new Set(JSON.parse(read(run, "adapter.json")).markets.map((m: { market: string }) => m.market)), new Set([oi.market.toBase58(), young.market.toBase58()]));
  assert.match(out, /user markets capped at 2/);
  assert.equal(read(run, "discover-cut"), "1\n");
  assert.equal(Object.values(JSON.parse(read(run, "manifest.json")).markets).length, 1);
  assert.deepEqual(JSON.parse(read(run, "relay.json")).markets, []);
  // a node that does not show a served market's feed for one pass must not drop it
  chain.hiddenRead.add(oi.feed.toBase58());
  await pass(chain, run, userStack(chain, p), { LEAN_USER_MARKETS_MAX: "2" });
  assert.ok(read(run, "adapter.json").includes(oi.market.toBase58()));
});

test("full pass: 200 empty launches on one token cannot take the places of other tokens' markets or of a market with trading enabled", { timeout: 90_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids), run = tmp();
  const other = launchUser(chain, p); other.adapter();
  const enabled = launchUser(chain, p, {}, other.feed); enabled.adapter();
  const rc = Buffer.alloc(RC_CFG_SIZE);
  rc.writeUInt32LE(0x43524c50, 0); ids.percolator.toBuffer().copy(rc, 8); ids.dex.toBuffer().copy(rc, 40); enabled.market.toBuffer().copy(rc, 72);
  chain.set(key(), ids.riskProgram, rc);
  const spamFeed = key();
  for (let i = 0; i < 20; i++) { chain.slot += 1; launchUser(chain, p, {}, spamFeed).adapter(); }
  const on = userStack(chain, p);
  await pass(chain, run, { ...on, programs: { ...on.programs, risk_controller: { id: ids.riskProgram.toBase58() } } }, { LEAN_USER_MARKETS_MAX: "3" });
  const got = JSON.parse(read(run, "adapter.json")).markets as { market: string; feed: string }[];
  assert.ok(got.some((m) => m.market === enabled.market.toBase58()), "trading enabled");
  assert.ok(got.some((m) => m.market === other.market.toBase58()), "the newest market of another token");
  assert.equal(got.filter((m) => m.feed === spamFeed.toBase58()).length, 1);
});

const manifestOf = (relay: unknown[], users?: unknown[]) => {
  const k = () => key().toBase58();
  return { cluster: "devnet", percolator: k(), dex: k(), markets: { X: { market: k() } }, ...(users ? {} : { feedRelay: { program: k(), markets: relay } }),
    ...(users ? { userMarkets: { program: k(), pushfeed: k(), set: k(), markets: users } } : {}) };
};
const userRow = (n: string) => ({ name: n, cfg: key().toBase58(), market: key().toBase58(), feed: key().toBase58() });

test("keeper role user: cranks and liquidates user markets, reloads them in place, and mixes with no other kind", () => {
  const env = { LEAN_ROLE: "user" }, relayRow = { name: "r", symbol: "R", cfg: key().toBase58(), market: key().toBase58() };
  const both = { ...manifestOf([relayRow]), userMarkets: manifestOf([], [userRow("x")]).userMarkets };
  for (const role of ["user", "relay", "rc", "crank"]) assert.throws(() => loadLeanConfig(both, { LEAN_ROLE: role }), /user markets/, role);
  assert.throws(() => loadLeanConfig(manifestOf([relayRow]), env), /user markets/); assert.throws(() => loadLeanConfig(manifestOf([], []), env), /names no markets/);
  const m = manifestOf([], [userRow("user-a")]), cfg = loadLeanConfig(m, env);
  assert.deepEqual(LeanKeeper.liquidatorTargets(cfg).map((t) => t.symbol), ["user-a"]);
  const keeper = new LeanKeeper({ cfg, conn: {} as never, payer: Keypair.generate(), live: false, log: () => {} });
  for (const rules of ["leg-v1", "portfolio-v1"]) assert.equal((new LeanKeeper({ cfg: loadLeanConfig({ ...m, coreRules: rules }, env), conn: {} as never, payer: Keypair.generate(), live: false, log: () => {} }).liquidator as any).rules, rules, "the manifest's coreRules reaches the liquidator");
  assert.ok(keeper.adapter); assert.deepEqual([keeper.relay, keeper.rc], [null, null]); assert.equal((keeper.liquidator as any).o.userMarkets, true);
  const next = loadLeanConfig({ ...m, userMarkets: { ...(m as any).userMarkets, markets: [userRow("user-b")] } }, env);
  const r = keeper.reload(next);
  assert.deepEqual(r.adapter, { added: ["user-b"], removed: ["user-a"] });
  assert.equal(r.liquidator!.added.length, 1);
  assert.equal(reloadRefusal(cfg, next), null);
  assert.match(reloadRefusal(cfg, { ...next, user: { ...next.user!, set: key() } })!, /user market pins/);
  const off = new LeanKeeper({ cfg: loadLeanConfig(manifestOf([relayRow]), { LEAN_ROLE: "relay" }), conn: {} as never, payer: Keypair.generate(), live: false, log: () => {} });
  assert.equal(off.adapter, null);
  assert.equal("adapter" in off.health(), false); assert.equal((off.liquidator as any).o.userMarkets, undefined);
});

test("keeper role user: no setting gives it a takeover portfolio or the takeover mode: our capital takes no position on a stranger's token", () => {
  const ks = [key(), key(), key(), key()].map((k) => k.toBase58()), liq = { LIQ_PORTFOLIO: ks[0], LIQ_PORTFOLIOS: ks[1], LIQ_PORTFOLIO_LONG: ks[2], LIQ_PORTFOLIO_SHORT: ks[3], LEAN_LIQ_MODE: "takeover" };
  const user = loadLeanConfig({ ...manifestOf([], [userRow("x")]), liquidator: { portfolios: ks } }, { LEAN_ROLE: "user", ...liq });
  assert.deepEqual([user.takeoverPortfolios.length, user.liqMode], [0, "bankrupt-only"]);
  const relay = loadLeanConfig(manifestOf([{ name: "r", symbol: "R", cfg: key().toBase58(), market: key().toBase58() }]), { LEAN_ROLE: "relay", ...liq });
  assert.deepEqual([relay.takeoverPortfolios.length, relay.liqMode], [4, "takeover"], "the same settings on a relay keeper");
});

test("lean-health watches the keeper of the instance's own kind", () => {
  const d = tmp(), r = path.join(d, "run"); fs.mkdirSync(r);
  fs.writeFileSync(path.join(r, "relay.json"), JSON.stringify({ markets: [] }));
  fs.writeFileSync(path.join(r, "last-discover-ok-ts"), String(Math.floor(Date.now() / 1000)));
  const health = () => JSON.parse(spawnSync("bash", [path.join(ROOT, "scripts/lean-health.sh"), d], { encoding: "utf8" }).stdout.trim());
  assert.equal(health().userMarkets, undefined);
  fs.writeFileSync(path.join(r, "adapter.json"), JSON.stringify({ markets: [userRow("u")] }));
  const h = health();
  assert.equal(h.userMarkets, 1);
  assert.ok(h.problems.some((x: string) => /user: no health file/.test(x)) && !h.problems.some((x: string) => /relay:/.test(x)), h.problems.join());
  fs.writeFileSync(path.join(r, "health-user.json"), JSON.stringify({ health: { code: 0 } })); assert.deepEqual([health().problems, health().user.code], [[], 0]);
});

test("readUserCandidates refuses a market account that Core does not own", async () => {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids), u = launchUser(chain, p); u.adapter();
  const rec = { cfg: p.cfgs[0], market: u.market, adapterCfg: u.cfg, oracleClass: 0, launchSlot: 1n };
  const read = (keys: Parameters<FakeChain["getMultipleAccountsInfo"]>[0]) => chain.getMultipleAccountsInfo(keys);
  assert.equal((await readUserCandidates(read, [rec], p))[0].state, "ok");
  chain.set(u.market, key(), chain.accts.get(u.market.toBase58())!.data);
  const [c] = await readUserCandidates(read, [rec], p);
  assert.deepEqual([c.state, c.state === "refused" ? c.reason : ""], ["refused", "market is not owned by Core"]);
});

test("full pass: a stranger's second record for a market neither holds a refused market nor excludes a fast-admitted one", { timeout: 90_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids), run = tmp();
  const record = (market: ReturnType<typeof key>, adapterCfg: ReturnType<typeof key>) => { chain.set(key(), ids.launcher, recordBytes({ cfg: ids.cfg, market, adapterCfg, verified: 0, oracleClass: 0, launchSlot: BigInt(chain.slot) })); chain.bump(); };
  const served = launchUser(chain, p); served.adapter();
  await pass(chain, run, userStack(chain, p));
  assert.ok(read(run, "adapter.json").includes(served.market.toBase58()));
  // the served market's terms are now refused; the stranger's record names an adapter cfg that does not exist ("wait")
  served.adapter({ funding: 5n });
  record(served.market, key());
  // a market the fast path admitted that this pass does not see; the stranger's record for it is refused (its adapter cfg has the wrong owner)
  const fresh = key(), freshCfg = key(), badCfg = key();
  chain.set(fresh, ids.percolator, coreMarketBytes({ dex: ids.dex }));
  chain.set(badCfg, key(), Buffer.alloc(8));
  record(fresh, badCfg);
  const entry = { name: "user-fresh", cfg: freshCfg.toBase58(), market: fresh.toBase58(), feed: key().toBase58() };
  fs.writeFileSync(path.join(run, "fast-user.json"), JSON.stringify({ markets: [{ ...entry, atMs: Date.now() }] }));
  await pass(chain, run, userStack(chain, p));
  assert.deepEqual(JSON.parse(read(run, "adapter.json")).markets, [entry]);
});

test("keeper role user: the liquidator discovers with one dex scan unless LEAN_DISCOVERY says otherwise", () => {
  const discovery = (env: Record<string, string>) => (new LeanKeeper({ cfg: loadLeanConfig(manifestOf([], [userRow("user-a")]), { LEAN_ROLE: "user", ...env }), conn: {} as never, payer: Keypair.generate(), live: false, log: () => {}, env }).liquidator as unknown as { o: { discovery?: string } }).o.discovery;
  assert.equal(discovery({}), "dex");
  assert.equal(discovery({ LEAN_DISCOVERY: "legs" }), "legs");
});

test("full pass: a served market whose mark is left behind by a real move stays served; one that was closed gives its place back after 10 minutes and never outranks open interest", { timeout: 120_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), p = userIds(ids), run = tmp(), env = { LEAN_USER_MARKETS_MAX: "2" };
  const a = launchUser(chain, p), b = launchUser(chain, p); a.adapter(); b.adapter();
  const served = () => (JSON.parse(read(run, "adapter.json")).markets as { market: string }[]).map((m) => m.market).sort(), k = (...l: { market: { toBase58(): string } }[]) => l.map((x) => x.market.toBase58()).sort();
  await pass(chain, run, userStack(chain, p), env);
  assert.deepEqual(served(), k(a, b));
  chain.set(a.feed, p.pushfeed, feedBytes({ set: p.set, price: 3_000_000n, publishSlot: BigInt(chain.slot) }));
  chain.accts.delete(b.market.toBase58());
  await pass(chain, run, userStack(chain, p), env);
  assert.deepEqual(served(), k(a, b), "one pass without the account is a lagging node");
  const c = launchUser(chain, p, { oiLong: 5_000_000_000n }), d = launchUser(chain, p, { oiLong: 4_000_000_000n }); c.adapter(); d.adapter();
  const out = await pass(chain, run, userStack(chain, p), env);
  assert.deepEqual(served(), k(c, d), "open interest goes before a market nobody can read");
  assert.match(out, /capped at 2: 2 eligible/);
  chain.accts.delete(d.market.toBase58());
  await pass(chain, run, userStack(chain, p), env);
  const since = JSON.parse(read(run, "user-missing.json")).since; assert.deepEqual(Object.keys(since), k(d));
  fs.writeFileSync(path.join(run, "user-missing.json"), JSON.stringify({ since: { [k(d)[0]!]: Date.now() - 11 * 60_000 } }));
  // a fast-path entry of the closed market that is still fresh does not bring it back
  const { name, cfg, feed } = userEntry(d.market, d.cfg, d.feed); fs.writeFileSync(path.join(run, "fast-user.json"), JSON.stringify({ markets: [{ name, cfg, feed, market: k(d)[0], launchSlot: 1, atMs: Date.now() }] }));
  assert.match(await pass(chain, run, userStack(chain, p), env), /1 user market\(s\) are gone/);
  assert.deepEqual(served(), k(c), "a lost its place to open interest and its mark is far from its feed: it is admitted again once the mark has followed");
  // it is admitted at once when somebody has a position in it, however far its mark is
  chain.set(a.market, p.percolator, Buffer.from(chain.accts.get(a.market.toBase58())!.data)); const am = chain.accts.get(a.market.toBase58())!.data; am.writeBigUInt64LE(2_000_000n, MktOff.oiLong); am.writeBigUInt64LE(2_000_000n, MktOff.oiShort);
  await pass(chain, run, userStack(chain, p), env); assert.deepEqual(served(), k(a, c));
  // every served market closed: their places are free after ten minutes, because the node does show another market
  const e = launchUser(chain, p); e.adapter(); chain.accts.delete(a.market.toBase58()); chain.accts.delete(c.market.toBase58());
  fs.writeFileSync(path.join(run, "user-missing.json"), JSON.stringify({ since: Object.fromEntries(k(a, c, d).map((m) => [m, Date.now() - 11 * 60_000])) }));
  await pass(chain, run, userStack(chain, p), env); assert.deepEqual(served(), k(e));
});

test("the low-balance alarm of the paying key is on by default for user markets, also on devnet", () => {
  const mk = (cfg: ReturnType<typeof loadLeanConfig>) => new LeanKeeper({ cfg, conn: {} as never, payer: Keypair.generate(), live: true, log: () => {}, env: {} }).balance;
  assert.equal(mk(loadLeanConfig(manifestOf([{ name: "r", symbol: "R", cfg: key().toBase58(), market: key().toBase58() }]), { LEAN_ROLE: "relay" })), null);
  assert.ok(mk(loadLeanConfig(manifestOf([], [userRow("user-a")]), { LEAN_ROLE: "user" })), "watched");
});
