/** door.mjs PORT.. : one door to the local validator (8899) for each PORT: HTTP on PORT, its websocket on PORT+1, as web3.js wants it. Every door says devnet's genesis hash, so that each part runs the code it runs on devnet. */
import http from "node:http"; import net from "node:net";
const DEV = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
for (const port of process.argv.slice(2).map(Number)) {
  http.createServer(async (q, s) => {
    s.setHeader("access-control-allow-origin", "*"); s.setHeader("access-control-allow-headers", "*"); if (q.method === "OPTIONS") return s.end();
    const parts = []; for await (const c of q) parts.push(c); const body = Buffer.concat(parts); let x; try { x = JSON.parse(body); } catch { s.writeHead(400); return s.end(); }
    s.setHeader("content-type", "application/json");
    if (!Array.isArray(x) && x.method === "getGenesisHash") return s.end(JSON.stringify({ jsonrpc: "2.0", id: x.id, result: DEV }));
    const r = http.request({ host: "127.0.0.1", port: 8899, agent, method: "POST", path: "/", headers: { "content-type": "application/json", "content-length": body.length } }, (a) => { const out = []; a.on("data", (d) => out.push(d)); a.on("end", () => { let t = Buffer.concat(out); if (Array.isArray(x) && x.some((c) => c.method === "getGenesisHash")) t = JSON.stringify(JSON.parse(t).map((y) => (x.find((c) => c.id === y.id)?.method === "getGenesisHash" ? { ...y, result: DEV } : y))); s.statusCode = a.statusCode; s.end(t); }); });
    r.on("error", () => { if (!s.headersSent) s.writeHead(502); s.end(); }); r.end(body);
  }).listen(port, "127.0.0.1");
  net.createServer((c) => { const u = net.connect(8900, "127.0.0.1"), end = () => { c.destroy(); u.destroy(); }; c.on("error", end); u.on("error", end); c.on("close", end); u.on("close", end); c.pipe(u); u.pipe(c); }).listen(port + 1, "127.0.0.1");
}
console.log("doors up", process.argv.slice(2).join(" "));
