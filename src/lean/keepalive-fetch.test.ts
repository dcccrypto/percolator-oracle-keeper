import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { createKeepAliveFetch } from "./keepalive-fetch.ts";
import { keeperSockets } from "./rpc.ts";
import { GENESIS_HASH, RpcFailover } from "../rpc-failover.ts";

function selfSigned(): { key: string; cert: string } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ka-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${d}/k.pem`, "-out", `${d}/c.pem`, "-subj", "/CN=localhost", "-days", "1", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  return { key: fs.readFileSync(`${d}/k.pem`, "utf8"), cert: fs.readFileSync(`${d}/c.pem`, "utf8") };
}

test("keep-alive fetch: many sequential requests reuse one socket; status, headers, body and abort are honoured", async () => {
  const { key, cert } = selfSigned();
  let conns = 0;
  const srv = https.createServer({ key, cert }, (req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      if (b.includes("slow")) return; // never answers
      const st = b.includes("limited") ? 429 : 200;
      res.writeHead(st, { "content-type": "application/json", "x-ratelimit-method-remaining": "7", ...(st === 429 ? { "retry-after": "10" } : {}) });
      res.end(JSON.stringify({ echo: b.length }));
    });
  });
  srv.on("connection", () => { conns++; });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const k = createKeepAliveFetch({ maxSockets: 2, agentOpts: { ca: cert } });
  const url = `https://localhost:${port}/`;
  try {
    for (let i = 0; i < 6; i++) {
      const r = await k.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ i }) });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("x-ratelimit-method-remaining"), "7");
      assert.deepEqual(await r.json(), { echo: JSON.stringify({ i }).length });
      await new Promise((x) => setTimeout(x, 30));
    }
    assert.equal(conns, 1, "six spaced requests must share one TCP connection");
    assert.equal(k.stats.requests, 6);
    const r429 = await k.fetch(url, { method: "POST", body: "limited" });
    assert.equal(r429.status, 429);
    assert.equal(r429.headers.get("retry-after"), "10");
    const ac = new AbortController();
    const p = k.fetch(url, { method: "POST", body: "slow", signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(p, /aborted/);
  } finally { k.destroy(); srv.close(); srv.closeAllConnections?.(); }
});

test("keep-alive fetch: http / bodiless requests go to the fallback fetch", async () => {
  let seen = "";
  const k = createKeepAliveFetch({ fallback: async (i) => { seen = String(i); return new Response("ok"); } });
  await k.fetch("http://127.0.0.1:1/", { method: "POST", body: "x" });
  assert.equal(seen, "http://127.0.0.1:1/");
  k.destroy();
});

