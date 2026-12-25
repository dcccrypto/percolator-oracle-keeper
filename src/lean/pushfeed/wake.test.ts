/** The wake: floods, a dropped or silent websocket (against a local fake server), the switch, and that the key is never logged. */
import test from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo, Socket } from "node:net";
import { Keypair } from "@solana/web3.js";
import { parseConfig, secretsOf } from "./config.ts";
import { FakeSocket, world } from "./wake-testkit.ts";
import { logSocket, pollRunner, WARMS_PER_MIN } from "./wake.ts";

test("poll runner: never two polls at once, however many triggers; triggered polls at least 1 s apart with one trailing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const starts: number[] = [];
  let running = 0, peak = 0;
  const r = pollRunner({ everyMs: 10_000, poll: async () => { starts.push(Date.now()); peak = Math.max(peak, ++running); await new Promise((res) => setTimeout(res, 2_500)); running--; return 1; } });
  void r.run();
  const step = async (n: number, each?: () => void) => { for (let i = 0; i < n; i++) { each?.(); t.mock.timers.tick(100); for (let j = 0; j < 3; j++) await new Promise((res) => setImmediate(res)); } };
  await step(100, () => r.trigger()); // 100 triggers in 10 s, each poll takes 2.5 s
  assert.equal(peak, 1);
  assert.ok(starts.length <= 5, `${starts.length} polls`);
  assert.ok(starts.every((s, i) => i === 0 || s - starts[i - 1]! >= 2_500));
  const before = starts.length;
  await step(400);
  assert.ok(starts.length - before <= 4, "one trailing poll, then only the 10 s ones");
  r.stop();
});

test("100 notifications for nothing: a bounded number of polls and no extra tick", async (t) => {
  const quiet = async (flood: boolean) => {
    const w = await world(t);
    await w.advance(30_100);
    const at = { polls: w.stats.polls, ticks: w.stats.ticks };
    for (let i = 0; i < 100; i++) { if (flood) w.notify(); await w.advance(100); }
    await w.advance(10_000);
    const d = { polls: w.stats.polls - at.polls, ticks: w.stats.ticks - at.ticks, peak: w.stats.pollPeak };
    w.service!.stop(); t.mock.timers.reset();
    return d;
  };
  const without = await quiet(false), with100 = await quiet(true);
  t.diagnostic(`20 s: without ${without.polls} polls ${without.ticks} ticks; with 100 notifications ${with100.polls} polls ${with100.ticks} ticks`);
  assert.ok(with100.polls <= 15, `${with100.polls} polls`); // 1 a second for the 10 s of the flood, two retries, the fallback
  assert.equal(with100.ticks, without.ticks);
  assert.equal(with100.peak, 1);
});

test(`a flood of new feeds: at most ${WARMS_PER_MIN} extra ticks a minute`, async (t) => {
  const run = async (feeds: number) => {
    const w = await world(t);
    await w.advance(30_100);
    const at = w.stats.ticks;
    for (let i = 0; i < 50; i++) { if (i < feeds) { w.create(); w.notify(); } await w.advance(1_000); }
    const n = { ticks: w.stats.ticks - at, peak: w.stats.tickPeak, capped: w.logs.filter((l) => l.startsWith("PFP WARM capped=")).length };
    w.service!.stop(); t.mock.timers.reset();
    return n;
  };
  const none = await run(0), many = await run(30);
  t.diagnostic(`50 s: ${none.ticks} ticks without new feeds, ${many.ticks} with 30 new feeds`);
  assert.equal(many.ticks - none.ticks, WARMS_PER_MIN);
  assert.equal(many.peak, 1);
  assert.equal(many.capped, 1);
});

test("a dropped websocket falls back to the 10 s poll with the old timing, and comes back", async (t) => {
  const w = await world(t);
  await w.advance(30_100);
  assert.ok(w.service!.connected());
  FakeSocket.refuse = true;
  w.socket()!.onclose!({ code: 1006 });
  assert.ok(!w.service!.connected());
  const t1 = Date.now(), slow = w.create();
  await w.advance(50_000);
  const s1 = (w.firstPost(slow)! - t1) / 1000;
  const downs = w.logs.filter((l) => l.startsWith("PFP WS state=down"));
  assert.deepEqual(downs.slice(0, 5).map((l) => Number(/retryMs=(\d+)/.exec(l)![1])), [1000, 2000, 4000, 8000, 16000]);
  FakeSocket.refuse = false;
  await w.advance(40_000);
  assert.ok(w.service!.connected(), "back");
  const t2 = Date.now(), fast = w.create();
  await w.advance(1_000); w.notify();
  await w.advance(20_000);
  const s2 = (w.firstPost(fast)! - t2) / 1000;
  t.diagnostic(`first post: ${s1.toFixed(1)} s with the websocket down, ${s2.toFixed(1)} s after it came back`);
  assert.ok(s1 > 13 && s1 <= 50, `${s1}`);
  assert.ok(s2 <= 13, `${s2}`);
});

test("a market check that waits long for the RPC does not hold the new feed back", async (t) => {
  const w = await world(t);
  await w.advance(30_100);
  w.slowMarketCheck(40_000);
  const t1 = Date.now(), feed = w.create();
  await w.advance(1_000); w.notify();
  await w.advance(20_000);
  assert.ok((w.firstPost(feed)! - t1) / 1000 <= 13);
});

