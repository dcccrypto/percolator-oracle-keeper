/** The real process of the orders feed against made providers and a made chain. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";
import { GENESIS_HASH } from "./rpc-failover.ts";
import { DEVNET_GENESIS } from "./lean/pushfeed/endpoints.ts";
import { V2_SIZE, PFR2 } from "./lean/pushfeed/feed.ts";
import { clockAccount, feedAccount, manifestOf, PROG, SET, setAccount } from "./lean/pushfeed/testkit.ts";
import { policyHashOf } from "./lean/pushfeed/policy.ts";
import { AWAKE_SEC } from "./lean/pushfeed/user-feeds.ts";
import { expandUserPolicy, memoText, SOL_USD_LEG, type FeedEvent } from "./lean/pushfeed/user-policy.ts";
import { fakeProvider, pumpPools, type Provider } from "./lean/price/testkit.ts";
import { moment } from "./lean/price/settings.ts";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms)), KEYS = ["ab12", "k9x2short", "SECRET-with.dots_and-dashes"], STACK = "st4ck-node-key", CAP = 5_000_000_000n;
const K = () => Keypair.generate().publicKey, put = (d: Buffer, k: PublicKey, o: number) => { k.toBuffer().copy(d, o); };
/** a stack with `n` markets, a chain that quotes its own address when it refuses, three providers */
async function world(n: number, own = false, made: { cap?: bigint; genesis?: string; /** so many of them have a place */ served?: number; /** of one exchange each */ manifests?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-feed-")), file = (f: string, v: unknown) => { const p = path.join(dir, f); fs.writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v), { mode: 0o600 }); return p; };
  const rc = K(), rp = K(), core = K(), launcher = K(), root = K(), set = K(), exchanges = Array.from({ length: made.manifests ?? 1 }, () => ({ dex: K(), under: K() })), mints = Array.from({ length: n }, () => K().toBase58()), pools = pumpPools(mints.map((mint, i) => ({ mint, usd: 0.05 * (i + 1) }))), cfgs: object[] = [], relays: object[] = [], records: object[] = [], feeds: { event: FeedEvent }[] = [], ids: string[] = [], more: Record<string, object[]> = {}, accounts = new Map<string, object>();
  const js = (owner: PublicKey, size: number, f: (d: Buffer) => void) => { const d = Buffer.alloc(size); f(d); return { owner: owner.toBase58(), lamports: 1, executable: false, rentEpoch: 0, data: [d.toString("base64"), "base64"] }; };
  /** what the chain holds of one market: its pool, its relay and the launcher's record. All of it right for the first exchange, but for what `not` says */
  interface Kind { core?: PublicKey; dex?: PublicKey; marketId?: bigint; market?: PublicKey; record?: { under?: PublicKey; marketId?: bigint; relay?: PublicKey } | null; relay?: { market?: PublicKey; marketId?: bigint; core?: PublicKey; mode?: number; type?: number; dex?: PublicKey } }
  const market = (feed: PublicKey, not: Kind = {}) => {
    const id = K(), at = not.market ?? K(), n = not.marketId ?? 7n, relay = K(), ex = exchanges[0]!, l = not.relay ?? {}, theirs = not.core ?? core;
    cfgs.push({ pubkey: id.toBase58(), account: js(rc, RC_CFG_SIZE, (c) => { c.writeUInt32LE(0x43524c50, 0); c[7] = 8; put(c, theirs, 8); put(c, not.dex ?? ex.dex, 40); put(c, at, 72); put(c, K(), 104); c.writeBigUInt64LE(n, 232); }) });
    relays.push({ pubkey: relay.toBase58(), account: js(rp, 352, (r) => { r.writeUInt32LE(0x594c5246, 0); r[4] = 3; r[5] = l.type ?? 4; r[6] = l.mode ?? 1; put(r, l.core ?? theirs, 8); if (l.dex) put(r, l.dex, 40); put(r, feed, 72); put(r, l.market ?? at, 232); r.writeBigUInt64LE(l.marketId ?? n, 264); }) });
    if (not.record !== null) records.push({ pubkey: K().toBase58(), account: js(launcher, 272, (m) => { m.writeUInt32LE(0x524d4c50, 0); put(m, not.record?.under ?? ex.under, 8); put(m, at, 40); m.writeBigUInt64LE(not.record?.marketId ?? n, 104); put(m, not.record?.relay ?? relay, 176); }) });
    return { id: id.toBase58(), market: at, relay: relay.toBase58() };
  };
  mints.forEach((mint, i) => {
    const feed = K(); ids.push(market(feed).id);
    accounts.set(feed.toBase58(), js(K(), V2_SIZE, (b) => { b.writeUInt32LE(PFR2, 0); b.writeUInt32LE(0x41444650, 32); b.writeBigUInt64LE(made.cap ?? CAP, 528); }));
    feeds.push({ event: { pf: 1, op: "feed", f: feed.toBase58(), m: mint, s: "TST", d: 6, u: -9, p: [["ps", pools.at[i]!, "SOL"]], t: "thin", g: [] } });
  });
  const chain = { refuses: false, /** the first question of a start is taken and not answered */ mute: false, /** the launcher's records: how they are shown, and how often they were asked for */ records: "shown" as "shown" | "refused" | "none" | "some", asked: 0, /** the pools and the relays */ pools: "shown" as "shown" | "none" | "refused" | "hangs", /** ms until it answers for the records, and when it did last */ late: 0, answered: 0, /** the accounts of the feeds */ feeds: "shown" as "shown" | "none" | "refused" | "hangs", /** of which state the lists were asked for */ levels: new Set<string>(), /** its slot */ slot: 1, /** as the orders relay answers for accounts that it holds: with them the slot of the oldest write among them, not the chain's */ relay: false, /** the question for the chain's slot */ slots: "shown" as "shown" | "refused", /** the log of the feeds, newest first, and the feeds of the set */ log: [] as object[], made: [] as object[] }, stack = http.createServer((q, r) => { let t = ""; q.on("data", (d) => (t += d)); q.on("end", () => {
    const j = JSON.parse(t); r.setHeader("content-type", "application/json"); if (chain.refuses) { r.statusCode = 403; r.end(`bad key in ${q.url}`); return; }
    const program = j.method === "getProgramAccounts" ? j.params[0] as string : ""; if (program) chain.levels.add(j.params[1]?.commitment); if (program === launcher.toBase58()) { chain.asked++; chain.answered = Date.now() + chain.late; if (chain.records === "refused") { r.statusCode = 403; r.end("no"); return; } }
    if (chain.mute && j.method === "getGenesisHash") return;
    if (j.method === "getLatestBlockhash") { if (chain.slots === "refused") { r.statusCode = 403; r.end("no"); return; } r.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: { context: { slot: chain.slot }, value: { blockhash: K().toBase58(), lastValidBlockHeight: 0 } } })); return; }
    const written = !chain.relay || j.method !== "getMultipleAccounts" ? [] : feeds.filter((x) => j.params[0].includes(x.event.f)).map((x) => Number(Buffer.from((accounts.get(x.event.f) as { data: string[] }).data[0]!, "base64").readBigUInt64LE(24)));
    if ((chain.pools === "hangs" && [rc, rp].some((x) => x.toBase58() === program)) || (chain.feeds === "hangs" && j.method === "getMultipleAccounts" && feeds.some((x) => j.params[0].includes(x.event.f)))) return; // connected, and never an answer
    if ((chain.pools === "refused" && [rc, rp].some((x) => x.toBase58() === program)) || (chain.feeds === "refused" && j.method === "getMultipleAccounts" && feeds.some((x) => j.params[0].includes(x.event.f)))) { r.statusCode = 403; r.end("no"); return; }
    const result = j.method === "getGenesisHash" ? made.genesis ?? K().toBase58() : j.method === "getSignaturesForAddress" ? chain.log : j.method === "getProgramAccounts" ? (more[program] ? more[program] : chain.pools === "none" && [rc, rp].some((x) => x.toBase58() === program) ? [] : program === rc.toBase58() ? cfgs : program === launcher.toBase58() ? (chain.records === "none" ? [] : chain.records === "some" ? records.slice(0, -1) : records) : j.params[0] === PROG.toBase58() ? chain.made : relays) : j.method === "getBalance" ? { context: { slot: 1 }, value: 5_000_000_000 } : j.method !== "getMultipleAccounts" ? null : { context: written.length ? { apiVersion: "2.0.0", slot: Math.min(...written) } : { slot: chain.slot }, value: j.params[0].map((k: string) => (chain.feeds === "none" && feeds.some((x) => x.event.f === k) ? null : accounts.get(k)) ?? null) }; setTimeout(() => r.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result })), program === launcher.toBase58() ? chain.late : 0);
  }); }); await new Promise<void>((ok) => stack.listen(0, "127.0.0.1", ok));
  const seen = KEYS.map(() => (own ? new Map(pools.accounts) : pools.accounts)), nodes = await Promise.all(KEYS.map((k, i) => fakeProvider(seen[i]!, k))) as [Provider, Provider, Provider];
  const stackOf = (e: { dex: PublicKey; under: PublicKey }) => ({ programs: { percolator: { id: core.toBase58() }, launcher: { id: launcher.toBase58() }, risk_controller: { id: rc.toBase58() }, feed_relay: { id: rp.toBase58() } }, singletons: { relayRoot: root.toBase58(), pushSet: set.toBase58(), dex: e.dex.toBase58(), launcherCfg: e.under.toBase58() } }), manifests = exchanges.map((e, i) => file(`m${i}.json`, stackOf(e)));
  const env = { OF_MANIFEST: manifests.join(), OF_FEEDS: file("f.json", { feeds, served: feeds.slice(0, made.served ?? n).map((x) => x.event.f) }), OF_MARKETS: path.join(dir, "markets.json"), OF_RPC_URL: `http://127.0.0.1:${(stack.address() as AddressInfo).port}/v2/${STACK}`, OF_PORT: `${10_000 + Math.floor(Math.random() * 10_000)}` /* under those that a system gives to its own connections (from 32,768 on Linux, from 49,152 on a Mac): these tests open hundreds */, OF_PROVIDERS: file("p.json", nodes.map((x, i) => ({ url: x.url, header: "x-api-key", keyFile: file(`k${i}`, KEYS[i]!) }))) };
  return { dir, exchanges, stackOf, market, cfgs, relays, records, first: new PublicKey(Buffer.from((relays[0] as { account: { data: string[] } }).account.data[0]!, "base64").subarray(232, 264)), /** these accounts under these programs, too */ programs: (l: Record<string, object[]>) => Object.assign(more, l), ids, feeds, accounts, js, pools, seen, nodes, chain, env, file, close: () => { for (const x of nodes) x.close(); stack.close(); stack.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
type Tick = { m: string; at: number; px: string; long: string; short: string; capUsd: string; got: number };
function run(env: Record<string, string>, before: string[] = []) {
  const me = { out: "", ticks: [] as Tick[], p: spawn(process.execPath, [...before, "--import", "tsx/esm", "src/lean-orders-feed.ts"], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", ...env } }) }, over = new Promise<number | null>((ok) => me.p.on("close", ok)); for (const s of [me.p.stdout, me.p.stderr]) s.on("data", (d) => { me.out += d; });
  const listen = async () => { while (!/ up\n/.test(me.out)) { assert.equal(me.p.exitCode, null, me.out); await sleep(50); } await new Promise<void>((ok) => http.get(`http://127.0.0.1:${env.OF_PORT}/ticks`, (r) => { ok(); let rest = ""; r.on("data", (d) => { const l = (rest + d).split("\n"); rest = l.pop()!; for (const x of l) me.ticks.push({ ...JSON.parse(x), got: Date.now() }); }); r.on("error", () => {}); }).on("error", () => {})); };
  /** how long an order waits for a price from after it came; Infinity = more than 9 s */
  const order = async (m: string) => { const a = Date.now(); await fetch(`http://127.0.0.1:${env.OF_PORT}/order?m=${m}`); for (;;) { const t = me.ticks.find((x) => x.m === m && x.at > a); if (t) return { wait: t.got - a, t }; if (Date.now() - a > 9_000) return { wait: Infinity, t: undefined }; await sleep(20); } };
  return { me, over, listen, order };
}

test("orders are filled on a state from after they came, also when any one provider refuses, hangs or lags; two away: no price; no key anywhere", { timeout: 90_000 }, async () => {
  const w = await world(4), r = run({ ...w.env, OF_ROOM_SHARE: "0" }); try { // the floor alone: this row is about orders, not about limits
    await r.listen(); const first = await Promise.all(w.ids.map(r.order)); first.forEach(({ wait, t }, i) => { assert.ok(wait < 4_500, `${wait}`); assert.equal(t!.px, `${50_000_000 * (i + 1)}`); assert.equal(t!.long, t!.px); assert.equal(t!.capUsd, "200000000", "a room starts from nothing, on devnet at $200"); });
    const rows = JSON.parse(fs.readFileSync(w.env.OF_MARKETS, "utf8")) as { pool: { cfg: string } }[]; assert.deepEqual(rows.map((x) => x.pool.cfg), w.ids);
    for (const i of [0, 1, 2]) for (const how of ["refuses", "hangs", "lags"] as const) {
      if (how === "lags") w.nodes[i]!.behind = 50; else w.nodes[i]!.mode = how; await sleep(100); w.pools.move(i, 1 + i); await sleep(900); const got = await Promise.all(w.ids.slice(0, 2).concat(w.ids[i]!).map(r.order)); got.forEach(({ wait }) => assert.ok(wait < 5_500, `node ${i + 1} ${how}: ${wait} ms`)); assert.equal(got[2]!.t!.px, `${(1 + i) * 1e9}`); w.nodes[i]!.mode = "ok"; w.nodes[i]!.behind = 0;
    }
    w.chain.refuses = true; w.nodes[0].mode = "refuses"; w.nodes[2].mode = "refuses"; await sleep(3_500); assert.equal((await r.order(w.ids[0]!)).wait, Infinity, "two away"); const health = await (await fetch(`http://127.0.0.1:${w.env.OF_PORT}/`)).text(); assert.equal(JSON.parse(health).nodes.length, 3);
    assert.match(r.me.out, /markets: error 403/); for (const k of [...KEYS, STACK]) assert.ok(!(r.me.out + health + fs.readdirSync(w.dir).filter((f) => f.startsWith("markets")).map((f) => fs.readFileSync(path.join(w.dir, f), "utf8")).join()).includes(k), k);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
const until = async (what: string, ok: () => boolean, ms = 30_000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); }, json = (f: string) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return undefined; } };
/** writes a robot's file: the feeds of all, and whom it serves */
const lister = (w: Awaited<ReturnType<typeof world>>, f: string) => (at: number[] | undefined) => { fs.writeFileSync(`${f}.n`, JSON.stringify({ feeds: w.feeds, ...(at ? { served: at.map((i) => w.feeds[i]!.event.f) } : {}) })); fs.renameSync(`${f}.n`, f); };
/** the pools that are asked for, out of these */
const asked = (w: Awaited<ReturnType<typeof world>>) => w.pools.at.flatMap((p, i) => (w.nodes.some((n) => n.asked.has(p)) ? [i] : [])), served = (w: Awaited<ReturnType<typeof world>>) => (json(w.env.OF_MARKETS) ?? []).map((x: { pool: { cfg: string } }) => w.ids.indexOf(x.pool.cfg)).sort();
test("only who has a place on the robots' lists is served and asked for, however many feeds and markets there are; a file without a list changes nothing", { timeout: 60_000 }, async () => {
  const w = await world(40, false, { served: 3 }), r = run(w.env), list = lister(w, w.env.OF_FEEDS); try {
    await r.listen(); await r.order(w.ids[0]!); await sleep(3_000); assert.deepEqual(served(w), [0, 1, 2]); assert.deepEqual(asked(w), [0, 1, 2]); assert.equal((await r.order(w.ids[7]!)).wait, Infinity, "an order for one that has no place");
    list([1, 2, 39]); await until("the new list", () => served(w).join() === "1,2,39"); await sleep(1_000); for (const n of w.nodes) n.asked.clear(); await sleep(4_000); assert.deepEqual(asked(w), [1, 2, 39]);
    list(undefined); await until("it says so", () => /0 of 1 robots' files say who is served/.test(r.me.out)); assert.deepEqual(served(w), [1, 2, 39]); assert.ok((await r.order(w.ids[39]!)).t);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
/** the names of those in the list that are not ours, and whether all of ours are in it */
const listed = (w: Awaited<ReturnType<typeof world>>, mine: string[], names: Map<string, string>) => { const got = ((json(w.env.OF_MARKETS) ?? []) as { pool: { cfg: string } }[]).map((x) => x.pool.cfg); return { strangers: got.filter((x) => !mine.includes(x)).map((x) => names.get(x) ?? x), missing: mine.filter((x) => !got.includes(x)) }; };
test("a market that somebody else made on one of our feeds is not served, whatever it says of itself: only the Core and the exchanges of the manifests, launched by our launcher, with the relay that its record names", { timeout: 60_000 }, async () => {
  const w = await world(2, false, { manifests: 2 }), feed = new PublicKey(w.feeds[0]!.event.f), theirs = K(), two = w.exchanges[1]!, kinds: Record<string, Parameters<typeof w.market>[1]> = {
    "another Core": { core: theirs }, "another exchange on our Core": { dex: K() }, "no record": { record: null }, "a record under a config that is not ours": { record: { under: K() } }, "the config of our other exchange": { record: { under: two.under } }, "an earlier market of this address": { record: { marketId: 6n } }, "another relay in the record": { record: { relay: K() } },
    "a relay of another market": { relay: { market: K() } }, "a relay of another number": { relay: { marketId: 6n } }, "a relay for another Core": { relay: { core: theirs } }, "a relay of another exchange": { relay: { dex: K() } }, "a relay that is off": { relay: { mode: 0 } }, "a relay of another source": { relay: { type: 1 } }, "another Core that names a market of ours": { core: theirs, market: w.first, record: null },
  }, names = new Map(Object.entries(kinds).map(([what, not]) => [w.market(feed, not).id, what])), mine = [...w.ids, w.market(feed, { dex: two.dex, relay: { dex: two.dex }, record: { under: two.under } }).id];
  // and a relay of a stranger for our first market, to the feed of the second one, later in the list
  const his = w.market(new PublicKey(w.feeds[1]!.event.f), { market: w.first, record: null }).relay; w.cfgs.pop();
  const r = run(w.env); try {
    await r.listen(); assert.deepEqual(listed(w, mine, names), { strangers: [], missing: [] }); assert.ok(!fs.readFileSync(w.env.OF_MARKETS, "utf8").includes(his), "a stranger's relay"); assert.equal(r.me.out.match(/without a record of our launcher/g)?.length, 1, "each is named once");
    assert.equal((await r.order(w.ids[0]!)).t!.px, "50000000", "the price of its own feed"); for (const id of names.keys()) await fetch(`http://127.0.0.1:${w.env.OF_PORT}/order?m=${id}`); await r.order(w.ids[1]!); assert.deepEqual([...new Set(r.me.ticks.map((t) => t.m))].filter((m) => !mine.includes(m)), []);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
test("on accounts that the four programs wrote: of a market of ours, one straight in our Core, one of an own exchange on our Core for a worthless coin and one of another Core, all on our feed, ours alone is served", { timeout: 60_000 }, async () => {
  type Row = { pubkey: string; account: { data: string[] } }; const on = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "lean/__fixtures__/strangers.json"), "utf8")) as { feed: Row } & Record<"ours" | "straight" | "coin" | "core", { pool: Row; relay: Row; record?: Row }> & { manifest: { programs: Record<string, { id: string }> } }, w = await world(1), kinds = ["ours", "straight", "coin", "core"] as const, p = on.manifest.programs;
  w.accounts.set(on.feed.pubkey, on.feed.account); w.feeds[0]!.event.f = on.feed.pubkey; w.programs({ [p.risk_controller!.id]: kinds.map((k) => on[k].pool), [p.feed_relay!.id]: kinds.map((k) => on[k].relay), [p.launcher!.id]: [on.ours.record!] });
  const r = run({ ...w.env, OF_MANIFEST: w.file("real.json", on.manifest), OF_FEEDS: w.file("real-feeds.json", { feeds: w.feeds, served: [on.feed.pubkey] }) }); try { await r.listen(); assert.deepEqual(listed(w, [on.ours.pool.pubkey], new Map(kinds.map((k) => [on[k].pool.pubkey, k]))), { strangers: [], missing: [] }); } finally { r.me.p.kill(); await r.over; w.close(); }
});
/** a start with these files, until it is up */
const started = async (w: Awaited<ReturnType<typeof world>>, f: (r: ReturnType<typeof run>) => Promise<void>) => { const r = run(w.env); try { await until("up", () => / up\n/.test(r.me.out)); await f(r); } finally { r.me.p.kill(); await r.over; } }, heard = (r: ReturnType<typeof run>, what: string) => Promise.race([r.listen(), sleep(15_000).then(() => { throw new Error(`${what}: no price at all`); })]), priced = async (w: Awaited<ReturnType<typeof world>>, r: ReturnType<typeof run>, what: string) => { await heard(r, what); for (const [i, { t }] of (await Promise.all(w.ids.map(r.order))).entries()) assert.ok(t, `${what}: no price for market ${i}`); };
/** the same key and number launched on both of our exchanges, as a stranger can who closes the first one (council rw-owncore2-1230-r1, twice.test.ts), and a pool that never has a record */
const twice = (w: Awaited<ReturnType<typeof world>>) => { const [a, b] = w.exchanges as [{ dex: PublicKey; under: PublicKey }, { dex: PublicKey; under: PublicKey }], at = K(), f = new PublicKey(w.feeds[0]!.event.f); w.market(f, { dex: b.dex, market: at, record: { under: b.under } }); w.market(f, { dex: a.dex, market: at, record: { under: a.under } }); w.market(f, { record: null }); }, own = (w: Awaited<ReturnType<typeof world>>) => served(w).filter((i: number) => i >= 0);
test("a start serves all that was served before, with prices, whatever the node shows: the records, the pools, the relays and the price feeds refused, none, a part, or late; with its file, and without it from the list that is there", { timeout: 150_000 }, async () => {
  const w = await world(2), file = `${w.env.OF_MARKETS}.ours`; try { await started(w, async (r) => { await until("both", () => served(w).join() === "0,1"); await priced(w, r, "all shown"); });
    const list = fs.readFileSync(w.env.OF_MARKETS, "utf8"); w.market(new PublicKey(w.feeds[0]!.event.f), { record: null });
    for (const [what, how] of Object.entries({ "records refused": { records: "refused" }, "no records": { records: "none" }, "records late": { late: 15_000 }, "no pools": { pools: "none" }, "pools refused": { pools: "refused" }, "feeds refused": { feeds: "refused" }, "nothing": { records: "none", pools: "none", feeds: "none" } } as Record<string, Partial<typeof w.chain>>)) for (const lost of what === "records refused" || what === "records late" ? [false, true] : [false]) {
      const was = { records: w.chain.records, pools: w.chain.pools, late: w.chain.late, feeds: w.chain.feeds }, at = Date.now(); Object.assign(w.chain, how); if (lost) fs.rmSync(file, { force: true }); await started(w, async (r) => { assert.ok(Date.now() - at < 12_000, `${what}: it waited`); assert.deepEqual(served(w), [0, 1], what); await priced(w, r, what); assert.deepEqual(served(w), [0, 1], what); }); Object.assign(w.chain, was); }
    fs.rmSync(file, { force: true }); const rows = JSON.parse(list) as { pool: object }[]; fs.writeFileSync(w.env.OF_MARKETS, JSON.stringify([...rows, { ...rows[0], pool: { ...rows[0]!.pool, cfg: K().toBase58(), percolator: K().toBase58() } }, { ...rows[0], pool: { ...rows[0]!.pool, cfg: K().toBase58(), dex: K().toBase58() } }])); w.chain.pools = "none"; w.chain.records = "none"; await started(w, async () => { await sleep(4_000); assert.deepEqual(served(w), [0, 1], "neither its file nor a relay: the rows stay as they are, those of another Core or exchange go"); });
  } finally { w.close(); }
});
test("a node that takes the question and never answers holds a start up for seconds, not minutes, and takes nothing away while it runs; a launch is served once it answers again", { timeout: 120_000 }, async () => {
  const own = async (f: (w: Awaited<ReturnType<typeof world>>) => Promise<void>) => { const w = await world(2); try { await started(w, async () => { await until("both", () => served(w).join() === "0,1"); }); await f(w); } finally { w.close(); } };
  await Promise.all([...Object.entries({ "the pools": { pools: "hangs" }, "the price feeds": { feeds: "hangs" }, "both": { pools: "hangs", feeds: "hangs" } } as Record<string, Partial<Awaited<ReturnType<typeof world>>["chain"]>>).map(([what, how]) => own(async (w) => {
    const at = Date.now(); Object.assign(w.chain, how); await started(w, async (r) => { assert.ok(Date.now() - at < 20_000, `${what}: ${Date.now() - at} ms`); assert.match(r.me.out, /no answer in 5 s/); assert.deepEqual(served(w), [0, 1], what); await priced(w, r, what); });
  })), own(async (w) => { // it answers again after the first question was lost
    const at = Date.now(); w.chain.mute = true; setTimeout(() => { w.chain.mute = false; }, 4_000); await started(w, async (r) => { assert.ok(Date.now() - at < 20_000, `the first question: ${Date.now() - at} ms`); assert.match(r.me.out, /chain does not answer: no answer in 5 s/); await priced(w, r, "after the first question"); });
  }), own((w) => started(w, async (r) => {
    await priced(w, r, "shown"); w.chain.pools = "hangs"; w.ids.push(w.market(new PublicKey(w.feeds[0]!.event.f)).id); await until("it says so", () => /no answer in 20 s/.test(r.me.out), 40_000); assert.deepEqual(served(w), [0, 1]); w.chain.pools = "shown"; await until("the launch", () => served(w).join() === "0,1,2", 40_000);
  }))]);
});
test("while it runs no answer takes a market away; a launch is served with the first answer that shows its record, however many strangers ask with it, and is there after a start in an outage", { timeout: 90_000 }, async () => {
  const w = await world(2, false, { manifests: 2 }), feed = new PublicKey(w.feeds[0]!.event.f); try { await started(w, async (r) => {
    await until("both", () => own(w).join() === "0,1"); twice(w); w.chain.pools = "none"; await sleep(4_000); assert.deepEqual(own(w), [0, 1]); w.chain.pools = "refused"; await sleep(4_000); assert.deepEqual(own(w), [0, 1]); w.chain.pools = "shown"; w.chain.records = "some"; w.chain.feeds = "refused"; await sleep(4_000); w.chain.feeds = "none"; await sleep(4_000); await heard(r, "while it runs"); const { t } = await r.order(w.ids[0]!); assert.ok(BigInt(t!.capUsd) > 0n, "a feed that is not shown is as it was"); w.chain.feeds = "shown";
    for (let i = 0; i < 300; i++) w.market(feed, { record: null }); w.ids.push(w.market(feed).id); await until("they are named once", () => /without a record of our launcher: .* and \d+ more/.test(r.me.out)); await sleep(3_500); assert.deepEqual(own(w), [0, 1]); const n = w.chain.asked; await sleep(9_000); assert.ok(w.chain.asked - n <= 4, `${w.chain.asked - n} reads for ${301} names in three looks`);
    w.chain.records = "shown"; const at = Date.now(); await until("the launch", () => own(w).join() === "0,1,2", 10_000); assert.ok(Date.now() - w.chain.answered < 1_800, `${Date.now() - w.chain.answered} ms after the answer`); assert.ok(Date.now() - at < 5_000, `${Date.now() - at} ms`); assert.deepEqual([...w.chain.levels], ["confirmed"]); await priced(w, r, "with the launch"); }); w.chain.records = "refused";
    await started(w, async (r) => { await sleep(3_500); assert.deepEqual(own(w), [0, 1, 2]); await priced(w, r, "after the start"); });
  } finally { w.close(); }
});
test("the file of the markets that are ours can not be written, at a start without it or at a launch: known and new markets have their price all the same, the log says it once, and it is written as soon as it can be", { timeout: 60_000 }, async () => {
  const w = await world(2), file = `${w.env.OF_MARKETS}.ours`; fs.mkdirSync(`${file}.new`); try { await started(w, async (r) => {
    await until("both", () => own(w).join() === "0,1", 10_000); await priced(w, r, "not kept"); w.ids.push(w.market(new PublicKey(w.feeds[0]!.event.f)).id); await until("the launch", () => own(w).join() === "0,1,2", 10_000); await priced(w, r, "the launch");
    assert.equal(r.me.out.match(/can not be written \(EISDIR\)/g)?.length, 1, r.me.out); assert.ok(!fs.existsSync(file)); fs.rmdirSync(`${file}.new`); await until("written", () => json(file)?.mine.length === 3, 8_000); });
  } finally { w.close(); }
});
test("the list for the price servers can not be written either, at a start without the file of what is ours: the markets are asked about all the same and have their price", { timeout: 60_000 }, async () => {
  const w = await world(2), list = w.env.OF_MARKETS; fs.mkdirSync(`${list}.ours.new`); fs.mkdirSync(`${list}.new`); try { await started(w, async (r) => {
    await heard(r, "no list"); const ticked = () => w.ids.every((m) => r.me.ticks.some((t) => t.m === m)); await until("both", ticked, 15_000);
    w.ids.push(w.market(new PublicKey(w.feeds[0]!.event.f)).id); await until("the launch", ticked, 15_000); assert.equal(fs.readFileSync(list, "utf8"), "[]", r.me.out); });
  } finally { w.close(); }
});
test("a launch from a fork that was dropped, and then another one with its number, or with its number and key: that one is served, also after a start; and an answer that never comes holds nobody up for long", { timeout: 90_000 }, async () => {
  const w = await world(2), feed = new PublicKey(w.feeds[0]!.event.f), third = async (at: object) => { w.ids.push(w.market(feed, { marketId: 8n, ...at }).id); await until("the third", () => own(w).join() === "0,1,2", 10_000); }; try {
    await started(w, async () => { await until("both", () => served(w).join() === "0,1"); await third({}); w.cfgs.pop(); w.records.pop(); w.relays.pop(); w.ids.pop(); const at = K(); await third({ market: at }); w.cfgs.pop(); w.records.pop(); w.relays.pop(); w.ids.pop(); const again = w.market(feed, { marketId: 8n, market: at }); w.ids.push(again.id); await until("its own relay", () => fs.readFileSync(w.env.OF_MARKETS, "utf8").includes(again.relay), 10_000); });
    await started(w, async () => { assert.deepEqual(own(w), [0, 1, 2]); w.chain.late = 600_000; const lost = w.market(feed, { record: null }), n = w.chain.asked; await until("asked", () => w.chain.asked > n); w.chain.late = 0; w.ids.push(w.market(feed).id); assert.ok(lost); await until("the fourth", () => own(w).join() === "0,1,2,3", 30_000); });
  } finally { w.close(); }
});
test("manifests that are not of one stack, or name no config of the launcher: it does not start", { timeout: 60_000 }, async () => {
  const w = await world(1, false, { manifests: 2 }), [a, b] = w.exchanges.map(w.stackOf) as [ReturnType<typeof w.stackOf>, ReturnType<typeof w.stackOf>], other = { id: K().toBase58() }; try {
    await Promise.all(([...(["percolator", "launcher", "risk_controller", "feed_relay"] as const).map((k) => ({ ...b, programs: { ...b.programs, [k]: other } })), ...(["relayRoot", "pushSet"] as const).map((k) => ({ ...b, singletons: { ...b.singletons, [k]: other.id } }))].map((x) => [x, /not of one stack/] as const).concat([[{ ...b, singletons: { ...b.singletons, launcherCfg: "" } }, /no singletons.launcherCfg/], [{ ...b, singletons: { ...b.singletons, dex: "" } }, /singletons.dex is no address/]])).map(async ([x, why], i) => {
      const r = run({ ...w.env, OF_MANIFEST: [w.file(`one${i}.json`, a), w.file(`two${i}.json`, x)].join() }), end = setTimeout(() => r.me.p.kill(), 20_000); try { assert.equal(await r.over, 1, r.me.out); assert.match(r.me.out, why); } finally { clearTimeout(end); }
    }));
  } finally { w.close(); }
});
test("no robot is needed: while any one is away, with its last list or without a file, a new market gets its price and one that has lost its place goes; whom one robot alone serves is not served; with two files gone nothing changes", { timeout: 90_000 }, async () => {
  const w = await world(8), files = [0, 1, 2].map((i) => path.join(w.dir, `robot-${i}.json`)), lists = files.map((f) => lister(w, f)); for (const l of lists) l([0, 1]); const r = run({ ...w.env, OF_FEEDS: files.join() }); try {
    await r.listen(); assert.deepEqual(served(w), [0, 1]); let now = [0, 1];
    for (const away of [0, 1, 2]) { const next = [0, 2 + away]; lists.forEach((l, i) => { if (i !== away) l(next); }); await until(`robot ${away} is away`, () => served(w).join() === next.join()); assert.ok((await r.order(w.ids[2 + away]!)).t, "the new market has a price"); lists[away]!(next); now = next; }
    fs.rmSync(files[0]!); lists[1]!([...now, 5]); lists[2]!([...now, 5]); await until("a file is gone", () => served(w).join() === "0,4,5"); lists[1]!([0, 4, 5, 6]); lists[2]!([0, 4, 5, 7]); await sleep(4_000); assert.deepEqual(served(w), [0, 4, 5], "one robot alone");
    lists[1]!(undefined); await until("it says so", () => /1 of 3 robots' files say who is served/.test(r.me.out)); await sleep(3_500); assert.deepEqual(served(w), [0, 4, 5]);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
test("the started robot and the started feed serve the same few, those that the robot has places for: the launch market first, asleep or not, nobody who waits or sleeps; and both follow when somebody's place is free", { timeout: 120_000 }, async () => {
  const w = await world(4, false, { genesis: DEVNET_GENESIS }), kp = Keypair.generate(), now = Math.floor(Date.now() / 1000), born = [now - 9 * AWAKE_SEC, now - AWAKE_SEC + 25, now - 60, now - 9 * AWAKE_SEC], state = path.join(w.dir, "robot.json"), pub = path.join(w.dir, "public.json"); // the launch market; one that sleeps in 25 s; one that waits for its place; one that sleeps
  for (const [k, a] of [[SYSVAR_CLOCK_PUBKEY, clockAccount(now)], [SET, setAccount({ keys: [{ key: kp.publicKey }], confCapBps: 100n })]] as const) w.accounts.set(k.toBase58(), { ...w.js(a.owner, a.data.length, (d) => { a.data.copy(d); }) });
  fs.writeFileSync(state, JSON.stringify({ v: 1, program: PROG.toBase58(), set: SET.toBase58(), cursor: "done", feeds: w.feeds.map((x, i) => ({ event: x.event, createdAt: born[i] })), pending: [], wakes: [], used: [], places: [0, 1].map((i) => w.feeds[i]!.event.f), nextWalkAt: now + 3_600 }));
  const robot = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts"], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", PFP_RPC_URL: w.env.OF_RPC_URL, PFP_KEYPAIR: w.file("key.json", [...kp.secretKey]), PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_RELAY_PROGRAM: PROG.toBase58(), PFP_MANIFEST: w.file("pfp-m.json", manifestOf(PROG, SET)), PFP_CORE_PROGRAM: PROG.toBase58(), PFP_USER_FEEDS_STATE: state, PFP_USER_FEEDS_MS: "1000", PFP_LUT_FILE: path.join(w.dir, "lut.json"), PFP_PROVIDERS: w.env.OF_PROVIDERS, PFP_MAX_TOKENS: "2", PFP_FIRST_FEEDS: w.feeds[0]!.event.f, PFP_PUBLIC_FILE: pub } });
  let out = ""; for (const s of [robot.stdout, robot.stderr]) s.on("data", (d) => { out += d; }); const over = new Promise((ok) => robot.on("close", ok)), names = (at: number[]) => at.map((i) => w.feeds[i]!.event.f).sort().join(), says = (at: number[]) => json(state)?.served?.join() === names(at) && json(pub)?.tokens.served.join() === names(at); let r: ReturnType<typeof run> | undefined; try {
    await until("the robot's list", () => says([0, 1]), 24_000).catch((e) => { throw new Error(`${(e as Error).message}: ${out}`); }); assert.equal(json(pub).tokens.waiting.join(), names([2])); assert.equal(json(pub).tokens.room, false); await until("the robot's looks", () => asked(w).length > 0); assert.deepEqual(asked(w), [0, 1]);
    r = run({ ...w.env, OF_FEEDS: state }); await r.listen(); assert.deepEqual(served(w), [0, 1]); await until("the free place", () => says([0, 2]), 40_000); await until("in the feed", () => served(w).join() === "0,2"); assert.ok(json(`${state}.ours`), "the file that swap.sh gives the robot is the one that it reads"); 
    await sleep(1_500); for (const n of w.nodes) n.asked.clear(); await sleep(7_000); assert.deepEqual(asked(w), [0, 2]); assert.equal(robot.exitCode, null, out);
  } finally { robot.kill("SIGKILL"); await over; r?.me.p.kill(); await r?.over; w.close(); }
});
test("the started robot keeps 300 accounts for 100 tokens, and counts three for a pool with fine steps and one for a pool with wide ones, once two providers have shown it", { timeout: 60_000 }, async () => {
  const w = await world(35, false, { genesis: DEVNET_GENESIS }), kp = Keypair.generate(), now = Math.floor(Date.now() / 1000), state = path.join(w.dir, "robot.json"), pub = path.join(w.dir, "public.json");
  for (const [k, a] of [[SYSVAR_CLOCK_PUBKEY, clockAccount(now)], [SET, setAccount({ keys: [{ key: kp.publicKey }], confCapBps: 100n })]] as const) w.accounts.set(k.toBase58(), { ...w.js(a.owner, a.data.length, (d) => { a.data.copy(d); }) });
  const orca = w.pools.accounts.get(SOL_USD_LEG.pool)!, whirl = (every: number) => { const k = K().toBase58(), data = Buffer.from(orca.data); data.writeUInt16LE(every, 41); w.pools.accounts.set(k, { ...orca, data }); return k; };
  // 32 of nine accounts, one with fine steps, one with wide ones: 288 + 3 + 1. The last one takes nine and waits
  w.feeds.forEach((x, i) => { x.event.p = i === 32 ? [["wp", whirl(1), "SOL"]] : i === 33 ? [["wp", whirl(64), "SOL"]] : [0, 1, 2].map(() => ["ps", K().toBase58(), "SOL"] as [string, string, string]) as FeedEvent["p"]; });
  fs.writeFileSync(state, JSON.stringify({ v: 1, program: PROG.toBase58(), set: SET.toBase58(), cursor: "done", feeds: w.feeds.map((x, i) => ({ event: x.event, createdAt: now - 600 + i })), pending: [], wakes: [], used: [], places: w.feeds.slice(0, 34).map((x) => x.event.f), nextWalkAt: now + 3_600 }));
  const robot = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts"], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", PFP_RPC_URL: w.env.OF_RPC_URL, PFP_KEYPAIR: w.file("key.json", [...kp.secretKey]), PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_RELAY_PROGRAM: PROG.toBase58(), PFP_MANIFEST: w.file("pfp-m.json", manifestOf(PROG, SET)), PFP_CORE_PROGRAM: PROG.toBase58(), PFP_USER_FEEDS_STATE: state, PFP_USER_FEEDS_MS: "1000", PFP_LUT_FILE: path.join(w.dir, "lut.json"), PFP_PROVIDERS: w.env.OF_PROVIDERS, PFP_MAX_TOKENS: "100", PFP_PUBLIC_FILE: pub } });
  let out = ""; for (const s of [robot.stdout, robot.stderr]) s.on("data", (d) => { out += d; }); const over = new Promise((ok) => robot.on("close", ok)), doc = () => json(pub)?.tokens, last = [w.feeds[34]!.event.f]; try {
    await until("the public file", () => !!doc()).catch((e) => { throw new Error(`${(e as Error).message}: ${out}`); }); assert.deepEqual(doc().accounts, { max: 300, taken: 294 }, "the most that they can take"); assert.deepEqual(doc().waiting, last);
    await until("two have shown the steps", () => doc().accounts.taken !== 294); await sleep(3_000); assert.deepEqual([doc().accounts.taken, doc().taken, doc().waiting], [292, 34, last]);
  } finally { robot.kill("SIGKILL"); await over; w.close(); }
});
test("the started robot without a list in a house that may be full does not start: exit code 3, the alarm and the health file say why, nothing is written; with --list and the public file of another robot it says what it took, and then it serves the same; under half it starts by itself", { timeout: 120_000 }, async () => {
  const w = await world(6, false, { genesis: DEVNET_GENESIS }), kp = Keypair.generate(), now = Math.floor(Date.now() / 1000), before = new Date((now - 900) * 1000).toISOString(), at = (f: string) => path.join(w.dir, f), names = (l: number[]) => l.map((i) => w.feeds[i]!.event.f), put = (k: string, a: { owner: PublicKey; data: Buffer }) => { const x = w.js(a.owner, a.data.length, (d) => { a.data.copy(d); }); w.accounts.set(k, x); return x; };
  put(SYSVAR_CLOCK_PUBKEY.toBase58(), clockAccount(now)); put(SET.toBase58(), setAccount({ keys: [{ key: kp.publicKey }], confCapBps: 100n })); w.feeds.forEach((x, i) => { const memo = memoText(x.event); w.chain.made.push({ pubkey: x.event.f, account: put(x.event.f, feedAccount({ policyHash: policyHashOf(expandUserPolicy(x.event)), unitExp: x.event.u })) }); w.chain.log.unshift({ signature: `s${i}`, slot: 1, err: null, memo: `[${memo.length}] ${memo}`, blockTime: now - 600 + i }); });
  const start = (n: number, tokens: number, ...args: string[]) => { const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts", ...args], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", PFP_RPC_URL: w.env.OF_RPC_URL, PFP_KEYPAIR: w.file("key.json", [...kp.secretKey]), PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_RELAY_PROGRAM: PROG.toBase58(), PFP_MANIFEST: w.file("pfp-m.json", manifestOf(PROG, SET)), PFP_CORE_PROGRAM: PROG.toBase58(), PFP_USER_FEEDS_STATE: at(`robot-${n}.json`), PFP_USER_FEEDS_COPY: at(`second-${n}.json`), PFP_USER_FEEDS_MS: "1000", PFP_LUT_FILE: at(`lut-${n}.json`), PFP_PROVIDERS: w.env.OF_PROVIDERS, PFP_MAX_TOKENS: `${tokens}`, PFP_HEALTH_FILE: at(`health-${n}.json`), PFP_PUBLIC_FILE: at(`public-${n}.json`) } }), me = { p, out: "", over: new Promise<number | null>((ok) => p.on("close", ok)) }; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { me.out += d; }); return me; };
  const live: ReturnType<typeof start>[] = [], ends = async (x: ReturnType<typeof start>) => { await until("it ends", () => x.p.exitCode !== null).catch(() => assert.fail(`still running: ${x.out}`)); return x.over; }; try {
    fs.writeFileSync(at("health-0.json"), JSON.stringify({ at: before, ticks: 7 })); const none = start(0, 4), roomy = start(1, 13); live.push(none, roomy); assert.equal(await ends(none), 3, none.out); assert.match(none.out, /PFP ALERT kind=no_list say="no list of who has a place, and the 6 tokens in the log may take half/); assert.ok(!fs.existsSync(at("robot-0.json")) && !fs.existsSync(at("public-0.json"))); const h = json(at("health-0.json")); assert.deepEqual([h.at, h.ticks, h.stopped], [before, 7, "no_list"]); assert.match(h.lastError, /--list FILE/);
    await until("the other one serves all", () => json(at("robot-1.json"))?.served?.length === 6).catch((e) => { throw new Error(`${(e as Error).message}: ${roomy.out}`); }); assert.match(roomy.out, /PFP LIST from="the log" places=6/); assert.deepEqual(json(at("robot-1.json")).places, names([0, 1, 2, 3, 4, 5])); await until("the second place", () => fs.existsSync(at("second-1.json"))); assert.ok(fs.existsSync(at("robot-1.json.copy")));
    fs.writeFileSync(at("theirs.json"), JSON.stringify({ v: 1, at: now, tokens: { served: names([5, 1, 3]).sort() } })); const give = start(0, 4, "--list", at("theirs.json")); live.push(give); assert.equal(await ends(give), 0, give.out); assert.match(give.out, /PFP LIST from="another robot's public file" .*places=3/); assert.ok(give.out.includes(`gotAFreePlace=${names([0])[0]}`), give.out); assert.ok(give.out.includes(`leftWithout=${names([2, 4]).sort().join()}`), give.out);
    const again = start(0, 4), twice = start(0, 4, "--list", at("theirs.json")); live.push(again, twice); assert.equal(await ends(twice), 1); assert.match(twice.out, /takes no other/); await until("it serves the list", () => json(at("public-0.json"))?.tokens.served.join() === names([0, 1, 3, 5]).sort().join()).catch((e) => { throw new Error(`${(e as Error).message}: ${again.out}`); }); await until("its health", () => Date.parse(json(at("health-0.json"))?.at) >= now * 1000).catch((e) => { throw new Error(`${(e as Error).message}: ${again.out}`); }); assert.equal(json(at("health-0.json")).stopped, undefined);
  } finally { for (const x of live) x.p.kill("SIGKILL"); await Promise.all(live.map((x) => x.over)); w.close(); }
});
test("the price rises while they are asked, and provider 2 is a moment ahead: a buyer pays the top of what both had, a seller gets the bottom", { timeout: 60_000 }, async () => {
  const w = await world(1, true), r = run(w.env), t0 = Date.now(), at = (ms: number) => 1 + (Date.now() - t0 + ms) / 200_000, rise = setInterval(() => w.seen.forEach((on, i) => w.pools.move(0, at(i === 1 ? 1_500 : 0), on)), 20); w.nodes[2].mode = "refuses"; try {
    await r.listen(); let apart = 0; for (let i = 0; i < 6; i++) { const from = at(0), { t } = await r.order(w.ids[0]!); assert.ok(t, "no price"); const [short, px, long] = [t.short, t.px, t.long].map(Number) as [number, number, number]; assert.ok(short <= px && px <= long, `short ${short}, price ${px}, long ${long}`); assert.ok(short >= from * 1e9 && long <= at(1_500) * 1e9, `${short} to ${long}, the pools went from ${from}`); if (short < long) apart++; }
    assert.ok(apart > 0, "long and short were never apart: this row shows nothing");
  } finally { clearInterval(rise); r.me.p.kill(); await r.over; w.close(); }
});
test("no more may be open than the feed's policy allows; and on mainnet a room starts from nothing", { timeout: 60_000 }, async () => {
  await Promise.all(([[{ cap: 100_000_000n }, (usd: number) => usd === 100], [{ genesis: GENESIS_HASH.mainnet }, (usd: number) => usd < 0.01]] as const).map(async ([made, right]) => { const w = await world(1, false, made), r = run(w.env); try { await r.listen(); const usd = Number((await r.order(w.ids[0]!)).t?.capUsd) / 1e6; assert.ok(right(usd), `$${usd}`); } finally { r.me.p.kill(); await r.over; w.close(); } }));
});
/** the limit a side, in dollars, once it says `right` (or what it says after 20 s) */
async function limit(env: Record<string, string>, id: string, right: (usd: number) => boolean) {
  const r = run(env); try {
    await r.listen(); let usd = NaN; for (const end = Date.now() + 20_000; Date.now() < end && !right(usd); await sleep(200)) usd = Number((await r.order(id)).t?.capUsd) / 1e6; return usd;
  } finally { r.me.p.kill(); await r.over; }
}
test("where the money is not real a side holds a tenth of the depth at once, and the four settings move that; on mainnet they move nothing", { timeout: 120_000 }, async () => {
  const loose = { OF_ROOM_SHARE: "10", OF_ROOM_MOST_USD: "1000000000", OF_ROOM_LEAST_USD: "1000000", OF_ROOM_RISE: "1000000000" };
  await Promise.all(([
    [{}, {}, (usd: number) => usd === 40_000], // a tenth of the $400,000 that counts in these pools: no fee weighing, no $20,000, under the feed's own $100,000
    [{}, { OF_ROOM_MOST_USD: "300" }, (usd: number) => usd === 300],
    [{}, { OF_ROOM_SHARE: "0.001" }, (usd: number) => usd > 200 && usd < 1_000],
    [{}, { OF_ROOM_SHARE: "0", OF_ROOM_LEAST_USD: "700" }, (usd: number) => usd === 700],
    [{}, { OF_ROOM_RISE: "0.1" }, (usd: number) => usd === 200], // a warm-up, from nothing: at first the floor stands alone
    [{ genesis: GENESIS_HASH.mainnet }, loose, (usd: number) => usd < 0.01],
  ] as const).map(async ([made, set, right]) => {
    const w = await world(1, false, { cap: 100_000_000_000n, ...made }); try { const usd = await limit({ ...w.env, ...set }, w.ids[0]!, right); assert.ok(right(usd), `${JSON.stringify(set)}: $${usd}`); } finally { w.close(); }
  }));
});
test("what the feed remembers of the depth carries its chain and whether its money is real", { timeout: 60_000 }, async () => {
  const w = await world(1, false, { genesis: DEVNET_GENESIS }), r = run(w.env); try {
    await r.listen(); const file = `${w.env.OF_MARKETS}.room`; for (const end = Date.now() + 20_000; !fs.existsSync(file) && Date.now() < end; ) await sleep(100);
    const mark = (JSON.parse(fs.readFileSync(file, "utf8")) as { mark: string }).mark; assert.ok(mark.startsWith(`${DEVNET_GENESIS} true `), mark);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
/** a chain of 400 ms a slot and robots that post to it: the last post of feed `i` is `age[i]` slots behind, and of one without an age it stays where it is */
function robots(w: Awaited<ReturnType<typeof world>>) {
  let born = Date.now(); const age: (number | undefined)[] = w.feeds.map(() => 10);
  const post = (i: number, at: number) => { const a = w.accounts.get(w.feeds[i]!.event.f) as { data: string[] }, d = Buffer.from(a.data[0]!, "base64"); d.writeBigUInt64LE(BigInt(at), 24); a.data[0] = d.toString("base64"); };
  const step = () => { w.chain.slot = 1_000_000 + Math.floor((Date.now() - born) / 400); age.forEach((a, i) => { if (a !== undefined) post(i, w.chain.slot - a); }); };
  let timer: NodeJS.Timeout | undefined; const go = () => { step(); timer = setInterval(step, 100); }, stop = () => clearInterval(timer); go();
  /** the chain goes on until the last post of feed `i` is `a` slots behind: a chain never takes a post back */
  const behind = (i: number, a: number) => { const is = Number(Buffer.from((w.accounts.get(w.feeds[i]!.event.f) as { data: string[] }).data[0]!, "base64").readBigUInt64LE(24)); born -= Math.max(0, a - (w.chain.slot - is)) * 400; step(); };
  return { age, go, post, /** they go on posting, each post so old */ lag: (i: number, a: number) => { age[i] = a; behind(i, a); }, /** the chain that is shown stands still */ stop, /** they post no more, and their last post is so old now */ silent: (i: number, old: number) => { age[i] = undefined; behind(i, old); } };
}
/** the room a side that comes with the price for an order in market `i`: the floor of $200, or nothing. A price comes either way */
const roomOf = (w: Awaited<ReturnType<typeof world>>, r: ReturnType<typeof run>) => { const room = async (i: number) => { const { t } = await r.order(w.ids[i]!); assert.ok(t, `market ${i}: no price. ${r.me.out}`); assert.ok(BigInt(t.px) > 0n); return t.capUsd; }; return { room, turns: async (i: number, to: string, what: string) => { let is = ""; for (const end = Date.now() + 15_000; (is = await room(i)) !== to; await sleep(200)) assert.ok(Date.now() < end, `${what}: room ${is}`); }, stays: async (i: number, to: string, ms: number, what: string) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) assert.equal(await room(i), to, what); } }; };
const OPEN = "200000000", SHUT = "0";
test("a market offers room while the last post of its robots is at most 150 slots old, whatever its price does, also after a start", { timeout: 90_000 }, async () => {
  const w = await world(2), bots = robots(w), env = { ...w.env, OF_ROOM_SHARE: "0" }; let r = run(env); try {
    await r.listen(); let o = roomOf(w, r); await o.turns(0, OPEN, "a price at rest, posted"); await o.turns(1, OPEN, "the other one");
    bots.lag(1, 120); await o.stays(1, OPEN, 12_000, "posts that are 120 slots old and go on coming"); bots.age[1] = 10;
    bots.silent(0, 151); await o.turns(0, SHUT, "its robots are silent"); assert.equal(await o.room(1), OPEN, "the other one is not touched");
    bots.age[0] = 10; await o.turns(0, OPEN, "they post again");
    bots.silent(0, 151); r.me.p.kill(); await r.over; r = run(env); await r.listen(); o = roomOf(w, r);
    assert.equal(await o.room(0), SHUT, "the first price after a start"); assert.equal(await o.room(1), OPEN, "a start closes no market whose robots post");
  } finally { bots.stop(); r.me.p.kill(); await r.over; w.close(); }
});
test("a post grows old also while the node stands still or does not show the price feed; while the lists of pools hang or the robots' files are not there it is read all the same", { timeout: 180_000 }, async () => {
  const w = await world(1), bots = robots(w); bots.age[0] = 130; const r = run({ ...w.env, OF_ROOM_SHARE: "0" }); try {
    await r.listen(); const o = roomOf(w, r); await o.turns(0, OPEN, "20 slots to go");
    bots.stop(); await o.turns(0, SHUT, "the node stands still"); bots.go(); await o.turns(0, OPEN, "it goes on");
    bots.age[0] = 20; await sleep(3_500); w.chain.feeds = "refused"; await o.stays(0, OPEN, 4_000, "not shown for 4 s, and the post was young"); w.chain.feeds = "shown";
    bots.lag(0, 130); await sleep(3_500); w.chain.feeds = "refused"; await o.turns(0, SHUT, "not shown for longer than the post had left"); w.chain.feeds = "shown"; await o.turns(0, OPEN, "shown again");
    bots.age[0] = 100; await sleep(3_500); w.chain.pools = "hangs"; await o.stays(0, OPEN, 30_000, "the lists of pools and relays hang"); w.chain.pools = "shown";
    bots.lag(0, 120); await sleep(3_500); fs.rmSync(w.env.OF_FEEDS); await o.stays(0, OPEN, 11_000, "the robots' files are gone, their posts go on"); bots.silent(0, 151); await o.turns(0, SHUT, "silent, and their files gone");
  } finally { bots.stop(); r.me.p.kill(); await r.over; w.close(); }
});
test("behind a relay, which says with the accounts the slot of their oldest write, a post's age is the chain's all the same, also after a start", { timeout: 120_000 }, async () => {
  const w = await world(2), bots = robots(w), env = { ...w.env, OF_ROOM_SHARE: "0" }; w.chain.relay = true; bots.silent(0, 3_000); let r = run(env); try {
    await r.listen(); let o = roomOf(w, r); await o.turns(1, OPEN, "its robots post"); await o.turns(0, SHUT, "the other one's are silent for long"); await o.stays(1, OPEN, 6_000, "beside a silent one");
    bots.silent(1, 151); await o.turns(1, SHUT, "now its robots are silent too"); r.me.p.kill(); await r.over; r = run(env); await r.listen(); o = roomOf(w, r);
    assert.equal(await o.room(0), SHUT, "the first price after a start"); assert.equal(await o.room(1), SHUT, "the first price after a start, the one silent since a moment");
  } finally { bots.stop(); r.me.p.kill(); await r.over; w.close(); }
});
test("an older post than one that was shown opens nothing again, a post from far beyond the chain's slot is not believed, and without the chain's slot a post grows old", { timeout: 120_000 }, async () => {
  const w = await world(1), bots = robots(w), r = run({ ...w.env, OF_ROOM_SHARE: "0" }); try {
    await r.listen(); const o = roomOf(w, r); await o.turns(0, OPEN, "posted"); bots.silent(0, 151); await o.turns(0, SHUT, "silent");
    bots.stop(); w.chain.slot -= 400; bots.post(0, w.chain.slot - 10); await o.stays(0, SHUT, 7_000, "a node that is 400 slots behind answers");
    bots.age[0] = 10; bots.go(); await o.turns(0, OPEN, "posted again");
    bots.stop(); bots.post(0, w.chain.slot + 1_000_000); await sleep(4_000); bots.age[0] = 10; bots.go(); bots.lag(0, 120); await o.stays(0, OPEN, 12_000, "posts go on after one from far beyond");
    bots.lag(0, 130); await sleep(3_500); w.chain.slots = "refused"; await o.turns(0, SHUT, "the slot is not said for longer than the post had left"); w.chain.slots = "shown"; await o.turns(0, OPEN, "said again");
  } finally { bots.stop(); r.me.p.kill(); await r.over; w.close(); }
});
test("a setting that is no finite number in its range: it does not start", { timeout: 60_000 }, async () => {
  const bad: [Record<string, string>, RegExp][] = [[{ OF_ROOM_SHARE: "much" }, /OF_ROOM_SHARE is not a number/], [{ OF_ROOM_SHARE: "2" }, /OF_ROOM_SHARE is not/], [{ OF_ROOM_LEAST_USD: "Infinity" }, /OF_ROOM_LEAST_USD is not/], [{ OF_ROOM_MOST_USD: "Infinity" }, /OF_ROOM_MOST_USD is not/], [{ OF_ROOM_RISE: "-1" }, /OF_ROOM_RISE is not/], [{ OF_ROOM_MOST_USD: "100" }, /under the floor/]];
  await Promise.all(bad.map(async ([set, why]) => { const w = await world(1), r = run({ ...w.env, ...set }), end = setTimeout(() => r.me.p.kill(), 20_000); try { assert.equal(await r.over, 1, `${JSON.stringify(set)}: ${r.me.out}`); assert.match(r.me.out, why); } finally { clearTimeout(end); r.me.p.kill(); w.close(); } }));
});
test("it does not start with two providers, two of one operator, a key in an address, or a chain that does not answer; and tells no key", { timeout: 60_000 }, async () => {
  const w = await world(1), at = (list: object[], n: number) => ({ ...w.env, OF_PROVIDERS: w.file(`bad${n}.json`, list) }), three = JSON.parse(fs.readFileSync(w.env.OF_PROVIDERS, "utf8")) as { url: string }[]; w.chain.refuses = true;
  try {
    await Promise.all(([[three.slice(0, 2), /exactly three/], [[...three.slice(0, 2), { url: three[0]!.url }], /same operator/], [[...three.slice(0, 2), { url: `https://a.example/?api-key=${KEYS[2]}` }], /key in its url/], [three, /chain does not answer: error 403/]] as const).map(async ([list, why], i) => {
      const r = run(at([...list], i)); assert.equal(await r.over, 1, r.me.out); assert.match(r.me.out, why); for (const k of [...KEYS, STACK]) assert.ok(!r.me.out.includes(k), r.me.out);
    }));
  } finally { w.close(); }
});
/** the feed's `Date.now` is set back by so much when it is sent SIGUSR2, and by nothing else: what waits by a clock that does not go back is not moved by it */
const setBack = (ms: number) => ["--import", `data:text/javascript,const real = Date.now; let back = 0; Date.now = () => real() - back; process.on("SIGUSR2", () => { back = ${ms}; process.stderr.write("clock set back\\n"); });`];
const BACK = 300_000, SET_BACK = setBack(BACK);
test("the machine's clock is set back by 5 minutes: the feed's prices and orders go on, and no price is given a time from the future, also not one that was on its way", { timeout: 90_000 }, async () => {
  const w = await world(2), r = run({ ...w.env, OF_ROOM_SHARE: "0" }, SET_BACK); try {
    await r.listen(); assert.ok((await r.order(w.ids[0]!)).wait < 4_500, "before");
    // an order that waits while the clock is set back: its price is from when it was asked for, by the clock as it is now
    for (const n of w.nodes) n.mode = "hangs"; await sleep(1_000); const a = Date.now(), had = r.me.ticks.length; await fetch(`http://127.0.0.1:${w.env.OF_PORT}/order?m=${w.ids[1]}`); await sleep(300); r.me.p.kill("SIGUSR2"); await until("set back", () => /clock set back/.test(r.me.out));
    // a server that connects now gets the newest line of each market again: by the clock as it is now
    const again: Tick[] = [], anew = http.get(`http://127.0.0.1:${w.env.OF_PORT}/ticks`, (res) => { let rest = ""; res.on("data", (d) => { const l = (rest + d).split("\n"); rest = l.pop()!; for (const x of l) again.push({ ...JSON.parse(x), got: Date.now() }); }); res.on("error", () => {}); }).on("error", () => {});
    await until("the lines sent again", () => again.length >= 2, 5_000); anew.destroy(); for (const t of again) assert.ok(t.at <= t.got - BACK + 5, `sent again, from the future by ${t.at - (t.got - BACK)} ms`);
    for (const n of w.nodes) n.mode = "ok";
    await until("prices", () => r.me.ticks.length >= had + 4, 9_000); await sleep(3_000);
    const since = r.me.ticks.slice(had); for (const t of since) assert.ok(t.at <= t.got - BACK + 5, `from the future by ${t.at - (t.got - BACK)} ms`);
    assert.ok(since.some((t) => t.m === w.ids[1] && t.at > a - BACK && t.at < a - BACK + 1_500), `the order that waited: ${since.filter((t) => t.m === w.ids[1]).map((t) => t.at - (a - BACK))}`);
    // and one that comes after: by the clock as it is now, a price from after it
    const from = Date.now() - BACK; await fetch(`http://127.0.0.1:${w.env.OF_PORT}/order?m=${w.ids[0]}`); await until("a price from after it", () => r.me.ticks.some((t) => t.m === w.ids[0] && t.at > from), 5_000);
    const more = r.me.ticks.length; await sleep(7_000); assert.ok(r.me.ticks.length >= more + 2 * w.ids.length, `${r.me.ticks.length - more} prices in 7 s`);
    const health = JSON.parse(await (await fetch(`http://127.0.0.1:${w.env.OF_PORT}/`)).text()) as { markets: Record<string, { ageMs: number }> }; for (const m of Object.values(health.markets)) assert.ok(m.ageMs >= 0 && m.ageMs < 10_000, `${m.ageMs}`);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
// a small step: the order servers take a time up to 5 s ahead of their own clock and count it as now (percolator-lean, orders-server/rules.ts `tickOf`), and fill an order with a price from after it arrived
for (const back of [500, 1_000, 2_000]) test(`the machine's clock is set back by ${back} ms while an order waits: the price that is found for it is one that the order servers take for it`, { timeout: 90_000 }, async () => {
  const w = await world(2), r = run({ ...w.env, OF_ROOM_SHARE: "0" }, setBack(back)); try {
    await r.listen(); assert.ok((await r.order(w.ids[0]!)).wait < 4_500, "before");
    for (const n of w.nodes) n.mode = "refuses"; await sleep(1_000); const a = Date.now(), had = r.me.ticks.length; await fetch(`http://127.0.0.1:${w.env.OF_PORT}/order?m=${w.ids[1]}`); await sleep(300); r.me.p.kill("SIGUSR2"); await until("set back", () => /clock set back/.test(r.me.out));
    // the providers answer late enough that the order's price comes when the server's clock has passed the moment at which the order arrived
    await sleep(Math.max(0, back - 1_500)); for (const n of w.nodes) n.mode = "ok";
    // a look of the robots' kind says a time 3.6 s before it was asked for, by the clock after the step: none that says a time after `a` can be here before `a + back + 3600`. So this is the price that was asked for the order
    const now = (t: Tick) => t.got - back, takes = (t: Tick) => t.m === w.ids[1] && t.got < a + back + 3_600 && t.at <= now(t) + 5_000 && Math.min(t.at, now(t)) > a;
    await until("a price that the servers take for the order that waited", () => r.me.ticks.slice(had).some(takes), 6_000);
    // a server that connects now is sent no time from the future
    const again: Tick[] = [], anew = http.get(`http://127.0.0.1:${w.env.OF_PORT}/ticks`, (res) => { let rest = ""; res.on("data", (d) => { const l = (rest + d).split("\n"); rest = l.pop()!; for (const x of l) again.push({ ...JSON.parse(x), got: Date.now() }); }); res.on("error", () => {}); }).on("error", () => {});
    await until("the lines sent again", () => again.length >= 2, 5_000); anew.destroy(); for (const t of again) assert.ok(t.at <= now(t) + 5, `sent again, from the future by ${t.at - now(t)} ms`);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
test("a time that is given out later is the one the machine's clock had, and after the clock is set back or forward it is never later than that moment was", () => {
  let wall = 1_000_000, passed = 50; const mark = moment(() => wall, () => passed), at = mark(); assert.equal(at(), 1_000_000); wall += 4_000; passed += 4_000; assert.equal(at(), 1_000_000, "a clock that goes on");
  wall -= 300_000; assert.equal(at(), 1_000_000 - 300_000, "set back: as far back as the clock"); wall += 900_000; assert.equal(at(), 1_000_000, "set forward: not newer than it was");
  const after = mark(); assert.equal(after(), wall); passed += 10; wall += 10; assert.equal(after(), wall - 10);
  const fresh = mark(), is = wall; passed += 1.9; wall += 1; assert.equal(fresh(), is, "2 ms apart is no step: the two clocks are read in whole and in parts of a ms");
});