/** a server that never answers the methods in `hung` */
async function server(hung: Set<string>): Promise<{ url: string; cert: string; stop: () => void; seen: string[] }> {
  const { key, cert } = selfSigned(), seen: string[] = [];
  const srv = https.createServer({ key, cert }, (req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { const m = JSON.parse(b).method as string; seen.push(m); if (!hung.has(m)) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ m })); } }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `https://localhost:${(srv.address() as { port: number }).port}/`, cert, seen, stop: () => { srv.close(); srv.closeAllConnections?.(); } };
}
const call = (k: { fetch: (u: string, i: RequestInit) => Promise<Response> }, url: string, method: string) => k.fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
/** how long `method` takes while `n` requests of `hung` get no answer */
async function beside(hung: string, n: number, method: string, own = true): Promise<number> {
  const srv = await server(new Set([hung])), k = own ? keeperSockets({}, { ca: srv.cert }) : createKeepAliveFetch({ agentOpts: { ca: srv.cert } });
  try { for (let i = 0; i < n; i++) call(k as never, srv.url, hung).catch(() => {}); await new Promise((r) => setTimeout(r, 100)); const t = Date.now(), r = await Promise.race([call(k as never, srv.url, method).then(() => true, () => false), new Promise<false>((x) => setTimeout(() => x(false), 4_000).unref())]); return r ? Date.now() - t : Infinity; }
  finally { k.destroy(); srv.stop(); }
}
for (const [hung, n] of [["simulateTransaction", 12], ["getProgramAccounts", 20], ["sendTransaction", 12], ["getSignatureStatuses", 12], ["getEpochInfo", 12]] as const) test(`lanes: ${n} ${hung} requests without an answer do not hold up any other request (over real https)`, async () => {
  const others = ["simulateTransaction", "sendTransaction", "getProgramAccounts", "getMultipleAccounts", "getSignatureStatuses", "getLatestBlockhash"].filter((m) => m !== hung), ms = await Promise.all(others.map((m) => beside(hung, n, m)));
  assert.ok(ms.every((x) => x < 2_000), JSON.stringify(others.map((m, i) => [m, ms[i]])));
});
test("lanes: the real transport opens as many sockets as each lane has (LEAN_RPC_SOCKETS changes only the lane of the reads)", async () => {
  const at = async (m: string, env: Record<string, string>) => { const srv = await server(new Set([m])), k = keeperSockets(env, { ca: srv.cert }); try { for (let i = 0; i < 20; i++) call(k as never, srv.url, m).catch(() => {}); for (let was = -1, i = 0; i < 12 && (srv.seen.length === 0 || srv.seen.length !== was); i++) { was = srv.seen.length; await new Promise((r) => setTimeout(r, 500)); } return srv.seen.length; } finally { k.destroy(); srv.stop(); } };
  const M = ["sendTransaction", "simulateTransaction", "getProgramAccounts", "getSignatureStatuses", "getMultipleAccounts"], n = await Promise.all([...M.map((m) => at(m, {})), at("sendTransaction", { LEAN_RPC_SOCKETS: "2" }), at("getMultipleAccounts", { LEAN_RPC_SOCKETS: "2" })]);
  assert.deepEqual(n, [12, 4, 6, 3, 3, 12, 2]);
});
test("lanes: they are the keeper's choice; without them all requests share one pool, as the price pusher wants", async () => { assert.equal(await beside("simulateTransaction", 3, "getSlot", false), Infinity); });
test("lanes: a request is ended at its deadline, also while it still waits for a socket, and its socket serves the next one", async () => {
  const hung = new Set(["simulateTransaction"]), srv = await server(hung), k = createKeepAliveFetch({ agentOpts: { ca: srv.cert }, laneOf: (m) => ({ name: "one", sockets: 1, deadlineMs: m === "getHealth" ? null : 400 }) });
  try {
    const t = Date.now(), r = await Promise.allSettled([1, 2, 3].map(() => call(k as never, srv.url, "simulateTransaction")));
    assert.ok(r.every((x) => x.status === "rejected" && /timed out/.test(String(x.reason))), JSON.stringify(r)); assert.ok(Date.now() - t >= 390 && Date.now() - t < 1_500, `${Date.now() - t} ms`); assert.ok(srv.seen.length <= 2, "the ones that waited are not sent afterwards");
    hung.clear(); assert.equal((await call(k as never, srv.url, "getSlot")).status, 200);
    hung.add("getHealth"); call(k as never, srv.url, "getHealth").catch(() => {}); await new Promise((r) => setTimeout(r, 50)); // holds the only socket for good
    const b = Date.now(); await assert.rejects(Promise.race([call(k as never, srv.url, "getSlot"), new Promise((r) => setTimeout(r, 1_500))]), /timed out/); assert.ok(Date.now() - b < 1_200, `${Date.now() - b} ms`);
  } finally { k.destroy(); srv.stop(); }
});
test("failover: a burst of HTTP 5xx is one outage too", async () => {
  let bad = false, now = 1_000_000; const log: string[] = [];
  const base = async (_u: unknown, init?: RequestInit) => { const j = JSON.parse(String(init?.body)); if (bad && j.method === "sendTransaction") { await new Promise((r) => setTimeout(r, 30)); return new Response("bad gateway", { status: 502 }); } return new Response(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: j.method === "getGenesisHash" ? GENESIS_HASH.devnet : j.method === "getSlot" ? 1_000 : j.method === "getHealth" ? "ok" : { context: { slot: 1_000 }, value: true } }), { status: 200 }); };
  const f = new RpcFailover({ cluster: "devnet", urls: ["https://primary.example"], base: base as never, expectedGenesis: GENESIS_HASH.devnet, backoffBaseMs: 10_000, now: () => now, log: (l) => log.push(l) });
  const send = () => f.fetch("https://primary.example", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [] }) });
  await send(); bad = true; await Promise.allSettled(Array.from({ length: 12 }, send)); bad = false;
  assert.equal(log.filter((l) => /endpoint #0 .* DOWN/.test(l)).length, 1, log.join("\n")); now += 10_500; assert.equal((await send()).status, 200, log.join("\n"));
});
test("failover: requests that fail together are one outage: the only endpoint is paused once, not for a time doubled by each of them", async () => {
  let hang = false, back = 0; const log: string[] = [];
  const base = async (_u: unknown, init?: RequestInit) => { const j = JSON.parse(String(init?.body)); if (hang && j.method === "sendTransaction") { await new Promise((r) => setTimeout(r, 60)); throw new Error("request timed out"); } const result = j.method === "getGenesisHash" ? GENESIS_HASH.devnet : j.method === "getSlot" ? 1_000 : j.method === "getHealth" ? "ok" : { context: { slot: 1_000 }, value: true }; return new Response(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }), { status: 200 }); };
  const f = new RpcFailover({ cluster: "devnet", urls: ["https://primary.example"], base: base as never, expectedGenesis: GENESIS_HASH.devnet, backoffBaseMs: 200, now: () => Date.now() - back, log: (l) => log.push(l) });
  const send = () => f.fetch("https://primary.example", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [] }) });
  await send(); hang = true; await Promise.allSettled(Array.from({ length: 12 }, send)); hang = false;
  assert.equal(log.filter((l) => / DOWN \(3 consecutive/.test(l)).length, 1, log.join("\n")); assert.equal(log.filter((l) => /endpoint #0 .* DOWN/.test(l)).length, 1, log.join("\n"));
  await new Promise((r) => setTimeout(r, 250)); assert.equal((await send()).status, 200, log.join("\n"));
  back = 3_600_000; hang = true; await Promise.allSettled(Array.from({ length: 12 }, send)); // the wall clock was set back one hour: the next outage still counts
  assert.equal(log.filter((l) => /endpoint #0 .* DOWN/.test(l)).length, 2, log.join("\n"));
});
