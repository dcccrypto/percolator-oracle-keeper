/** The kit as somebody starts it (keeper-kit/start.mjs): its folder, its node, what it says. On the real programs: saver/e2e/kit.test.ts */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { DEVNET, Say, door, nodeIn, purseIn } from "./kit.js";
import { render } from "./page.js";

const START = fileURLToPath(new URL("../../../keeper-kit/start.mjs", import.meta.url)), SECRET = "aK9xSecretPartOfTheAddress", homes: string[] = [], nodes: (() => void)[] = [], MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const home = (node?: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "kit-")); homes.push(d); if (node !== undefined) { fs.mkdirSync(path.join(d, ".percolator-keeper")); fs.writeFileSync(path.join(d, ".percolator-keeper/node.txt"), node); } return d; };
after(() => { for (const f of nodes) f(); for (const d of homes) { fs.chmodSync(d, 0o700); fs.rmSync(d, { recursive: true, force: true }); } });
const mode = (f: string) => fs.statSync(f).mode & 0o777;
/** starts it in an empty folder; everything it said, and how it ended */
function start(dir: string, args: string[] = [], env: Record<string, string> = {}): { kid: ChildProcess; out: () => string; end: Promise<number | null>; cwd: string } { const cwd = home(); let out = ""; const kid = spawn(process.execPath, [START, ...args], { cwd, env: { PATH: process.env.PATH, HOME: dir, ...env }, timeout: 60_000 }); for (const o of [kid.stdout, kid.stderr]) o!.on("data", (x) => (out += x)); return { kid, out: () => out, end: new Promise((f) => kid.on("exit", f)), cwd }; }
/** a node: `f` answers a method, or the whole request */
async function node(f: (method: string, r: http.ServerResponse) => unknown): Promise<{ url: string; asked: string[]; close: () => void }> { const asked: string[] = [], server = http.createServer((q, r) => { let b = ""; q.on("data", (x) => (b += x)); q.on("end", () => { const { id, method } = JSON.parse(b || "{}"); asked.push(method); const result = f(method, r); if (!r.headersSent && result !== undefined) r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result })); }); }); await new Promise<void>((g) => server.listen(0, "127.0.0.1", g)); const close = () => { server.closeAllConnections(); server.close(); }; nodes.push(close); return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${SECRET}?k=${SECRET}`, asked, close }; }
const answer = (lamports: number, genesis = DEVNET.genesis) => (m: string): unknown => { const context = { slot: 1_000 }; return m === "getGenesisHash" ? genesis : m === "getBalance" ? { context, value: lamports } : m === "getProgramAccounts" ? { context, value: [] } : m === "getMultipleAccounts" ? { context, value: [null] } : { context, value: null }; };

test("the purse: made once with rights for its owner alone, the same at every start, and never written over", () => {
  const d = path.join(home(), "x"), a = purseIn(d), f = path.join(d, "purse.json"); assert.equal(mode(d), 0o700); assert.equal(mode(f), 0o600); assert.deepEqual(fs.readdirSync(d), ["purse.json"]); fs.chmodSync(f, 0o666); fs.chmodSync(d, 0o777); assert.ok(purseIn(d).publicKey.equals(a.publicKey)); assert.equal(mode(d), 0o700); assert.equal(mode(f), 0o600);
  fs.writeFileSync(f, `[1,2,"${SECRET}`); assert.throws(() => purseIn(d), (e: Error) => e instanceof Say && !e.message.includes(SECRET)); assert.ok(fs.readFileSync(f, "utf8").includes(SECRET)); const shut = home(); fs.chmodSync(shut, 0o500); assert.throws(() => purseIn(path.join(shut, "x")), (e: Error) => e instanceof Say && !e.message.includes(shut));
});
test("a purse that another start makes at the very same moment is not written over", () => { const d = path.join(home(), "x"), a = purseIn(d), m = mock.method(fs, "existsSync", () => false); try { assert.ok(purseIn(d).publicKey.equals(a.publicKey)); } finally { m.mock.restore(); } assert.ok(purseIn(d).publicKey.equals(a.publicKey)); assert.deepEqual(fs.readdirSync(d), ["purse.json"]); });
test("six first starts at once end up with one purse", async () => {
  const d = home("https://127.0.0.1:1"), code = `import { purseIn } from ${JSON.stringify(new URL("./kit.ts", import.meta.url).href)}; console.log(purseIn(${JSON.stringify(path.join(d, ".percolator-keeper"))}).publicKey.toBase58())`, all = await Promise.all(Array.from({ length: 6 }, () => new Promise<string>((f) => { const k = spawn(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", code]); let o = ""; for (const x of [k.stdout, k.stderr]) x.on("data", (y) => (o += y)); k.on("exit", () => f(o.trim())); }))); assert.match(all[0], /^[1-9A-HJ-NP-Za-km-z]{32,44}$/); assert.equal(new Set(all).size, 1, all.join());
});
test("the node: one https address or none; what is wrong in the file is not shown", () => {
  const at = (x?: string) => nodeIn(path.join(home(x), ".percolator-keeper")); assert.equal(at(), "https://api.devnet.solana.com"); assert.equal(at(` https://x.example/${SECRET}\n`), `https://x.example/${SECRET}`); assert.ok(at("http://127.0.0.1:8899"));
  for (const x of ["", SECRET, `http://x.example/${SECRET}`, `https://a.example/${SECRET}\nhttps://b.example`, `https://me:${SECRET}@x.example`, `ftp://${SECRET}`, `http://127.0.0.1.${SECRET}.example`, JSON.stringify([...Keypair.generate().secretKey])]) assert.throws(() => at(x), (e: Error) => e instanceof Say && !e.message.includes(SECRET) && e.message.length < 120, x);
});
test("the door: one after the other, the two lines in turns, a transaction first and with two places, nothing twice, and nothing that nobody waits for", async () => {
  let t = 0; const timers: { at: number; f: () => void }[] = [], clock = { now: () => t, sleep: (ms: number) => new Promise<void>((f) => { timers.push({ at: t + ms, f }); }) }, run = async (to: number) => { for (;;) { await new Promise((r) => setImmediate(r)); const x = timers.sort((a, b) => a.at - b.at)[0]; if (!x || x.at > to) break; timers.shift(); t = x.at; x.f(); } t = to; };
  const d = door(clock), got: string[] = [], put = (l: "saver" | "helper", id: string, p?: 1 | 2) => d[l](id, async () => { got.push(`${id}@${t}`); return id; }, p).catch((e) => { got.push(`${id}: ${e.message}`); });
  void put("saver", "a"); void put("saver", "b"); void put("saver", "b"); void put("helper", "x"); void put("saver", "tx", 2); await run(20_000); assert.deepEqual(got, ["a@0", "x@525", "tx@1050", "b@2100"]); got.length = 0;
  for (let i = 0; i < 8; i++) void put("saver", `r${i}`); void put("saver", "r7"); await run(40_000); assert.deepEqual(got, [...[0, 1, 2, 3, 4, 5, 6].map((i) => `r${i}@${20_000 + i * 525}`), "r7: waited too long", "r7: waited too long" /* (both who asked are told) */]); got.length = 0; void put("saver", "r7"); await run(60_000); assert.deepEqual(got, ["r7@40000"]);
});
test("however much is due, two transactions are 1.05 s apart: at most 58 a minute", async () => {
  let t = 0; const timers: { at: number; f: () => void }[] = [], clock = { now: () => t, sleep: (ms: number) => new Promise<void>((f) => { timers.push({ at: t + ms, f }); }) }, run = async (to: number) => { for (;;) { await new Promise((r) => setImmediate(r)); const x = timers.sort((a, b) => a.at - b.at)[0]; if (!x || x.at > to) break; timers.shift(); t = x.at; x.f(); } t = to; };
  const d = door(clock), at: number[] = []; for (let s = 0; s < 60; s++) { for (const l of ["saver", "helper"] as const) for (const n of [1, 2]) void d[l](`${l}${s}.${n}`, async () => { at.push(t); }, 2).catch(() => undefined); await run((s + 1) * 1_000); }
  assert.ok(at.length >= 56 && at.length <= 58, `${at.length} in a minute`); for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 1_050, `${at[i - 1]} and ${at[i]}`);
});
test("every option but --dry is refused and not shown, and nothing is made", async () => { for (const args of [["--key", SECRET], ["--live"], ["--dry", SECRET], [`--dry=${SECRET}`], ["--DRY"]]) { const d = home(), x = start(d, args); assert.equal(await x.end, 1); assert.ok(!x.out().includes(SECRET)); assert.match(x.out(), /only option is --dry/); assert.deepEqual(fs.readdirSync(d), []); } });
test("a transaction that is tried again gets no new time: it does not leave after its sender has given up", async () => {
  let t = 0; const timers: { at: number; f: () => void }[] = [], clock = { now: () => t, sleep: (ms: number) => new Promise<void>((f) => { timers.push({ at: t + ms, f }); }) }, run = async (to: number) => { for (;;) { await new Promise((r) => setImmediate(r)); const x = timers.sort((a, b) => a.at - b.at)[0]; if (!x || x.at > to) break; timers.shift(); t = x.at; x.f(); } t = to; };
  const d = door(clock), got: string[] = [], put = () => d.saver("bytes", async () => { got.push(`sent@${t}`); throw new Error("429"); }, 2).catch((e) => { got.push(e.message); });
  void put(); await run(2_200); void put(); await run(3_000); assert.deepEqual(got, ["sent@0", "429", "sent@2200", "429"]); got.length = 0; void put(); await run(9_000); assert.deepEqual(got, ["waited too long"]);
});
test("an older Node is told so in one sentence, and nothing is made or installed", async () => {
  for (const [v, old] of [["20.18.9", true], ["21.7.3", true], ["22.11.0", true], ["20.19.0", false], ["22.12.0", false], ["24.0.0", false]] as const) { const d = home(), x = start(d, ["--nope"], { NODE_OPTIONS: `--import "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'${v}'})"` }); assert.equal(await x.end, 1); if (old) { assert.match(x.out(), new RegExp(`This is Node ${v.replaceAll(".", "\\.")}\\. Nothing was started`), v); assert.equal(x.out().trim().split("\n").length, 1); } else assert.match(x.out(), /only option is --dry/, v); assert.deepEqual(fs.readdirSync(d), []); }
});
test("--dry needs no money: no purse, no balance asked, nothing that could send, and a page that says so", async () => {
  const n = await node(answer(0)), d = home(n.url), x = start(d, ["--dry"]), page = path.join(d, ".percolator-keeper/page.html"), t0 = Date.now(); while ((n.asked.length < 6 || !fs.existsSync(page)) && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 50)); x.kid.kill("SIGTERM"); const code = await x.end; n.close(); assert.equal(code, 0, x.out());
  assert.ok(!n.asked.some((m) => m === "getBalance" || m === "sendTransaction" || m === "simulateTransaction"), n.asked.join()); assert.deepEqual(fs.readdirSync(path.join(d, ".percolator-keeper")).sort(), ["node.txt", "page.html"]); assert.match(x.out(), /sends nothing and needs no money/); assert.match(x.out(), /would have sent nothing so far \| watching only/);
  const html = fs.readFileSync(page, "utf8"); assert.match(html, /watching only/); assert.match(html, /Stopped\.|Running/); assert.ok(!html.includes(SECRET)); assert.equal(mode(page), 0o600);
});
test("--dry at a node on mainnet: one question, and that is the end", async () => { const n = await node(answer(5e9, MAINNET)), x = start(home(n.url), ["--dry"]), code = await x.end; n.close(); assert.equal(code, 1); assert.deepEqual(n.asked, ["getGenesisHash"]); assert.match(x.out(), /not on devnet/); });
test("the page: our words, numbers, signatures and the purse; a reason to stop can not bring markup; a cost per day only when there is one", () => {
  const base = { at: new Date(0), dry: false, ended: null, away: 1, markets: 2, seats: 7, work: [["prices", 5]] as const, did: [{ at: new Date(0), what: "prices", sig: "5".repeat(88) }], purse: { address: "A".repeat(44), left: 999_952_000, cost: 48_000, came: 0, perDay: null } };
  const a = render(base); assert.ok(a.includes(`/tx/${"5".repeat(88)}?cluster=devnet`)); assert.ok(a.includes("0.999952 SOL")); assert.match(a, /said after 10 minutes/); assert.match(a, /Sent for prices<\/th><td>5</);
  assert.match(render({ ...base, purse: { ...base.purse, perDay: 82_000_000 } }), /0\.082000 SOL/); assert.ok(!render({ ...base, ended: "<script>x</script>" }).includes("<script")); assert.match(render({ ...base, away: null }), /nothing new for a minute/); assert.match(render({ ...base, dry: true, purse: null }), /would have refused is counted too/); assert.ok(!a.includes("would have refused"));
});
test("first start: an empty purse, its address, and the end. It asks two questions, and settings in the environment change nothing", async () => {
  const n = await node(answer(0)), d = home(n.url), x = start(d, [], { LEAN_KEYPAIR: `/${SECRET}`, LEAN_RPC_URL: `https://${SECRET}.example`, LEAN_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "yes", LEAN_LIVE: "1" }), code = await x.end; n.close(); const key = purseIn(path.join(d, ".percolator-keeper"));
  assert.equal(code, 0); assert.deepEqual(n.asked, ["getGenesisHash", "getBalance"]); assert.ok(x.out().includes(`Send devnet SOL to ${key.publicKey.toBase58()}`)); assert.equal(x.out().trim().split("\n").length, 1); assert.ok(!x.out().includes(SECRET)); assert.deepEqual(fs.readdirSync(x.cwd), []);
});
test("a node on mainnet is asked one question, and that is the end", async () => { const n = await node(answer(5e9, MAINNET)), x = start(home(n.url)), code = await x.end; n.close(); assert.equal(code, 1); assert.deepEqual(n.asked, ["getGenesisHash"]); assert.match(x.out(), /not on devnet/); });
test("what a node answers is never shown, and it is not followed to another address", async () => {
  const other = await node(answer(5e9)), ways: ((m: string, r: http.ServerResponse) => unknown)[] = [(_, r) => r.writeHead(500).end(`no /${SECRET} ${SECRET.toLowerCase()}`), (_, r) => r.writeHead(200).end(`{"jsonrpc":"2.0","error":{"code":-1,"message":"${SECRET}"}}`), (_, r) => r.writeHead(307, { location: other.url }).end(), (_, r) => r.writeHead(200).end(`<html>${SECRET}`)];
  await Promise.all(ways.map(async (w) => { const n = await node(w), x = start(home(n.url)), code = await x.end; n.close(); assert.equal(code, 1); assert.match(x.out(), /The node does not answer\. Nothing was started\.\n$/); assert.ok(!x.out().toLowerCase().includes(SECRET.toLowerCase()), x.out()); assert.ok(n.asked.length <= 5); })); other.close(); assert.deepEqual(other.asked, []);
});
test("an error that nobody expected ends it without its words", async () => { const n = await node(answer(2e9)), x = start(home(n.url), [], { NODE_OPTIONS: `--import "data:text/javascript,setTimeout(()=>{throw new Error('${SECRET}')},4000)"` }), code = await x.end; n.close(); assert.equal(code, 1); assert.match(x.out(), /Stopped by an error that it does not know\.\n$/); assert.ok(!x.out().includes(SECRET)); });
test("it runs with something in its purse, asks at most twice a second, and ends when it is told to, with its line", async () => {
  const n = await node(answer(2e9)), d = home(n.url), x = start(d), t0 = Date.now(); while (n.asked.length < 6 && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 50)); const t = Date.now(), had = n.asked.length; await new Promise((r) => setTimeout(r, 5_000)); const asked = n.asked.length - had, sec = (Date.now() - t) / 1_000; x.kid.kill("SIGTERM"); const code = await x.end; n.close(); assert.equal(code, 0, x.out());
  assert.ok(asked <= 2 * sec + 2, `${asked} in ${sec} s`); assert.match(x.out(), /with 2\.000000 SOL: it can not spend more than that\./); assert.match(x.out(), /earned 0 SOL .* cost 0\.000000 SOL, 2\.000000 left\n$/); const key = purseIn(path.join(d, ".percolator-keeper")); assert.ok(!x.out().includes(SECRET)); assert.ok(!x.out().includes([...key.secretKey.subarray(0, 8)].join())); assert.deepEqual(fs.readdirSync(x.cwd), []); assert.ok(!n.asked.includes("sendTransaction"));
});
