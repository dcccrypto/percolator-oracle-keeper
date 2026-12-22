import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair } from "@solana/web3.js";
import { EndpointRing } from "./endpoints.ts";
import { makeConnectionFactory } from "./rpcfetch.ts";

function selfSigned(): { key: string; cert: string } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-ka-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${d}/k.pem`, "-out", `${d}/c.pem`, "-subj", "/CN=localhost", "-days", "1", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  return { key: fs.readFileSync(`${d}/k.pem`, "utf8"), cert: fs.readFileSync(`${d}/c.pem`, "utf8") };
}
const ctx = { context: { slot: 7 } };
const REPLY: Record<string, unknown> = {
  getGenesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  getLatestBlockhash: { ...ctx, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 } },
  getBalance: { ...ctx, value: 5 }, getMultipleAccounts: { ...ctx, value: [null] }, getAccountInfo: { ...ctx, value: null },
  getSignatureStatuses: { ...ctx, value: [null] }, getSlot: 7, sendTransaction: "5".repeat(87),
};

test("every RPC call of the pusher (reads, blockhash, send, balance, LUT reads, status, the genesis check and the check before an endpoint switch) rides ONE keep-alive socket", async () => {
  const { key, cert } = selfSigned();
  let conns = 0; const seen: string[] = [];
  const srv = https.createServer({ key, cert }, (req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const j = JSON.parse(b); seen.push(j.method);
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: REPLY[j.method] ?? null }));
    });
  });
  srv.on("connection", () => { conns++; });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `https://localhost:${(srv.address() as { port: number }).port}`;
  const mk = makeConnectionFactory({ share: 1, log: () => {}, agentOpts: { ca: cert } });
  try {
    assert.equal(mk(url), mk(url), "one Connection (one agent) per URL: a second mk(url) must not open a second pool");
    const ring = new EndpointRing([url, url], REPLY.getGenesisHash as string, (u) => mk(u).getGenesisHash(), mk, () => {}, async () => {});
    await ring.verifyAll(); // start-up genesis check of every endpoint
    const conn = ring.current() as unknown as ReturnType<typeof mk>;
    const k = Keypair.generate().publicKey;
    await ring.getMultipleAccountsInfoAndContext([k], "confirmed");
    await ring.getBalance(k, "confirmed");
    await ring.getLatestBlockhash("confirmed");
    await ring.sendRawTransaction(Buffer.alloc(10), { skipPreflight: true });
    await ring.getSignatureStatuses(["x"]);
    await conn.getSlot("finalized"); await conn.getAddressLookupTable(k, { commitment: "confirmed" }); // the LUT helper's calls
    await (ring as unknown as { genesisOk(i: number): Promise<boolean> }).genesisOk(1); // the check made before an endpoint switch
    assert.ok(["getGenesisHash", "getMultipleAccounts", "getBalance", "getLatestBlockhash", "sendTransaction", "getSignatureStatuses", "getSlot", "getAccountInfo"].every((m) => seen.includes(m)), `methods seen: ${[...new Set(seen)]}`);
    assert.equal(seen.length, 10);
    assert.equal(conns, 1, `${seen.length} sequential calls opened ${conns} TCP connection(s)`);
  } finally { srv.close(); srv.closeAllConnections?.(); }
});

test("a 'Connection rate limits exceeded' 429 (the server closes the socket) is not retried at once: the pacer holds the whole limiter, then the next call opens ONE new connection", async () => {
  const { key, cert } = selfSigned();
  let conns = 0, n = 0;
  const srv = https.createServer({ key, cert }, (req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const j = JSON.parse(b);
      if (++n === 2) { res.writeHead(429, { "content-type": "application/json", connection: "close", "retry-after": "1" }); return res.end('{"jsonrpc":"2.0","error":{"code": 429,"message":"Connection rate limits exceeded"}, "id": 1 }'); }
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: REPLY[j.method] ?? null }));
    });
  });
  srv.on("connection", () => { conns++; });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `https://localhost:${(srv.address() as { port: number }).port}`;
  const logs: string[] = [];
  const conn = makeConnectionFactory({ share: 1, log: (l) => logs.push(l), agentOpts: { ca: cert } })(url);
  try {
    await conn.getSlot(); assert.equal(conns, 1);
    await assert.rejects(conn.getBalance(Keypair.generate().publicKey), /429|Connection rate/);
    assert.equal(n, 2, "the 429 was NOT retried inside the pacer (that would be a new connection into a limiter that is over its rate)");
    const t = Date.now();
    await conn.getSlot(); // a different method: still waits (whole-limiter hold, Retry-After 1 s + up to 50 % jitter)
    assert.ok(Date.now() - t >= 900, `waited ${Date.now() - t} ms`);
    assert.equal(n, 3); assert.equal(conns, 2, "one reconnect after the close, not a burst");
  } finally { srv.close(); srv.closeAllConnections?.(); }
});
