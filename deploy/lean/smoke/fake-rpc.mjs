// Minimal JSON-RPC stub for the image smoke test. It answers getGenesisHash with GENESIS (the pusher, indexer and lease agent check the cluster at
// start) and the liveness probes of the RPC failover (getSlot, getHealth, getBlockHeight, getEpochInfo) with a slowly moving chain. Every other
// method gets an error, so nothing can be read or sent through it.
import http from "node:http";
const port = Number(process.argv[2] ?? 18899), genesis = process.argv[3] ?? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const t0 = Date.now(), slot = () => 1_000_000 + Math.floor((Date.now() - t0) / 400), height = () => slot() - 1000;
const answer = (m) => {
  switch (m) {
    case "getGenesisHash": return genesis;
    case "getSlot": return slot();
    case "getHealth": return "ok";
    case "getBlockHeight": return height();
    case "getEpochInfo": return { absoluteSlot: slot(), blockHeight: height(), epoch: 1, slotIndex: 1, slotsInEpoch: 432000, transactionCount: 1 };
    default: return undefined;
  }
};
http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    let id = 1, m = ""; try { const j = JSON.parse(b); id = j.id; m = j.method; } catch {}
    console.log("rpc " + req.method + " " + m);
    res.writeHead(200, { "content-type": "application/json" });
    const r = answer(m);
    res.end(JSON.stringify(r !== undefined ? { jsonrpc: "2.0", id, result: r } : { jsonrpc: "2.0", id, error: { code: -32601, message: "smoke stub: " + m } }));
  });
}).listen(port, "127.0.0.1", () => console.log("fake-rpc on " + port));
