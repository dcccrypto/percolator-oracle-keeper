import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";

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
