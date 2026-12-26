import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Keypair, PublicKey } from "@solana/web3.js";
import { RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";
import { PUMPSWAP_GLOBAL, PUMPSWAP_PROGRAM, WHIRLPOOL_PROGRAM } from "./lean/pushfeed/sources/pool.ts";
import { SOL_MINT, SOL_USD_LEG, USDC_MINT } from "./lean/pushfeed/user-policy.ts";

/** a node that repeats the path of a request in what it answers */
const echo = async (good: () => boolean) => {
  const s = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => { r.setHeader("content-type", "application/json"); if (!good()) { r.statusCode = 401; return r.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32401, message: `bad key in ${q.url}` } })); } const j = JSON.parse(b); r.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: j.method === "getGenesisHash" ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" : [] })); }); });
  s.on("upgrade", (_q, socket) => socket.destroy()); await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok)); return { port: (s.address() as AddressInfo).port, close: () => { s.close(); s.closeAllConnections(); } };
};
test("the service writes no key to its log, when a node repeats it in an error: at the start, and later", { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-feed-")), key = () => Keypair.generate().publicKey.toBase58(), f = (n: string, v: unknown) => { const p = path.join(dir, n); fs.writeFileSync(p, JSON.stringify(v)); return p; };
  const env = { OF_MANIFEST: f("m.json", { programs: { risk_controller: { id: key() }, feed_relay: { id: key() } }, singletons: {} }), OF_FEEDS: f("f.json", { feeds: [] }), OF_PORT: "0" };
  await Promise.all([0, 1].map(async (from) => {
    const secret = `m4de-up-t0ken-${from}`; let n = 0, out = ""; const node = await echo(() => n++ < from), url = `http://127.0.0.1:${node.port}/v2/${secret}`;
    const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-orders-feed.ts"], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, ...env, OF_MARKETS: path.join(dir, `${from}.json`), OF_RPC_URL: url, OF_POOL_RPC_URL: `${url},http://127.0.0.1:${node.port}/?token=${secret}` } }); const over = new Promise((ok) => p.on("exit", ok));
    await new Promise<void>((ok) => { const see = (d: Buffer) => { out += d; if (/bad key in \S+/.test(out)) ok(); }; p.stdout.on("data", see); p.stderr.on("data", see); void over.then(() => ok()); }); if (from) p.kill(); await over; node.close();
    assert.match(out, /bad key in/, out); assert.ok(!out.includes(secret), out);
  }));
  fs.rmSync(dir, { recursive: true });
});

