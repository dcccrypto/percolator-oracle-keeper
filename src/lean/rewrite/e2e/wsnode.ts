/** Helper of service.test.ts: a websocket node on this machine. It refuses the first `refuse` subscriptions; to every other one it sends the answer and the first two prices in ONE write, so that all are read together. `then` "hangUp": the socket is ended in the write that answers the second subscription. "close": 100 ms after the last refusal it sends a clean close (1000) */
import http from "node:http"; import { createHash } from "node:crypto"; import type { Socket } from "node:net";
const frame = (o: unknown) => { const b = Buffer.from(JSON.stringify(o)); return Buffer.concat([Buffer.from(b.length < 126 ? [0x81, b.length] : [0x81, 126, b.length >> 8, b.length & 255]), b]); };
/** a price of subscription `id` at `slot`: of one account, or of one account under a program */
function price(id: number, slot: number, program: string | null) {
  const account = { data: ["", "base64"], executable: false, lamports: 1, owner: "11111111111111111111111111111111", rentEpoch: 0 };
  return { jsonrpc: "2.0", method: program ? "programNotification" : "accountNotification", params: { subscription: id, result: { context: { slot }, value: program ? { pubkey: program, account } : account } } };
}
export async function wsNode(refuse: number, then?: "hangUp" | "close"): Promise<{ url: string; asked: () => number; stop: () => void }> {
  let asked = 0; const open = new Set<Socket>(), s = http.createServer();
  s.on("upgrade", (q, k: Socket) => {
    open.add(k); k.on("error", () => undefined); k.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")}\r\n\r\n`);
    let buf = Buffer.alloc(0); k.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 6) return; let len = buf[1]! & 127, at = 2; if (len === 126) { len = buf.readUInt16BE(2); at = 4; } if (buf.length < at + 4 + len) return;
        const text = (buf[0]! & 15) === 1, mask = buf.subarray(at, at + 4), body = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((x, i) => x ^ mask[i % 4]!); buf = buf.subarray(at + 4 + len);
        if (!text) continue; const r = JSON.parse(Buffer.from(body).toString()) as { id?: number; method: string; params: unknown[] }; if (!r.id || !/Subscribe$/.test(r.method)) continue;
        if (++asked <= refuse) { k.write(frame({ jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "too many" } })); if (then === "close" && asked === refuse) setTimeout(() => k.end(Buffer.from([0x88, 2, 0x03, 0xe8])), 100); continue; }
        const program = r.method === "programSubscribe" ? String(r.params[0]) : null, all = Buffer.concat([frame({ jsonrpc: "2.0", id: r.id, result: asked }), frame(price(asked, 1, program)), frame(price(asked, 2, program))]);
        if (then === "hangUp" && asked === 2) k.end(all); else k.write(all);
      }
    });
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { url: `ws://127.0.0.1:${(s.address() as { port: number }).port}`, asked: () => asked, stop: () => { for (const k of open) k.destroy(); s.close(); } };
}
