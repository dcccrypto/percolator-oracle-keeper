/** The parts of the wish poster that need no chain: its ears (messages in the shape of a node's), the hash of its poster, who has a say, and the starts that are refused */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";
import { whichKeeper } from "../../rewrite/main.js";
import { earsFrom } from "../main.js";
import type { Clock } from "../nodes.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { sockets, type Socket, type Told } from "./ears.js";
import { Wishes } from "./wishes.js";

/** the poster of the order servers, byte for byte: percolator-lean a1bbe6ec, companions/orders-relay/posts.mjs (its own tests are there) */ const POSTS = "0094746c7d3cc8cb25bd6d6a5a1f17e1acdbebb021bda8db5a004fecfc772fb8";
test("posts.mjs is the file of the order servers, unchanged", () => { assert.equal(createHash("sha256").update(readFileSync(new URL("./posts.mjs", import.meta.url))).digest("hex"), POSTS); });

class Hand implements Clock { t = 0; private l: { at: number; f: () => void }[] = []; now(): number { return this.t; } sleep(ms: number): Promise<void> { return new Promise((f) => { this.l.push({ at: this.t + ms, f }); }); }
  async go(ms: number): Promise<void> { const end = this.t + ms; for (;;) { await new Promise((r) => setImmediate(r)); const x = this.l.filter((y) => y.at <= end).sort((a, b) => a.at - b.at)[0]; if (!x) break; this.l.splice(this.l.indexOf(x), 1); this.t = Math.max(this.t, x.at); x.f(); } this.t = end; } }
