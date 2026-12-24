import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { CoSigner, type Quote, type RelayLeg } from "./one-tx.ts";
import { ChainView, CorePoster, PairPusher, markOf, sendTo, type LegView } from "./one-tx-engine.ts";

const K = () => Keypair.generate(), pk = () => K().publicKey, relay = pk(), core = pk(), root = pk(), set = pk(), A = K(), B = K(), keys = { a: { key: A.publicKey, idx: 0 }, b: { key: B.publicKey, idx: 1 } }, T = 1_798_000_000_000, FID = "11".repeat(32), FID2 = "22".repeat(32);
const leg = (name: string): RelayLeg => ({ name, relay, cfg: pk(), market: pk(), source: pk(), relayPda: pk(), percolator: core, root, set });
function chain(legs: RelayLeg[]) {
  let now = T, slotCb: any; const st: { err: any }[] = [], conn: any = { getLatestBlockhash: async () => ({ blockhash: bs58.encode(Buffer.alloc(32, 3)), lastValidBlockHeight: 1 }), getMultipleAccountsInfo: async (k: PublicKey[]) => k.map(() => null), onAccountChange: () => 1, onSlotChange: (f: any) => ((slotCb = f), 2), removeAccountChangeListener: async () => {}, removeSlotChangeListener: async () => {}, getMinimumBalanceForRentExemption: async () => 1, getSignatureStatuses: async () => ({ value: [st.length ? st.shift()! : { err: null }] }) };
  const view = new ChainView(conn, legs, { now: () => now, resyncMs: 1e9 }); const see = (n: string, x: Partial<LegView>) => (view as any).put(legs.find((l) => l.name === n), 0, x);
  return { view, see, st, slot: (s: number) => slotCb({ slot: s }), at: (x: number) => { now = x; }, now: () => now };
}
const tickOver = () => new Promise((r) => setTimeout(r, 15));
async function pairWorld(o: { b?: () => Quote | null; ask?: any; cfg?: any } = {}) {
  const legs = [leg("BTC"), leg("ETH")], c = chain(legs), px: Record<string, bigint> = { BTC: 100_000_000n, ETH: 50_000_000n }, q = (n: string): Quote => ({ price: px[n]!, seenMs: c.now() }), sent: Buffer[] = [], co = new CoSigner({ key: B, keys, legs, quote: o.b ? o.b : q, now: c.now }), infos: any[] = [], landed: any[] = [], logs: string[] = [];
  const p = new PairPusher({ view: c.view, key: A, keys, legs, quote: q, ask: o.ask ?? (async (x: any) => co.answer(x)), send: async (r) => { sent.push(r); return "s"; }, now: c.now, cfg: { rule: { every: 2, maxGapMs: 4_000 }, ...o.cfg }, onSent: (s) => infos.push(s), onLanded: (...a) => landed.push(a), log: (l) => logs.push(l) }); await c.view.start(); c.see("BTC", { mark: 100_000_000n }); c.see("ETH", { mark: 50_000_000n }); return { ...c, px, sent, infos, landed, logs, p };
}
test("pair lane: one transaction a slot, only the markets that moved, all again on the timer", async () => {
  const w = await pairWorld(); w.slot(10); await tickOver(); assert.deepEqual(w.infos[0].legs, ["BTC", "ETH"], "the first one carries all"); w.at(T + 100); w.px.BTC = 100_030_000n; w.p.poke(); await tickOver(); assert.equal(w.sent.length, 1, "not twice in slot 10");
  w.slot(11); await tickOver(); assert.deepEqual(w.infos[1].legs, ["BTC"]); w.at(T + 200); w.see("BTC", { mark: 100_030_000n }); w.slot(12); await tickOver(); assert.equal(w.sent.length, 2, "nothing moved"); w.px.ETH = 50_010_000n; w.p.poke(); await tickOver(); assert.deepEqual(w.infos[2].legs, ["ETH"], "in the middle of a slot"); assert.ok(w.sent.every((x) => x.length <= 1232));
  w.at(T + 4_250); w.see("ETH", { mark: 50_010_000n }); w.slot(30); await tickOver(); assert.deepEqual(w.infos[3].legs, ["BTC", "ETH"], "the timer"); await w.view.stop();
});
test("pair lane: a mark still on its way goes on getting transactions; landing is read from the relay's account", async () => {
  const w = await pairWorld(); w.px.BTC = 101_000_000n; w.slot(1); await tickOver(); for (const s of [2, 3, 4]) { w.at(T + s * 240); w.see("BTC", { mark: 100_000_000n + BigInt(s) * 100_000n }); w.slot(s); await tickOver(); } assert.equal(w.sent.length, 4); w.see("BTC", { fastMs: BigInt(T), fastSlot: 2n }); assert.deepEqual(w.landed, [["BTC", T, 2]]); w.see("BTC", { fastMs: BigInt(T) }); assert.equal(w.landed.length, 1); await w.view.stop();
});
test("pair lane: a co-signer that is away, disagrees or signs something else stops the lane, not the process", async () => {
  const away = await pairWorld({ ask: async () => { throw new Error("connection refused"); }, cfg: { failsToPause: 2, pauseMs: 1_000 } }); for (const s of [1, 2, 3]) { away.slot(s); await tickOver(); } assert.equal(away.sent.length, 0); assert.equal(away.p.counts.failed, 2); assert.match(away.logs[0]!, /pauses.*refused/); away.at(T + 1_001); away.slot(4); await tickOver(); assert.equal(away.p.counts.failed, 3); await away.view.stop();
  const apart = await pairWorld({ b: () => ({ price: 101_000_000n, seenMs: T }) }); apart.slot(1); await tickOver(); assert.equal(apart.sent.length, 0); assert.equal(apart.p.counts.refusedByCoSigner, 1); await apart.view.stop();
  const forged = await pairWorld({ ask: async (q: any) => ({ legs: q.legs, sig: Buffer.alloc(64, 1).toString("base64") }) }); forged.slot(1); await tickOver(); assert.equal(forged.sent.length, 0); assert.equal(forged.p.counts.failed, 1); await forged.view.stop();
  const other = await pairWorld({ ask: async (q: any) => ({ legs: q.legs.map((l: any) => ({ ...l, name: "X" })), sig: "" }) }); other.slot(1); await tickOver(); assert.equal(other.sent.length, 0); await other.view.stop();
});
test("pair lane: hourly budget, and the key must be pusher a", async () => { const w = await pairWorld({ cfg: { rule: { every: "slot", maxGapMs: 1 }, maxPerHour: 2 } }); for (const s of [1, 2, 3, 4]) { w.at(T + s); w.slot(s); await tickOver(); } assert.equal(w.sent.length, 2); w.at(T + 3_600_010); w.slot(9); await tickOver(); assert.equal(w.sent.length, 3); await w.view.stop(); assert.throws(() => new PairPusher({ view: w.view, key: B, keys, legs: [], quote: () => null, ask: async () => ({}) as any, send: async () => "" }), /not pusher a/); });

