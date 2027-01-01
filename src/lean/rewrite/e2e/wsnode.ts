/** Helper of service.test.ts: a websocket node on this machine. It refuses the first `refuse` subscriptions; to every other one it sends the answer and the first two prices in ONE write, so that all are read together. `then` "hangUp": the socket is ended in the write that answers the second subscription. "close": 200 ms after the last refused ask it sends a clean close (1000), before either refusal is 250 ms old. "cleanClose": once the first socket has sent the prices of both subscriptions, it waits 300 ms, quiet, and sends a clean close (1000); the later sockets answer as usual. Every second refusal is told 150 ms late, so the two subscriptions fail at different times; `soonest` is the shortest time from a refusal to the next ask for the same subscription; `unsubscribed` lists `socket:id` of every unsubscribe the node got */
import http from "node:http"; import { createHash } from "node:crypto"; import type { Socket } from "node:net";
const frame = (o: unknown) => { const b = Buffer.from(JSON.stringify(o)); return Buffer.concat([Buffer.from(b.length < 126 ? [0x81, b.length] : [0x81, 126, b.length >> 8, b.length & 255]), b]); };
/** a price of subscription `id` at `slot`: of one account, or of one account under a program */
function price(id: number, slot: number, program: string | null) {
  const account = { data: ["", "base64"], executable: false, lamports: 1, owner: "11111111111111111111111111111111", rentEpoch: 0 };
  return { jsonrpc: "2.0", method: program ? "programNotification" : "accountNotification", params: { subscription: id, result: { context: { slot }, value: program ? { pubkey: program, account } : account } } };
}
export async function wsNode(refuse: number, then?: "hangUp" | "close" | "refuseUnsub" | "cleanClose"): Promise<{ url: string; asked: () => number; soonest: () => number; unsubscribed: () => string[]; stop: () => void }> {
  let asked = 0, soonest = Infinity, sockets = 0; const open = new Set<Socket>(), refused = new Map<string, number>(), unsub: string[] = [], s = http.createServer();
  s.on("upgrade", (q, k: Socket) => {
    const n = ++sockets; open.add(k); k.on("error", () => undefined); k.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")}\r\n\r\n`);
    let buf = Buffer.alloc(0); k.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 6) return; let len = buf[1]! & 127, at = 2; if (len === 126) { len = buf.readUInt16BE(2); at = 4; } if (buf.length < at + 4 + len) return;
        const text = (buf[0]! & 15) === 1, mask = buf.subarray(at, at + 4), body = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((x, i) => x ^ mask[i % 4]!); buf = buf.subarray(at + 4 + len);
        if (!text) continue; const r = JSON.parse(Buffer.from(body).toString()) as { id?: number; method: string; params: unknown[] };
        if (then !== "refuseUnsub" && /Unsubscribe$/.test(r.method)) { unsub.push(`${n}:${r.params[0]}`); k.write(frame({ jsonrpc: "2.0", id: r.id, result: true })); continue; }
        if (then === "refuseUnsub" && /Unsubscribe$/.test(r.method)) { unsub.push(`${n}:${r.params[0]}`); k.write(frame(n === 1 ? { jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "too many" } } : { jsonrpc: "2.0", id: r.id, result: true })); if (n === 1) setTimeout(() => k.end(Buffer.from([0x88, 2, 0x03, 0xe8])), 100); continue; }
        if (!r.id || !/Subscribe$/.test(r.method)) continue;
        const of = String(r.params[0]), told = refused.get(of); if (told !== undefined) soonest = Math.min(soonest, performance.now() - told); refused.delete(of);
        if (++asked <= refuse) {
          const no = () => { refused.set(of, performance.now()); if (!k.destroyed && k.writable) k.write(frame({ jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "too many" } })); };
          if (asked % 2) no(); else setTimeout(no, 150);
          if (then === "close" && asked === refuse) setTimeout(() => k.end(Buffer.from([0x88, 2, 0x03, 0xe8])), 200); continue;
        }
        const program = r.method === "programSubscribe" ? String(r.params[0]) : null, all = Buffer.concat([frame({ jsonrpc: "2.0", id: r.id, result: asked }), frame(price(asked, 1, program)), frame(price(asked, 2, program))]);
        if (then === "cleanClose" && n === 1 && asked === 2) setTimeout(() => k.end(Buffer.from([0x88, 2, 0x03, 0xe8])), 300);
        if (then === "hangUp" && asked === 2) k.end(all); else k.write(all);
      }
    });
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { url: `ws://127.0.0.1:${(s.address() as { port: number }).port}`, asked: () => asked, soonest: () => soonest, unsubscribed: () => [...unsub], stop: () => { for (const k of open) k.destroy(); s.close(); } };
}
