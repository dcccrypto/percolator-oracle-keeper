import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { createKeepAliveFetch } from "./keepalive-fetch.ts";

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
