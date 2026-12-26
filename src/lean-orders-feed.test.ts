/** The real process of the orders feed against made providers and a made chain. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { Keypair, PublicKey } from "@solana/web3.js";
import { RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";
import { GENESIS_HASH } from "./rpc-failover.ts";
import { V2_SIZE, PFR2 } from "./lean/pushfeed/feed.ts";
import { fakeProvider, pumpPools, type Provider } from "./lean/price/testkit.ts";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms)), KEYS = ["ab12", "k9x2short", "SECRET-with.dots_and-dashes"], STACK = "st4ck-node-key", CAP = 5_000_000_000n;
const K = () => Keypair.generate().publicKey, put = (d: Buffer, k: PublicKey, o: number) => { k.toBuffer().copy(d, o); };
/** a stack with `n` markets, a chain that quotes its own address when it refuses, three providers */
async function world(n: number, own = false, made: { cap?: bigint; genesis?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-feed-")), file = (f: string, v: unknown) => { const p = path.join(dir, f); fs.writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v), { mode: 0o600 }); return p; };
  const rc = K(), rp = K(), mints = Array.from({ length: n }, () => K().toBase58()), pools = pumpPools(mints.map((mint, i) => ({ mint, usd: 0.05 * (i + 1) }))), cfgs: object[] = [], relays: object[] = [], feeds: object[] = [], ids: string[] = [], accounts = new Map<string, object>();
  const js = (owner: PublicKey, size: number, f: (d: Buffer) => void) => { const d = Buffer.alloc(size); f(d); return { owner: owner.toBase58(), lamports: 1, executable: false, rentEpoch: 0, data: [d.toString("base64"), "base64"] }; };
  mints.forEach((mint, i) => {
    const id = K(), market = K(), feed = K(); ids.push(id.toBase58());
    cfgs.push({ pubkey: id.toBase58(), account: js(rc, RC_CFG_SIZE, (c) => { c.writeUInt32LE(0x43524c50, 0); c[7] = 8; for (const o of [8, 40, 104]) put(c, K(), o); put(c, market, 72); }) });
    relays.push({ pubkey: K().toBase58(), account: js(rp, 352, (r) => { r.writeUInt32LE(0x594c5246, 0); r[4] = 3; r[5] = 4; r[6] = 1; put(r, feed, 72); put(r, market, 232); }) });
    accounts.set(feed.toBase58(), js(K(), V2_SIZE, (b) => { b.writeUInt32LE(PFR2, 0); b.writeUInt32LE(0x41444650, 32); b.writeBigUInt64LE(made.cap ?? CAP, 528); }));
    feeds.push({ event: { pf: 1, op: "feed", f: feed.toBase58(), m: mint, s: "TST", d: 6, u: -9, p: [["ps", pools.at[i]!, "SOL"]], t: "thin", g: [] } });
  });
  const chain = { refuses: false }, stack = http.createServer((q, r) => { let t = ""; q.on("data", (d) => (t += d)); q.on("end", () => {
    const j = JSON.parse(t); r.setHeader("content-type", "application/json"); if (chain.refuses) { r.statusCode = 403; r.end(`bad key in ${q.url}`); return; }
    const result = j.method === "getGenesisHash" ? made.genesis ?? K().toBase58() : j.method === "getProgramAccounts" ? (j.params[0] === rc.toBase58() ? cfgs : relays) : { context: { slot: 1 }, value: j.params[0].map((k: string) => accounts.get(k) ?? null) }; r.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
  }); }); await new Promise<void>((ok) => stack.listen(0, "127.0.0.1", ok));
  const seen = KEYS.map(() => (own ? new Map(pools.accounts) : pools.accounts)), nodes = await Promise.all(KEYS.map((k, i) => fakeProvider(seen[i]!, k))) as [Provider, Provider, Provider];
  const env = { OF_MANIFEST: file("m.json", { programs: { risk_controller: { id: rc.toBase58() }, feed_relay: { id: rp.toBase58() } }, singletons: { relayRoot: "x", pushSet: "y" } }), OF_FEEDS: file("f.json", { feeds }), OF_MARKETS: path.join(dir, "markets.json"), OF_RPC_URL: `http://127.0.0.1:${(stack.address() as AddressInfo).port}/v2/${STACK}`, OF_PORT: `${20_000 + Math.floor(Math.random() * 40_000)}`, OF_PROVIDERS: file("p.json", nodes.map((x, i) => ({ url: x.url, header: "x-api-key", keyFile: file(`k${i}`, KEYS[i]!) }))) };
  return { dir, ids, pools, seen, nodes, chain, env, file, close: () => { for (const x of nodes) x.close(); stack.close(); stack.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
type Tick = { m: string; at: number; px: string; long: string; short: string; capUsd: string; got: number };
function run(env: Record<string, string>) {
  const me = { out: "", ticks: [] as Tick[], p: spawn(process.execPath, ["--import", "tsx/esm", "src/lean-orders-feed.ts"], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", ...env } }) }, over = new Promise<number | null>((ok) => me.p.on("close", ok)); for (const s of [me.p.stdout, me.p.stderr]) s.on("data", (d) => { me.out += d; });
  const listen = async () => { while (!/ up\n/.test(me.out)) { assert.equal(me.p.exitCode, null, me.out); await sleep(50); } await new Promise<void>((ok) => http.get(`http://127.0.0.1:${env.OF_PORT}/ticks`, (r) => { ok(); let rest = ""; r.on("data", (d) => { const l = (rest + d).split("\n"); rest = l.pop()!; for (const x of l) me.ticks.push({ ...JSON.parse(x), got: Date.now() }); }); r.on("error", () => {}); })); };
  /** how long an order waits for a price from after it came; Infinity = more than 9 s */
  const order = async (m: string) => { const a = Date.now(); await fetch(`http://127.0.0.1:${env.OF_PORT}/order?m=${m}`); for (;;) { const t = me.ticks.find((x) => x.m === m && x.at > a); if (t) return { wait: t.got - a, t }; if (Date.now() - a > 9_000) return { wait: Infinity, t: undefined }; await sleep(20); } };
  return { me, over, listen, order };
}

test("orders are filled on a state from after they came, also when any one provider refuses, hangs or lags; two away: no price; no key anywhere", { timeout: 90_000 }, async () => {
  const w = await world(4), r = run(w.env); try {
    await r.listen(); const first = await Promise.all(w.ids.map(r.order)); first.forEach(({ wait, t }, i) => { assert.ok(wait < 4_500, `${wait}`); assert.equal(t!.px, `${50_000_000 * (i + 1)}`); assert.equal(t!.long, t!.px); assert.equal(t!.capUsd, "200000000", "a room starts from nothing, on devnet at $200"); });
    const rows = JSON.parse(fs.readFileSync(w.env.OF_MARKETS, "utf8")) as { pool: { cfg: string } }[]; assert.deepEqual(rows.map((x) => x.pool.cfg), w.ids);
    for (const i of [0, 1, 2]) for (const how of ["refuses", "hangs", "lags"] as const) {
      if (how === "lags") w.nodes[i]!.behind = 50; else w.nodes[i]!.mode = how; await sleep(100); w.pools.move(i, 1 + i); await sleep(900); const got = await Promise.all(w.ids.slice(0, 2).concat(w.ids[i]!).map(r.order)); got.forEach(({ wait }) => assert.ok(wait < 5_500, `node ${i + 1} ${how}: ${wait} ms`)); assert.equal(got[2]!.t!.px, `${(1 + i) * 1e9}`); w.nodes[i]!.mode = "ok"; w.nodes[i]!.behind = 0;
    }
    w.chain.refuses = true; w.nodes[0].mode = "refuses"; w.nodes[2].mode = "refuses"; await sleep(3_500); assert.equal((await r.order(w.ids[0]!)).wait, Infinity, "two away"); const health = await (await fetch(`http://127.0.0.1:${w.env.OF_PORT}/`)).text(); assert.equal(JSON.parse(health).nodes.length, 3);
    assert.match(r.me.out, /markets: error 403/); for (const k of [...KEYS, STACK]) assert.ok(!(r.me.out + health + fs.readdirSync(w.dir).filter((f) => f.startsWith("markets")).map((f) => fs.readFileSync(path.join(w.dir, f), "utf8")).join()).includes(k), k);
  } finally { r.me.p.kill(); await r.over; w.close(); }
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
test("it does not start with two providers, two of one operator, a key in an address, or a chain that does not answer; and tells no key", { timeout: 60_000 }, async () => {
  const w = await world(1), at = (list: object[], n: number) => ({ ...w.env, OF_PROVIDERS: w.file(`bad${n}.json`, list) }), three = JSON.parse(fs.readFileSync(w.env.OF_PROVIDERS, "utf8")) as { url: string }[]; w.chain.refuses = true;
  try {
    await Promise.all(([[three.slice(0, 2), /exactly three/], [[...three.slice(0, 2), { url: three[0]!.url }], /same operator/], [[...three.slice(0, 2), { url: `https://a.example/?api-key=${KEYS[2]}` }], /key in its url/], [three, /chain does not answer: error 403/]] as const).map(async ([list, why], i) => {
      const r = run(at([...list], i)); assert.equal(await r.over, 1, r.me.out); assert.match(r.me.out, why); for (const k of [...KEYS, STACK]) assert.ok(!r.me.out.includes(k), r.me.out);
    }));
  } finally { w.close(); }
});