const upd = (a: bigint, at: bigint, b = 5n) => ({ vaa: Buffer.alloc(292), guardianSetIndex: 0, numSignatures: 3, updates: [[FID, a], [FID2, b]].map(([id, price]) => ({ feedId: Buffer.from(id as string, "hex"), message: Buffer.alloc(85), proof: [], price: price as bigint, conf: 1n, expo: -8, publishTime: at, prevPublishTime: at - 1n, priceE6: null, confE6: null })) }) as any;
async function coreWorld() { const legs = [leg("BTC"), leg("ETH")], c = chain(legs), infos: any[] = [], logs: string[] = [], S = BigInt(T / 1000), p = new CorePoster({ view: c.view, payer: A, feeds: [{ feedId: FID, leg: legs[0]! }, { feedId: FID2, leg: legs[1]! }], shardId: 0, send: async () => "s", now: c.now, sleep: async (ms) => { c.at(c.now() + ms); }, onSent: (s) => infos.push(s), log: (l) => logs.push(l) }); await c.view.start(); return { ...c, p, infos, logs, S }; }
test("Core lane: posts a move or on the timer, never the same second twice", async () => {
  const w = await coreWorld(); assert.equal(await w.p.post(upd(1_000_000n, w.S)), "s"); assert.deepEqual(w.infos[0].legs, ["BTC", "ETH"]); assert.equal(await w.p.post(upd(2_000_000n, w.S)), null, "the same second"); assert.equal(await w.p.post(upd(1_000_050n, w.S + 1n)), null, "half a bp"); assert.equal(await w.p.post(upd(1_000_100n, w.S + 2n)), "s"); w.at(T + 20_000); assert.equal(await w.p.post(upd(1_000_100n, w.S + 20n)), "s"); assert.equal(w.p.counts.landed, 3); await w.view.stop();
});
test("Core lane: a refused crank is left out and the prices still land; a lost one is sent anew", async () => {
  const w = await coreWorld(); w.st.push({ err: { InstructionError: [8, { Custom: 77 }] } }); assert.equal(await w.p.post(upd(1_000_000n, w.S)), "s"); assert.deepEqual(w.infos.map((x) => x.legs), [["BTC", "ETH"], ["BTC"]]); assert.match(w.logs[0]!, /ETH.*77/); assert.equal(await w.p.post(upd(1_100_000n, w.S + 1n)), "s"); assert.deepEqual(w.infos[2].legs, ["BTC"], "still on the bench"); w.at(T + 40_000); await w.p.post(upd(1_200_000n, w.S + 40n)); assert.deepEqual(w.infos[3].legs, ["BTC", "ETH"]);
  for (let i = 0; i < 40; i++) w.st.push(null as any); assert.equal(await w.p.post(upd(1_300_000n, w.S + 41n)), null); assert.equal(w.p.counts.lost, 1); w.st.length = 0; assert.equal(await w.p.post(upd(1_300_000n, w.S + 41n)), "s"); await w.view.stop();
});
test("Core lane: no crank while the pair lane speaks, a crank again when it has been silent", async () => { const w = await coreWorld(); w.see("BTC", { fastMs: BigInt(T - 1_000) }); w.see("ETH", { fastMs: BigInt(T - 5_000) }); assert.deepEqual(w.p.plan(upd(1n, w.S)).legs.map((l) => l.name), ["ETH"]); w.at(T + 3_000); assert.deepEqual(w.p.plan(upd(1n, w.S + 3n)).legs.map((l) => l.name), ["BTC", "ETH"]); assert.deepEqual(w.p.plan(upd(1n, w.S - 6n)).legs, [], "older than the last fast price"); await w.view.stop(); });
test("both market layouts, and sending to several places", async () => {
  const a = Buffer.alloc(464), b = Buffer.alloc(424); a.writeBigUInt64LE(7n, 80); b.writeBigUInt64LE(8n, 280); assert.equal(markOf(a), 7n); assert.equal(markOf(b), 8n); assert.throws(() => markOf(Buffer.alloc(10)));
  const f = (async (u: string) => (u === "bad" ? Promise.reject(new Error("down")) : { status: 200, json: async () => (u === "no" ? { error: { message: "full" } } : { result: "sig" }) })) as any; assert.equal(await sendTo(["bad", "no", "ok"], f)(Buffer.alloc(1)), "sig"); await assert.rejects(sendTo(["bad", "no"], f)(Buffer.alloc(1)), /down; send: full/);
});