/* ---- the real process against made-up nodes: JSON-RPC and websocket ---- */
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms)), SLOT = 200, T0 = Date.now() - 5_000 * SLOT, runs = () => Math.floor((Date.now() - T0) / SLOT);
interface Mock { url: string; calls: number[]; keys: Set<string>; mode: "ok" | "refuses" | "breaks"; ahead: number; /** its answers are of so many slots ago */ behind: number; close: () => void }
async function world(count: number) {
  const web3 = createRequire(createRequire(import.meta.url).resolve("@solana/web3.js"))("ws") as { WebSocketServer?: new (o: object) => never; Server: new (o: object) => never }, WS = (web3.WebSocketServer ?? web3.Server) as unknown as new (o: object) => { on(e: string, f: (w: never, q: http.IncomingMessage) => void): void; close(): void };
  const K = () => Keypair.generate().publicKey, b = (k: PublicKey | string) => new PublicKey(k).toBuffer(), rc = K(), rp = K(), TK = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", acc = new Map<string, { owner: string; data: Buffer }>(), cfgs: unknown[] = [], relays: unknown[] = [], feeds: unknown[] = [], ids: string[] = [], solVaults: string[] = [];
  const js = (a: { owner: string; data: Buffer }) => ({ owner: a.owner, lamports: 1, executable: false, rentEpoch: 0, data: [a.data.toString("base64"), "base64"] }), of = (n: number, f: (d: Buffer) => void) => { const d = Buffer.alloc(n); f(d); return d; }, coin = (mint: PublicKey | string, n: bigint) => ({ owner: TK, data: of(165, (d) => { b(mint).copy(d); d.writeBigUInt64LE(n, 64); }) });
  acc.set(PUMPSWAP_GLOBAL, { owner: PUMPSWAP_PROGRAM, data: of(200, (d) => Buffer.from([149, 8, 156, 202, 160, 252, 176, 217]).copy(d)) });
  acc.set(SOL_USD_LEG.pool, { owner: WHIRLPOOL_PROGRAM, data: of(653, (d) => { Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); d.writeBigUInt64LE(10n ** 15n, 49); const q = BigInt(Math.round(Math.sqrt(0.2) * 2 ** 64)); d.writeBigUInt64LE(q & (2n ** 64n - 1n), 65); d.writeBigUInt64LE(q >> 64n, 73); b(SOL_MINT).copy(d, 101); b(K()).copy(d, 133); b(USDC_MINT).copy(d, 181); b(K()).copy(d, 213); }) });
  for (let i = 0; i < count; i++) { const id = K(), market = K(), feed = K(), pool = K(), va = K(), vb = K(), mint = K(); ids.push(id.toBase58()); solVaults.push(vb.toBase58());
    cfgs.push({ pubkey: id.toBase58(), account: js({ owner: rc.toBase58(), data: of(RC_CFG_SIZE, (c) => { c.writeUInt32LE(0x43524c50, 0); c[7] = 8; for (const o of [8, 40, 104]) b(K()).copy(c, o); b(market).copy(c, 72); }) }) }); relays.push({ pubkey: K().toBase58(), account: js({ owner: rp.toBase58(), data: of(352, (r) => { r.writeUInt32LE(0x594c5246, 0); r[4] = 3; r[5] = 4; r[6] = 1; b(feed).copy(r, 72); b(market).copy(r, 232); }) }) });
    acc.set(pool.toBase58(), { owner: PUMPSWAP_PROGRAM, data: of(301, (p) => { Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]).copy(p); b(mint).copy(p, 43); b(SOL_MINT).copy(p, 75); b(va).copy(p, 139); b(vb).copy(p, 171); }) }); acc.set(va.toBase58(), coin(mint, 10n ** 13n)); acc.set(vb.toBase58(), coin(SOL_MINT, 10n ** 12n)); acc.set(feed.toBase58(), { owner: K().toBase58(), data: Buffer.alloc(8) });
    feeds.push({ event: { pf: 1, op: "feed", f: feed.toBase58(), m: mint.toBase58(), s: "TST", d: 6, u: -9, p: [["ps", pool.toBase58(), "SOL"]], t: "thin", g: [] } }); }
  /** web3.js puts the websocket one port above the other one */
  const node = async (path_: string): Promise<Mock> => { for (;;) { const me: Mock = { url: "", calls: [], keys: new Set(), mode: "ok", ahead: 0, behind: 0, close: () => {} };
    const s = http.createServer((q, r) => { let t = ""; q.on("data", (d) => (t += d)); q.on("end", () => { const j = JSON.parse(t); r.setHeader("content-type", "application/json"); if (j.method === "getMultipleAccounts") { me.calls.push(Date.now()); (j.params[0] as string[]).forEach((k) => me.keys.add(k)); if (me.mode === "refuses") { r.statusCode = 429; return r.end(`too many for ${q.url}`); } if (me.mode === "breaks") { r.statusCode = 500; return r.end(`broken at ${q.url}`); } }
      const result = j.method === "getGenesisHash" ? K().toBase58() : j.method === "getMultipleAccounts" ? { context: { slot: runs() - 1 - me.behind }, value: j.params[0].map((k: string) => { const a = acc.get(k); return a ? js(a) : null; }) } : j.method === "getProgramAccounts" ? (j.params[0] === rc.toBase58() ? cfgs : relays) : null; setTimeout(() => r.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result })), 20); }); });
    const port = 20_000 + Math.floor(Math.random() * 20_000) * 2; if (!(await new Promise<boolean>((ok) => { s.once("error", () => ok(false)); s.listen(port, "127.0.0.1", () => ok(true)); }))) continue;
    const up = http.createServer(); if (!(await new Promise<boolean>((ok) => { up.once("error", () => ok(false)); up.listen(port + 1, "127.0.0.1", () => ok(true)); }))) { s.close(); continue; }
    new WS({ server: up }).on("connection", (w: { on: (e: string, f: (m: unknown) => void) => void; send: (x: string) => void }) => { let last = 0; const subs: number[] = []; w.on("error", () => {}); w.on("message", (m) => { const j = JSON.parse(String(m)); if (j.id === undefined) return; if (j.method === "slotsUpdatesSubscribe") subs.push(j.id); w.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: j.method === "slotsUpdatesSubscribe" ? 7 : 8 })); });
      const iv = setInterval(() => { const n = runs(); if (n === last || !subs.length) return; last = n; w.send(JSON.stringify({ jsonrpc: "2.0", method: "slotsUpdatesNotification", params: { subscription: 7, result: { type: "firstShredReceived", slot: n + me.ahead, timestamp: Date.now() } } })); }, 5); w.on("close", () => clearInterval(iv)); });
    me.url = `http://127.0.0.1:${port}/${path_}`; me.close = () => { for (const x of [s, up]) { x.close(); x.closeAllConnections(); } }; return me; } };
  return { ids, solVaults, acc, coin, node, files: (dir: string) => { const f = (n: string, v: unknown) => { const p = path.join(dir, n); fs.writeFileSync(p, JSON.stringify(v)); return p; }; return { OF_MANIFEST: f("m.json", { programs: { risk_controller: { id: rc.toBase58() }, feed_relay: { id: rp.toBase58() } }, singletons: { relayRoot: "x", pushSet: "y" } }), OF_FEEDS: f("f.json", { feeds }), OF_MARKETS: path.join(dir, "k.json") }; } };
}
test("the real process: orders are served by the second node when the first one refuses, an ear is heard and never read, an order goes before the others, the least depth outlives a restart, the watch starts it anew, and no key is in the log", { timeout: 180_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-feed-")), w = await world(4), KEYS = ["st4ck-node-key", "f1rst", "sec0nd-n0de-key", "e4r-n0de-key"], [stack, one, two, ear] = await Promise.all(KEYS.map((k, i) => w.node(i ? `?k=${k}` : `v2/${k}`))) as [Mock, Mock, Mock, Mock], port = 20_000 + Math.floor(Math.random() * 40_000), files = w.files(dir); let out = "";
  const ticks: { m: string; at: number; px: string; capUsd: string; got: number }[] = [], start = async () => { const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-orders-feed.ts"], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, ...files, OF_PORT: `${port}`, OF_READS: "3", OF_RPC_URL: stack.url, OF_POOL_RPC_URL: `${one.url},${two.url},${ear.url}|0` } }); p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    const n = ticks.length; for (let ok = false; !ok; ) { ok = await new Promise<boolean>((done) => http.get(`http://127.0.0.1:${port}/ticks`, (r) => { done(true); let rest = ""; r.on("data", (d) => { const l = (rest + d).split("\n"); rest = l.pop()!; for (const x of l) ticks.push({ ...JSON.parse(x), got: Date.now() }); }); r.on("error", () => {}); }).on("error", () => done(false))); if (!ok) await sleep(200); } while (ticks.length < n + 4) await sleep(50); return p; };
  /** how long each order waited for a price from after it came */
  const orders = async (n: number, ids = w.ids) => { const waits: number[] = []; for (let i = 0; i < n; i++) { const m = ids[i % ids.length]!, a = Date.now(); await fetch(`http://127.0.0.1:${port}/order?m=${m}`); let t; while (!(t = ticks.find((x) => x.m === m && x.at > a)) && Date.now() - a < 2_500) await sleep(20); waits.push(t ? t.got - a : Infinity); } return waits; };
  let p = await start(); try {
    assert.ok((await orders(8)).every((x) => x < 1_700), "both nodes are well"); assert.equal(ear.calls.length, 0, "an ear is not read"); assert.ok(one.calls.length > two.calls.length);
    const n = two.calls.length; one.mode = "refuses"; await sleep(300); const waits = await orders(8); assert.ok(waits.every((x) => x < 1_700), `${waits}`); assert.ok(two.calls.length > n + 5, "the second one answers"); assert.match(out, /too many for \S*\*\*\*/, "what the node says is told, without the key"); one.mode = "ok"; stack.mode = "breaks"; for (let i = 0; i < 80 && !/markets: .*broken at/.test(out); i++) await sleep(100); stack.mode = "ok"; assert.match(out, /markets: .*broken at \S*\*\*\*/);
    two.ahead = 5_000; assert.ok((await orders(6)).every((x) => x < 1_700), "the second one names slots that can not be: the other two know better"); two.ahead = 0;
    await sleep(10_500); const file = `${files.OF_MARKETS}.depths`, kept = JSON.parse(fs.readFileSync(file, "utf8")); assert.equal(Object.keys(kept).length, 4); const hour = Math.floor(Date.now() / 3_600_000) - 2; for (const k of Object.keys(kept)) kept[k] = [{ t: hour, v: 123 }]; p.kill(); await new Promise((ok) => p.once("exit", ok)); fs.writeFileSync(file, JSON.stringify(kept));
    p = await start(); assert.ok((await orders(4)).every((x) => x < 1_700)); const anew = async () => (await (await fetch(`http://127.0.0.1:${port}/`)).json() as { anew: number }).anew; assert.equal(await anew(), 0);
    // both answer with a state of 8 s ago, so no price is newer than the order: after 10 s the nodes are set up anew
    one.behind = two.behind = 40; void orders(1); await sleep(13_500); assert.equal(await anew(), 1); one.behind = two.behind = 0; await sleep(4_000); assert.ok((await orders(6)).every((x) => x < 1_700), "and orders are served again"); for (const k of w.ids) assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8"))[k][0], { t: hour, v: 123 }, "the least of the last day is kept");
    assert.match(out, /node 1 of 2 left alone/); for (const k of KEYS) assert.ok(!out.includes(k), out);
  } finally { p.kill(); for (const x of [stack, one, two, ear]) x.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