/** a websocket server in a few lines: text frames of under 64 KiB, client frames masked */
async function server() {
  const conns: { socket: Socket; got: any[]; send(x: unknown): void }[] = [];
  const mode = { answerPing: true };
  const srv = http.createServer();
  srv.on("upgrade", (req, socket: Socket) => {
    const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const c = { socket, got: [] as any[], send(x: unknown) { const b = Buffer.from(JSON.stringify(x)), head = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]); socket.write(Buffer.concat([head, b])); } };
    conns.push(c);
    let buf = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2) {
        let n = buf[1]! & 127, o = 2;
        if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; }
        if (buf.length < o + 4 + n) return;
        const mask = buf.subarray(o, o + 4), body = Buffer.from(buf.subarray(o + 4, o + 4 + n)).map((x, i) => x ^ mask[i % 4]!), op = buf[0]! & 15;
        buf = buf.subarray(o + 4 + n);
        if (op !== 1) continue;
        const m = JSON.parse(Buffer.from(body).toString());
        c.got.push(m);
        if (m.method === "logsSubscribe") c.send({ jsonrpc: "2.0", id: m.id, result: 0 });
        else if (mode.answerPing) c.send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid subscription id" } });
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { conns, mode, port: (srv.address() as AddressInfo).port, close: () => { for (const c of conns) c.socket.destroy(); srv.close(); } };
}
const until = async (what: string, f: () => boolean) => { for (let i = 0; i < 500; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`timed out: ${what}`); };

test("real socket: subscribes to the log address, wakes on a notification, pings, drops a silent line, reconnects; the key is in no log line", async (t) => {
  const s = await server(), logs: string[] = [], address = Keypair.generate().publicKey, key = "SECRET-0123456789abcdef";
  let woke = 0;
  const sock = logSocket({ url: `ws://127.0.0.1:${s.port}/?api-key=${key}`, address, onNotify: () => woke++, log: (l) => logs.push(l), pingMs: 100, timeoutMs: 150, backoffMinMs: 20, backoffMaxMs: 100 });
  t.after(() => { sock.stop(); s.close(); });
  sock.start();
  await until("subscribed", () => sock.connected());
  assert.deepEqual(s.conns[0]!.got[0].params, [{ mentions: [address.toBase58()] }, { commitment: "confirmed" }]);
  assert.equal(woke, 1, "once on subscribing");
  s.conns[0]!.send({ jsonrpc: "2.0", method: "logsNotification", params: { result: { value: { logs: ["x"], err: null } }, subscription: 0 } });
  await until("notified", () => woke === 2);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(s.conns.length, 1, "answered pings keep the line");
  assert.ok(s.conns[0]!.got.length >= 4);
  s.mode.answerPing = false;
  await until("silent line dropped", () => logs.some((l) => l.includes("why=silent")));
  s.mode.answerPing = true;
  await until("reconnected", () => s.conns.length >= 2 && sock.connected());
  s.conns.at(-1)!.socket.destroy();
  await until("reconnected after a cut", () => s.conns.length >= 3 && sock.connected());
  s.close(); // nobody listens any more
  await until("refused", () => logs.filter((l) => l.includes("state=down")).length >= 5);
  assert.ok(!sock.connected());
  assert.ok(logs.every((l) => !l.includes(key) && !l.includes("127.0.0.1") && !l.includes("api-key")), logs.join("\n"));
});

test("a URL the WebSocket refuses is not quoted", () => {
  const logs: string[] = [];
  logSocket({ url: "http//nonsense?api-key=SECRET123456", address: Keypair.generate().publicKey, onNotify: () => {}, log: (l) => logs.push(l) }).start();
  assert.deepEqual(logs, ["PFP WS state=down why=bad_url_or_no_websocket"]);
});

test("the switch: off leaves the config as it was; on takes PFP_WS_URL or the key file; a bad setting never stops the pusher or quotes a value", () => {
  const env = { PFP_RPC_URL: "http://127.0.0.1:1/x", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "d", PFP_USER_FEEDS: "1", PFP_ADAPTER_PROGRAM: "a", PFP_CORE_PROGRAM: "c" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-ws-")), file = path.join(dir, "k.ws"), k = "abcd1234-abcd-1234-abcd-1234567890ab";
  fs.writeFileSync(file, `${k}\nsecond line\n`, { mode: 0o600 });
  const off = parseConfig(env, []);
  assert.deepEqual(parseConfig({ ...env, PFP_WS_URL: "wss://x.invalid", PFP_WS_KEY_FILE: file }, []), off);
  assert.equal(off.wake, undefined);
  const on = (more: Record<string, string>) => parseConfig({ ...env, PFP_WS_WAKE: "1", ...more }, []).wake;
  const c = parseConfig({ ...env, PFP_WS_WAKE: "1", PFP_WS_KEY_FILE: file }, []);
  assert.equal(c.wake!.url, `wss://devnet.helius-rpc.com/?api-key=${k}`);
  assert.ok(secretsOf(c).includes(k) && secretsOf(c).includes(c.wake!.url!));
  assert.equal(on({ PFP_WS_URL: "wss://x.invalid/a", PFP_WS_KEY_FILE: file })!.url, "wss://x.invalid/a");
  assert.equal(on({ PFP_WS_URL: "ws://127.0.0.1:9" })!.url, "ws://127.0.0.1:9");
  const bad = path.join(dir, "bad.ws"); fs.writeFileSync(bad, "not a key: SECRETVALUE\n", { mode: 0o600 });
  for (const m of [{}, { PFP_WS_URL: "ws://elsewhere.invalid/SECRETVALUE" }, { PFP_WS_URL: "SECRETVALUE" }, { PFP_WS_KEY_FILE: bad }, { PFP_WS_KEY_FILE: path.join(dir, "none") }] as Record<string, string>[]) {
    const w = on(m)!;
    assert.equal(w.url, undefined); assert.ok(w.problem && !w.problem.includes("SECRETVALUE"), w.problem);
  }
});