const listen = () => {
  const clock = new Hand(), open: (Socket & { sent: any[]; closed: boolean })[] = [], said: string[] = [], lines: string[] = [], program = Keypair.generate().publicKey, stop = new AbortController();
  const told: Told = { wish: (n, k, d, s) => said.push(`wish ${n} ${k} ${d.length} ${s}`), heard: (n, k, e, l, s) => said.push(`heard ${n} ${k} ${JSON.stringify(e)} ${l.length} ${s}`), hash: (n, h, s) => said.push(`hash ${n} ${h} ${s}`), up: (n, is) => said.push(`up ${n} ${is}`) };
  sockets({ urls: ["wss://node/?api-key=SECRET"], program, clock, log: (l) => lines.push(l), open: () => { const x = { sent: [] as any[], closed: false, send(y: string) { x.sent.push(JSON.parse(y)); }, close() { x.closed = true; }, onopen: null, onmessage: null, onclose: null, onerror: null } as Socket & { sent: any[]; closed: boolean }; open.push(x); return x; } })(0, told, stop.signal);
  const say = (x: Socket, m: unknown) => x.onmessage?.({ data: typeof m === "string" ? m : JSON.stringify(m) }), note = (x: Socket, subscription: number, slot: number, value: unknown) => say(x, { jsonrpc: "2.0", method: "someNotification", params: { subscription, result: { context: { slot }, value } } }); return { clock, open, said, lines, program, stop, say, note };
};
test("an ear: three subscriptions, what it is told goes to the right place, and what is no message of a node changes nothing", async () => {
  const { clock, open, said, program, say, note } = listen(); await clock.go(1); const [x] = open; x.onopen!(); assert.deepEqual(x.sent.map((m) => m.method), ["accountSubscribe", "programSubscribe", "logsSubscribe"]);
  assert.deepEqual(x.sent[1].params, [program.toBase58(), { encoding: "base64", commitment: "confirmed", filters: [{ dataSize: 320 }, { memcmp: { offset: 6, bytes: "2" } }] }]); assert.deepEqual(x.sent[2].params, [{ mentions: [program.toBase58()] }, { commitment: "confirmed" }]);
  note(x, 11, 5, { pubkey: "x", account: { data: ["", "base64"] } }); say(x, "not json"); say(x, { id: 9, result: 4 }); say(x, null); assert.deepEqual(said, []); [21, 22, 23].forEach((result, i) => say(x, { id: i + 1, result })); assert.deepEqual(said, ["up 0 true"]);
  const h = Buffer.alloc(48, 3); note(x, 21, 7, { data: [h.toString("base64"), "base64"] }); note(x, 22, 8, { pubkey: "seat", account: { data: [Buffer.alloc(320).toString("base64"), "base64"] } }); note(x, 23, 9, { signature: "sig", err: null, logs: ["a", "b"] }); note(x, 23, 9, null); note(x, 21, 9, { data: ["", "base64"] });
  assert.deepEqual(said.slice(1), [`hash 0 ${bs58.encode(Buffer.alloc(32, 3))} 7`, "wish 0 seat 320 8", "heard 0 sig null 2 9"]);
});
test("an ear that says nothing for 8 s, is cut, or may not hear the wishes is opened again, each time later; one without logs goes on; its address is never logged", async () => {
  const { clock, open, said, lines, say, stop, note } = listen(); await clock.go(1); open[0].onopen!(); [1, 2, 3].forEach((id) => say(open[0], { id, result: id })); await clock.go(5_000); note(open[0], 1, 1, { data: [Buffer.alloc(48).toString("base64")] }); await clock.go(7_000); assert.equal(open.length, 1); await clock.go(3_000); assert.equal(open.length, 2); assert.ok(open[0].closed); assert.equal(said.at(-1), "up 0 false");
  open[1].onopen!(); say(open[1], { id: 2, error: { message: "Method not found" } }); await clock.go(400); assert.equal(open.length, 2, "a longer pause"); await clock.go(200); assert.equal(open.length, 3); open[2].onclose!(); await clock.go(900); assert.equal(open.length, 3); await clock.go(200); assert.equal(open.length, 4);
  open[3].onopen!(); say(open[3], { id: 3, error: { message: "no" } }); say(open[3], { id: 2, result: 5 }); assert.equal(said.at(-1), "up 0 true"); stop.abort(); assert.ok(open[3].closed); await clock.go(60_000); assert.equal(open.length, 4); assert.ok(!lines.join().includes("SECRET")); assert.ok(lines.some((l) => /silent/.test(l)));
});
test("the websockets of the nodes: the same address, or named one for each; on mainnet only encrypted", () => {
  const n = [{ rpcEndpoint: "https://a/?k=1" }, { rpcEndpoint: "http://127.0.0.1:9000/x" }]; assert.deepEqual(earsFrom({}, "devnet", n), ["wss://a/?k=1", "ws://127.0.0.1:9000/x"]); assert.deepEqual(earsFrom({ LEAN_WISH_WS: "wss://c, wss://d" }, "mainnet", n), ["wss://c", "wss://d"]);
  assert.throws(() => earsFrom({ LEAN_WISH_WS: "wss://c" }, "devnet", n), /1 websocket\(s\) for 2/); assert.throws(() => earsFrom({ LEAN_WISH_WS: "wss://c,ws://d" }, "mainnet", n), /wss/); assert.throws(() => earsFrom({ LEAN_WISH_WS: "wss://c,https://d" }, "devnet", n), /wss/); assert.doesNotThrow(() => earsFrom({}, "mainnet", n));
});
test("LEAN_KEEPER=wishes starts it, and only a name that is known starts anything", () => { assert.equal(whichKeeper({ LEAN_KEEPER: " wishes " }), "wishes"); assert.throws(() => whichKeeper({ LEAN_KEEPER: "wish" })); });
test("a node has no say after three failures in a row over 12 s; three within a second are not enough, also when another one was an hour ago; one answer gives it back", async () => {
  const clock = new Hand(), key = Keypair.generate(), pins = { percolator: key.publicKey, dex: key.publicKey, feedRelay: key.publicKey, riskController: key.publicKey }, k = new Wishes({ nodes: [{}, {}] as any, listen: () => undefined, pins, clock, payer: key, live: false, perMin: 600, log: () => undefined }) as any;
  const ask = async (f: () => Promise<unknown>) => { const x = k.one(0, "x", f).catch(() => undefined); k.go(); await clock.go(1); await x; }, fail = () => ask(() => Promise.reject(new Error("429"))), mute = () => k.all((n: number) => n === 1);
  await fail(); await clock.go(3_600_000); await fail(); await fail(); assert.equal(mute(), false); await fail(); await clock.go(13_000); assert.equal(mute(), false, "three within a second, then nobody asked"); await fail(); assert.equal(mute(), true); await clock.go(3_600_000); assert.equal(mute(), false, "that was an hour ago"); await ask(() => Promise.resolve(1)); assert.equal(mute(), false);
  for (let i = 0; i < 3; i++) { await fail(); await clock.go(i < 2 ? 6_500 : 0); } assert.equal(mute(), true);
});
test("more wishes in a list than are kept: the newest stay, and a post that a second node does not know the blockhash of is not over", async () => {
  const clock = new Hand(), key = Keypair.generate(), rc = Keypair.generate().publicKey, cfg = Keypair.generate().publicKey, pins = { percolator: key.publicKey, dex: key.publicKey, feedRelay: key.publicKey, riskController: rc };
  const seat = (slot: number) => { const wallet = Keypair.generate().publicKey, data = Buffer.alloc(ord.SEAT_SIZE); data.writeUInt32LE(ord.SEAT_MAGIC, 0); data[5] = data[6] = 1; wallet.toBuffer().copy(data, 16); cfg.toBuffer().copy(data, 48); data.writeBigUInt64LE(BigInt(slot), 128); return { pubkey: ord.deriveSeat(rc, cfg, wallet)[0], account: { data } }; };
  const all = Array.from({ length: 520 }, (_, i) => seat(i < 4 ? 9_000 : 1_000 + i)), nodes = [{ getProgramAccounts: async () => ({ context: { slot: 9_010 }, value: all }) }, {}] as any, k = new Wishes({ nodes, listen: () => undefined, pins, clock, payer: key, live: false, perMin: 600, log: () => undefined }) as any;
  const x = k.list(0); k.go(); await clock.go(1); assert.equal(await x, true); assert.equal(k.wishes.size, 500); for (const y of all.slice(0, 4)) assert.ok(k.wishes.has(y.pubkey.toBase58()));
  const lost: string[] = [], over: unknown[] = []; k.o.nodes[0].sendRawTransaction = k.o.nodes[1].sendRawTransaction = async () => { throw new Error("Transaction simulation failed: Blockhash not found"); }; k.refused = (s: unknown) => over.push(s); k.posts.failed = (raw: string) => lost.push(raw); k.fills.set("sig", { node: 0 });
  const post = async (sent: number) => { const y = k.post({ sig: "sig", raw: "", sent }); await clock.go(1); await y; }; await post(1); assert.deepEqual([over.length, lost.length], [1, 0]); await post(2); assert.deepEqual([over.length, lost.length], [1, 1]);
});
