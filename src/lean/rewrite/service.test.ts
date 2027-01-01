/** The entry point and the service script: what they refuse before anything is read from a cluster or signed. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { Keypair } from "@solana/web3.js";
import { Connection } from "@solana/web3.js";
import * as entry from "./main.js";
import { patient, watchUrl } from "./main.js";
import { Watch } from "./watch.js";
import { wsNode } from "./e2e/wsnode.js";

const ROOT = path.resolve(import.meta.dirname, "../../.."), key = () => Keypair.generate().publicKey.toBase58();
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "lean-rewrite-")), manifest = (o: Record<string, unknown> = {}) => { const f = path.join(dir(), "manifest.json"); fs.writeFileSync(f, JSON.stringify({ network: "devnet", coreRules: "rewrite-v1", genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", dex: key(), programs: { percolator: { id: key() } }, markets: {}, ...o }, null, 1)); return f; };
// nothing of the caller's environment decides here; port 9 answers nobody
const run = (cmd: string, args: string[], env: Record<string, string>) => { const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, LEAN_RPC_URL: "http://127.0.0.1:9", LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: "/nowhere/key.json", ...env } }); return { code: r.status, text: `${r.stdout}${r.stderr}` }; };
const keeper = (env: Record<string, string>, ...args: string[]) => run("node", ["--import", "tsx/esm", "src/lean-keeper.ts", ...args], env), service = (env: Record<string, string>) => run("bash", ["scripts/lean-rewrite.sh"], { SVC_DIR: dir(), ...env });

test("coreRules rewrite-v1 starts the keeper of the rewritten Core; live without a journal is refused before the network is asked", () => {
  const r = keeper({ LEAN_STACK_MANIFEST: manifest() }, "--live"); assert.notEqual(r.code, 0); assert.match(r.text, /rewrite keeper mode: LIVE/); assert.match(r.text, /refusing to run LIVE without an in-flight journal/);
});
test("a manifest of another cluster, a launcher without its cfg and the retired long/short settings are refused", () => {
  for (const [env, why] of [[{ LEAN_STACK_MANIFEST: manifest({ genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }) }, /genesis/i], [{ LEAN_STACK_MANIFEST: manifest({ programs: { percolator: { id: key() }, launcher: { id: key() }, feed_relay: { id: key() } } }) }, /launcherCfg/], [{ LEAN_STACK_MANIFEST: manifest(), LIQ_PORTFOLIO_LONG: key() }, /LIQ_PORTFOLIO_LONG is not used/]] as [Record<string, string>, RegExp][]) {
    const r = keeper(env); assert.notEqual(r.code, 0); assert.match(r.text, why);
  }
});
test("mainnet needs its explicit confirmation here too", () => {
  const r = keeper({ LEAN_STACK_MANIFEST: manifest({ network: "mainnet-beta", genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }), LEAN_CLUSTER: "mainnet-beta" }, "--live"); assert.notEqual(r.code, 0); assert.match(r.text, /CONFIRM_MAINNET/);
});
test("the service script: settings, dry-run switch, and what it refuses", () => {
  const file = path.join(dir(), "takers.txt"); fs.writeFileSync(file, `# ours\n${key()}\n\n${key()} # second\n`); const M = manifest(), only = { LEAN_STACK_MANIFEST: M, LEAN_SERVICE_CHECK_ONLY: "1" };
  assert.equal(service({ ...only, LIQ_PORTFOLIO_FILE: file }).text.trim(), "lean-rewrite: cluster=devnet mode=--live takeover portfolios=2 for users' markets=0"); assert.match(service(only).text, /takeover portfolios=0 for users' markets=0/);
  for (const v of ["1", "true", " yes ", "on"]) assert.match(service({ ...only, DRY_RUN: v }).text, /mode=--dry-run/); for (const v of ["", "0", "false", "OFF"]) assert.match(service({ ...only, KEEPER_DRY_RUN: v }).text, /mode=--live/);
  for (const [env, why] of [[{ ...only, LEAN_CLUSTER: "mainnet-beta" }, /must be devnet or local/], [{ ...only, LEAN_STACK_MANIFEST: manifest({ coreRules: "v2" }) }, /no coreRules/], [{ ...only, LIQ_PORTFOLIO_FILE: "/nowhere/list" }, /no file/]] as [Record<string, string>, RegExp][]) { const r = service(env); assert.equal(r.code, 2); assert.match(r.text, why); }
});
test("the list of takeover portfolios: a plain address is for our own markets as before, `user` behind it for users' markets, and anything else stops the start", () => {
  const M = manifest(), list = (text: string) => { const f = path.join(dir(), "takers.txt"); fs.writeFileSync(f, text); return service({ LEAN_STACK_MANIFEST: M, LEAN_SERVICE_CHECK_ONLY: "1", LIQ_PORTFOLIO_FILE: f }); }, [a, b, c] = [key(), key(), key()];
  const n = (text: string) => { const r = list(text); assert.equal(r.code, 0, r.text); return /portfolios=(\d+) for users' markets=(\d+)/.exec(r.text)!.slice(1).map(Number); };
  assert.deepEqual(n(`${a}\n${b}\n`), [2, 0]); assert.deepEqual(n(`# ours\n${a}\r\n  ${b} official # x\n\n${c}\tuser\n`), [2, 1]); assert.deepEqual(n(`${c} user`), [0, 1]); assert.deepEqual(n("# none\n"), [0, 0]);
  for (const [text, why] of [[`${a} users\n`, /line 1/], [`${a}\n${b} ${c}\n`, /line 2/], [`${a} user x\n`, /line 1/], [`${a}\n${a} user\n`, /cannot serve both/]] as [string, RegExp][]) { const r = list(text); assert.equal(r.code, 2, text); assert.match(r.text, why); assert.match(r.text, /is not a list/); }
});
test("the vendored clients are the recorded ones", () => {
  const base = path.join(ROOT, "src/lean/rewrite/vendor"), want = JSON.parse(fs.readFileSync(path.join(base, "PROVENANCE.json"), "utf8")).sha256 as Record<string, string>, have: Record<string, string> = {};
  const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name !== "PROVENANCE.json") have[path.relative(base, p)] = createHash("sha256").update(fs.readFileSync(p)).digest("hex"); } }; walk(base); assert.deepEqual(have, want);
});

test("where price changes are told: the public socket on devnet, the RPC's own elsewhere, off when asked; on mainnet nothing unencrypted", () => {
  assert.equal(watchUrl({}, "devnet"), "wss://api.devnet.solana.com"); assert.equal(watchUrl({}, "local"), ""); assert.equal(watchUrl({ LEAN_RPC_URL: "https://rpc.example/?k=1" }, "mainnet"), "wss://rpc.example/?k=1"); for (const v of ["off", " OFF ", "none", "0"]) assert.equal(watchUrl({ LEAN_WS_URL: v }, "devnet"), null);
  assert.equal(watchUrl({ LEAN_WS_URL: "ws://127.0.0.1:8900" }, "mainnet"), "ws://127.0.0.1:8900"); assert.throws(() => watchUrl({ LEAN_WS_URL: "ws://rpc.example" }, "mainnet"), /wss/); assert.throws(() => watchUrl({ LEAN_WS_URL: "https://rpc.example" }, "devnet"), /must start with/);
});
test("the watched prices follow the served markets: each once, those no longer used are given up, and a socket that throws costs nothing", async () => {
  const on: string[] = [], off: number[] = [], hits: string[] = [], keys = Array.from({ length: 60 }, () => Keypair.generate().publicKey); let f: any, broken = false;
  const conn: any = { onProgramAccountChange: (_: unknown, g: any) => { f = g; return 0; }, onAccountChange: (k: any) => { if (broken) throw new Error("closed"); on.push(k.toBase58()); return on.length; }, removeAccountChangeListener: async (id: number) => { off.push(id); throw new Error("closed"); } }, lines: string[] = [];
  const w = new Watch({ conn, push: keys[0], now: () => 5, log: (l) => lines.push(l), hit: (k, a) => hits.push(`${k} ${a.slot}`) }); w.keep(keys.slice(1, 4)); w.keep(keys.slice(1, 4)); assert.equal(on.length, 3); w.keep(keys.slice(2, 5)); assert.deepEqual([on.length, off], [4, [1]]); w.keep(keys); assert.equal(w.stats.accounts, 50, "at most");
  f({ accountId: keys[9], accountInfo: { data: Buffer.alloc(1), owner: keys[0], lamports: 1 } }, { slot: 7 }); assert.deepEqual(hits, [`${keys[9].toBase58()} 7`]); broken = true; w.keep([Keypair.generate().publicKey]); assert.match(lines.join(), /not watched/); await new Promise((r) => setTimeout(r, 5));
});

test("a websocket that is refused is opened again less and less often, and every second again once it has worked", () => {
  const on = new Map<string, () => void>(), ws: any = { on: (e: string, f: () => void) => on.set(e, f), reconnect_interval: 1_000 }; patient({ _rpcWebSocket: ws } as any); const seen: number[] = []; for (let i = 0; i < 8; i++) { on.get("error")!(); seen.push(ws.reconnect_interval); }
  assert.deepEqual(seen, [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]); on.get("open")!(); assert.equal(ws.reconnect_interval, 1_000);
  const real = new Connection("http://127.0.0.1:1") as any; assert.equal(typeof real._rpcWebSocket.on, "function"); assert.equal(real._rpcWebSocket.reconnect_interval, 1_000); assert.doesNotThrow(() => patient({} as any));
});
test("a node that takes the websocket and cuts it at once does not stop the process", async () => {
  const run = (...a: string[]) => new Promise<string>((ok) => execFile(process.execPath, ["--import", "tsx/esm", path.join(import.meta.dirname, "e2e/cut.ts"), ...a], { timeout: 60_000 }, (_, out) => ok(out))), [now, bare] = await Promise.all([run(), run("bare")]);
  assert.match(now, /^alive after 3 sockets/); assert.match(bare, /^HANGS/, "without our pause it does"); assert.equal(typeof (new Connection("http://127.0.0.1:1") as any)._rpcWebSocket.call, "function");
});
/** our websocket with the two price subscriptions, at the node of e2e/wsnode.ts; `seen` are the prices that reached the watch, in the order they came */
async function watching(refuse: number, end: "hangUp" | "close" | undefined, then: (seen: string[], asked: () => number, soonest: () => number) => Promise<void>) {
  const node = await wsNode(refuse, end), c = patient(new Connection("http://127.0.0.1:1", { wsEndpoint: node.url, commitment: "processed" })), seen: string[] = [], said = console.error; console.error = () => undefined;
  const push = Keypair.generate().publicKey, one = Keypair.generate().publicKey;
  try { new Watch({ conn: c, push, now: () => 0, log: () => undefined, hit: (k, a) => seen.push(`${k === push.toBase58() ? "feeds" : "one"} ${a.slot}`) }).keep([one]); await then(seen, node.asked, node.soonest); }
  // a client left behind asks no more: without the pause it would do so for ever and take the rows after this one with it
  finally { const ws = (c as any)._rpcWebSocket; ws.call = () => new Promise(() => undefined); ws.reconnect = false; ws.socket?.close(); node.stop(); console.error = said; }
}
const until = async (ok: () => boolean) => { for (const end = Date.now() + 5_000; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 20)); };
const both = (seen: string[], when: string) => { for (const of of ["feeds", "one"]) assert.deepEqual(seen.filter((x) => x.startsWith(of)), [`${of} 1`, `${of} 2`], `${of}, ${when}`); };
test("a price that is read together with the answer is not lost: at the first ask, after a refused one, and when the node hangs up behind it", async () => {
  for (const [refuse, end] of [[0, undefined], [2, undefined], [0, "hangUp"]] as const) await watching(refuse, end, async (seen, asked) => {
    await until(() => seen.length >= 4); both(seen, `after ${refuse} refused, ${end}`);
    if (end) assert.equal(asked(), 2, "the prices came over the socket that hung up, not over a new one");
  });
});
test("a subscription refused just before the node closes the socket cleanly is asked again on the next one", async () => {
  await watching(2, "close", async (seen) => { await until(() => seen.length >= 4); both(seen, "over the next socket"); });
});
test("a node that refuses every subscription is asked again at a pace, each one 250 ms after its own refusal", async () => {
  await watching(Infinity, undefined, async (_, asked, soonest) => {
    await new Promise((r) => setTimeout(r, 1_500)); assert.ok(asked() >= 4 && asked() <= 30, `asked ${asked()} times in 1.5 s`); assert.ok(soonest() >= 240, `asked again after ${Math.round(soonest())} ms`);
  });
});
test("only a failed ask is held back, each for its own 250 ms; calls and prices are left as web3.js has them", async () => {
  const call = () => undefined, tell = () => undefined, subs: Record<string, { state: string }> = {}; let rounds = 0;
  const conn: any = { _rpcWebSocket: { on: () => undefined, call }, _rpcWebSocketConnected: true, _subscriptionsByHash: subs, _handleServerNotification: tell, _setSubscription: (h: string, next: { state: string }) => { subs[h] = next; }, _updateSubscriptions: async () => { rounds++; } };
  patient(conn); assert.equal(conn._rpcWebSocket.call, call, "one step more and the price that comes with the answer is dropped"); assert.equal(conn._handleServerNotification, tell, "a price held back can meet an id that the node has given again");
  const set = (h: string, state: string) => conn._setSubscription(h, { state }), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (const h of ["a", "b", "off", "gone"]) subs[h] = { state: "pending" };
  set("a", "subscribing"); assert.equal(subs.a!.state, "subscribing"); set("b", "subscribing"); set("b", "subscribed"); assert.equal(subs.b!.state, "subscribed", "an ask that worked is not held");
  subs.off = { state: "unsubscribing" }; subs.gone = { state: "subscribing" };
  set("a", "pending"); set("gone", "pending"); await sleep(100); set("off", "subscribed"); subs.gone = { state: "pending" }; const closed = subs.gone;
  assert.deepEqual([subs.a!.state, subs.off!.state, rounds], ["subscribing", "unsubscribing", 0], "too early");
  await sleep(200); assert.deepEqual([subs.a!.state, subs.off!.state, rounds], ["pending", "unsubscribing", 1], "each has its own time");
  await sleep(150); assert.deepEqual([subs.off!.state, rounds], ["subscribed", 2]); assert.equal(subs.gone, closed, "the close has said what it is");
  conn._rpcWebSocketConnected = false; subs.a = { state: "subscribing" }; set("a", "pending"); assert.equal(subs.a.state, "pending", "what a close says is not held");
});
test("a refused unsubscribe is put back to subscribed only on the socket it was made on: after a close, a counter gone round, or a socket still away at 250 ms it is pending, so web3.js asks anew or forgets it", async () => {
  const subs: Record<string, { state: string; serverSubscriptionId?: number }> = {}, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)); let rounds = 0;
  const ws: any = { on: () => undefined, call: () => undefined, underlyingSocket: {} };
  const conn: any = { _rpcWebSocket: ws, _rpcWebSocketConnected: true, _rpcWebSocketGeneration: 0, _subscriptionsByHash: subs, _setSubscription: (h: string, next: { state: string }) => { subs[h] = next; }, _updateSubscriptions: async () => { rounds++; } };
  patient(conn);
  // as web3.js does it: the unsubscribe is set, the node refuses it, and the socket may change before the 250 ms are over
  const refuse = (h: string) => { subs[h] = { state: "subscribed", serverSubscriptionId: 7 }; conn._setSubscription(h, { state: "unsubscribing", serverSubscriptionId: 7 }); conn._setSubscription(h, { state: "subscribed", serverSubscriptionId: 7 }); };
  refuse("same"); await sleep(100); assert.equal(subs.same!.state, "unsubscribing", "too early");
  await sleep(200); assert.deepEqual([subs.same!.state, subs.same!.serverSubscriptionId, rounds], ["subscribed", 7, 1], "the same socket, still connected: subscribed again, as before");
  refuse("closed"); conn._rpcWebSocketConnected = false; conn._rpcWebSocketGeneration += 1; ws.underlyingSocket = {}; conn._rpcWebSocketConnected = true; // the node closed cleanly and the new socket is open again
  await sleep(300); assert.deepEqual([subs.closed!.state, rounds], ["pending", 2], "a close within the 250 ms: asked anew on the next socket, not put back");
  refuse("round"); ws.underlyingSocket = {}; // the counter has gone round to the same number: only the socket tells it apart
  await sleep(300); assert.deepEqual([subs.round!.state, rounds], ["pending", 3], "a full round of the counter: not put back");
  refuse("away"); conn._rpcWebSocketConnected = false; // the socket is still away at 250 ms
  await sleep(300); assert.deepEqual([subs.away!.state, rounds], ["pending", 4], "a socket still away at 250 ms: not put back");
  conn._rpcWebSocketConnected = true;
});
test("the real websocket: an unsubscribe the node refuses, and a clean close 100 ms later, never sends the old id on the next socket", async () => {
  const node = await wsNode(0, "refuseUnsub"), c = patient(new Connection("http://127.0.0.1:1", { wsEndpoint: node.url, commitment: "processed" })), seen: string[] = [], said = console.error; console.error = () => undefined;
  const push = Keypair.generate().publicKey, one = Keypair.generate().publicKey;
  try {
    const w = new Watch({ conn: c, push, now: () => 0, log: () => undefined, hit: (k, a) => seen.push(`${k === push.toBase58() ? "feeds" : "one"} ${a.slot}`) });
    w.keep([one]); await until(() => seen.filter((x) => x.startsWith("one")).length >= 2); w.keep([]); await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(node.unsubscribed(), ["1:2"], "the refused unsubscribe, and nothing on the next socket: `2:` would be the old id on another socket");
  } finally { const ws = (c as any)._rpcWebSocket; ws.call = () => new Promise(() => undefined); ws.reconnect = false; ws.socket?.close(); node.stop(); console.error = said; }
});
test("the real websocket: a clean close of the socket by the node: both prices are asked anew on the next socket and come again, and a price given up after it is unsubscribed with its new id", async () => {
  const node = await wsNode(0, "cleanClose"), c = patient(new Connection("http://127.0.0.1:1", { wsEndpoint: node.url, commitment: "processed" })), seen: string[] = [], said = console.error; console.error = () => undefined;
  const push = Keypair.generate().publicKey, one = Keypair.generate().publicKey;
  try {
    const w = new Watch({ conn: c, push, now: () => 0, log: () => undefined, hit: (k, a) => seen.push(`${k === push.toBase58() ? "feeds" : "one"} ${a.slot}`) });
    w.keep([one]); await until(() => seen.length >= 8);
    for (const of of ["feeds", "one"]) assert.deepEqual(seen.filter((x) => x.startsWith(of)), [1, 2, 1, 2].map((s) => `${of} ${s}`), `${of}, before and after the clean close`);
    assert.equal(node.asked(), 4, "both subscriptions asked anew on the second socket, not only the prices kept");
    w.keep([]); await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(node.unsubscribed(), ["2:4"], "given up on the second socket, with the id it got there");
  } finally { const ws = (c as any)._rpcWebSocket; ws.call = () => new Promise(() => undefined); ws.reconnect = false; ws.socket?.close(); node.stop(); console.error = said; }
});
test("what web3.js says at every try that fails is written once, and then once in a while with how many more there were", async () => {
  const lines: string[] = [], said = console.error, short = (entry as Partial<typeof entry>).inShort?.((l) => lines.push(l), 500), write = short?.error ?? ((...a: unknown[]) => { lines.push(a.join(" ")); });
  const node = await wsNode(Infinity), c = patient(new Connection("http://127.0.0.1:1", { wsEndpoint: node.url, commitment: "processed" })); let spoken = 0; console.error = (...a: unknown[]) => { spoken++; write(...a); };
  try {
    new Watch({ conn: c, push: Keypair.generate().publicKey, now: () => 0, log: () => undefined, hit: () => undefined }).keep(Array.from({ length: 10 }, () => Keypair.generate().publicKey));
    await new Promise((r) => setTimeout(r, 1_700));
  } finally { const ws = (c as any)._rpcWebSocket; ws.call = () => new Promise(() => undefined); ws.reconnect = false; ws.socket?.close(); node.stop(); console.error = said; short?.end(); }
  const counted = lines.reduce((n, l) => n + Number(/^(\d+) more like this/.exec(l)?.[1] ?? 1), 0), kinds = lines.filter((l) => !/more like this/.test(l)).length;
  assert.ok(spoken >= 40, `the library spoke ${spoken} times`); assert.equal(counted, spoken, "each one is in a line or in a count"); assert.ok(lines.length <= 12 && kinds <= 3, `${lines.length} lines for ${spoken}`); assert.ok(lines.every((l) => l.length <= 700 && !l.includes("\n")));
});
