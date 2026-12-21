#!/usr/bin/env node
// Fault-injecting JSON-RPC proxy for the Lean keeper's RPC-recovery proof (local simnet only).
//   node scripts/lean-fault-proxy.mjs <listenPort> <targetUrl> <controlFile>
// The control file holds one word, re-read on every request:
//   ok            forward
//   http500       answer 500 (an overloaded node)
//   http429       answer 429 with Retry-After: 1
//   drop          destroy the socket (connection reset)
//   slow:<ms>     forward after a delay
//   stale         answer getSlot / getLatestBlockhash from a frozen copy of the first reply (a node stuck behind)
// Refuses a non-loopback target. Counts requests per mode and prints them every 10 s.
import http from "node:http";
import fs from "node:fs";
const [port, target, ctl] = process.argv.slice(2);
if (!port || !target || !ctl) { console.error("usage: lean-fault-proxy.mjs <listenPort> <targetUrl> <controlFile>"); process.exit(2); }
const t = new URL(target);
if (!["127.0.0.1", "localhost"].includes(t.hostname)) { console.error("refusing a non-loopback target"); process.exit(2); }
const mode = () => { try { return fs.readFileSync(ctl, "utf8").trim() || "ok"; } catch { return "ok"; } };
const counts = {}; const frozen = {};
const bump = (m) => { const k = m.split(":")[0]; counts[k] = (counts[k] ?? 0) + 1; };
const forward = (body, res, delay = 0) => setTimeout(() => {
  const r = http.request({ host: t.hostname, port: t.port, path: "/", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (up) => {
    const chunks = []; up.on("data", (c) => chunks.push(c)); up.on("end", () => { res.writeHead(up.statusCode ?? 200, { "content-type": "application/json" }); res.end(Buffer.concat(chunks)); });
  });
  r.on("error", () => { res.writeHead(502); res.end(); }); r.end(body);
}, delay);
http.createServer((req, res) => {
  const chunks = []; req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString(); const m = mode(); bump(m);
    if (m === "http500") { res.writeHead(500); return res.end("overloaded"); }
    if (m === "http429") { res.writeHead(429, { "retry-after": "1" }); return res.end("rate limited"); }
    if (m === "drop") { req.socket.destroy(); return; }
    if (m === "stale") {
      let method = ""; try { method = JSON.parse(body).method; } catch { /* batch */ }
      if (method === "getSlot" || method === "getLatestBlockhash") {
        if (frozen[method]) { res.writeHead(200, { "content-type": "application/json" }); return res.end(frozen[method].replace(/"id":\d+/, `"id":${JSON.parse(body).id}`)); }
        const r = http.request({ host: t.hostname, port: t.port, path: "/", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (up) => {
          const cs = []; up.on("data", (c) => cs.push(c)); up.on("end", () => { frozen[method] = Buffer.concat(cs).toString(); res.writeHead(200, { "content-type": "application/json" }); res.end(frozen[method]); });
        }); r.end(body); return;
      }
    }
    forward(body, res, m.startsWith("slow:") ? Number(m.slice(5)) || 0 : 0);
  });
}).listen(Number(port), "127.0.0.1", () => console.log(`fault proxy 127.0.0.1:${port} -> ${target}, control ${ctl}`));
setInterval(() => console.log(`${new Date().toISOString()} proxy requests by mode ${JSON.stringify(counts)}`), 10_000).unref();
