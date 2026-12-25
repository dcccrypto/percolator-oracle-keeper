import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { MAX_AT_ONCE, Settler, SHARD_BASE, type Acc, type PoolInfo, type Pools, type Read, type SendResult } from "./seat-keeper.ts";
import { Winners } from "./seat-winners.ts";
import { account, keyOfAccount, pins, SLOT } from "./rewrite/fixtures/fixture.ts";
import { SOURCE_PUSH, SOURCE_PYTH_V2 } from "./rewrite/vendor/companions/feedrelay.js";
import * as ord from "./rewrite/vendor/companions/orders.js";
import * as core from "./rewrite/vendor/core2/index.js";
import { derivePythPriceFeedAccount, PRICE_UPDATE_V2_DISC, type PythAccumulatorUpdate } from "./vendor/percolator-cli/lean/pyth.js";

const key = () => Keypair.generate().publicKey, P = pins(), rc = P.riskController!;
const pool: ord.Pool = { program: rc, cfg: key(), percolator: P.percolator, dex: P.dex, market: keyOfAccount("market"), lpPortfolio: key(), rcPda: key() };
/** a fake chain: accounts by address, scans by size and memcmp */
class Chain {
  accs = new Map<string, Acc>(); slot = 1_000n; ts = 5_000n; t = 1_000_000; lines: string[] = []; sent: { label: string; ixs: TransactionInstruction[] }[] = [];
  /** what a send answers; a promise that never ends = a transaction that hangs */ answer: (label: string) => SendResult | Promise<SendResult> = () => ({ ok: true });
  put(k: PublicKey, data: Buffer, owner: PublicKey) { this.accs.set(k.toBase58(), { data, owner, lamports: 1 }); }
  read: Read = {
    scan: async (program, f) => [...this.accs].filter(([, a]) => a.owner.equals(program) && a.data.length === f.size && (f.memcmp ?? []).every((m) => { const want = m.bytes === "2" ? Buffer.from([1]) : m.bytes === "3" ? Buffer.from([2]) : new PublicKey(m.bytes).toBuffer(); return a.data.subarray(m.offset, m.offset + want.length).equals(want); })).map(([k, acc]) => ({ key: new PublicKey(k), acc })),
    accounts: async (ks) => ks.map((k) => this.accs.get(k.toBase58()) ?? null), clock: async () => ({ slot: this.slot, ts: this.ts }), rent: async () => 1_000_000,
  };
  base = { read: this.read, now: () => this.t, log: (l: string) => { this.lines.push(l); }, send: async (ixs: TransactionInstruction[], o: { label: string }) => { this.sent.push({ label: o.label, ixs }); return this.answer(o.label); } };
  seat(o: { at?: PublicKey; askSlot?: bigint; askTime?: bigint; portfolio?: PublicKey; state?: number; seq?: bigint; wallet?: PublicKey; keys?: { key: PublicKey; end: bigint }[] } = {}) {
    const at = o.at ?? key(), b = Buffer.alloc(ord.SEAT_SIZE), pfl = o.portfolio ?? key(); b.writeUInt32LE(0x54534c50, 0); b[5] = 1; b[6] = o.state ?? 1; b.writeBigUInt64LE(o.seq ?? 3n, 8);
    (o.wallet ?? key()).toBuffer().copy(b, 16); pool.cfg.toBuffer().copy(b, 48); pfl.toBuffer().copy(b, 80); b.writeBigUInt64LE(o.askSlot ?? 990n, 128); b.writeBigUInt64LE(o.askTime ?? 4_995n, 136);
    o.keys?.forEach((k, i) => { k.key.toBuffer().copy(b, 144 + 40 * i); b.writeBigUInt64LE(k.end, 176 + 40 * i); });
    this.put(at, b, rc); if (!this.accs.has(pfl.toBase58())) this.put(pfl, emptyPortfolio(0n), P.percolator); if (!this.accs.has(pool.lpPortfolio.toBase58())) this.put(pool.lpPortfolio, emptyPortfolio(0n), P.percolator); return at;
  }
}
/** the captured long portfolio without its position, with `capital` */
function emptyPortfolio(capital: bigint) { const b = account("short").data; for (let i = 0; i < core.MAX_LEGS; i++) b[core.PORTFOLIO_HEADER_SIZE + i * core.LEG_SIZE] = 0; b.writeBigUInt64LE(capital, 104); b.fill(0, 112, 136); return b; }
const FEED = key(), FEED_ID = Buffer.alloc(32, 9);
const poolsOf = (sourceType: number) => { const info: PoolInfo = { pool, relayCfg: key(), sourceType, source: FEED, feedId: FEED_ID }; return { rc, get: async () => info, all: async () => [info] } as unknown as Pools; };
const settler = (c: Chain, o: { max?: number; type?: number; hermes?: (t: bigint) => Promise<PythAccumulatorUpdate | undefined> } = {}) => {
  c.put(FEED, Buffer.from([1]), key());
  return new Settler({ ...c.base, pools: poolsOf(o.type ?? SOURCE_PUSH), payer: key(), hermes: o.hermes ?? (async () => undefined), max: o.max });
};
/** a pusher posted */ const post = (c: Chain, n: number) => c.put(FEED, Buffer.from([n]), key());
/** one round `ms` later, with everything that it started ended */
const round = async (c: Chain, s: Settler, ms = 1_000, wait = true) => { c.t += ms; await s.tick(); if (wait) await s.idle(); };
const no = (code: number | null): SendResult => ({ ok: false, code, why: "x" });
const settles = (c: Chain) => c.sent.filter((x) => x.label.startsWith("settle"));

test("pushed feed: not before 15 slots after the ask, then once, with the refresh of who holds a position", async () => {
  const c = new Chain(), pfl = key(); c.put(pfl, account("long").data, P.percolator); const seat = c.seat({ askSlot: 990n, portfolio: pfl }), s = settler(c);
  c.slot = 1_004n; await round(c, s); assert.equal(c.sent.length, 0, "slot 14 after the ask");
  c.slot = 1_005n; await round(c, s); assert.equal(c.sent.length, 1);
  const ixs = c.sent[0]!.ixs; assert.equal(ixs.length, 2, "one refresh (the pool's portfolio is empty) and the settle"); assert.ok(ixs[0]!.programId.equals(P.percolator)); assert.ok(ixs[0]!.keys[1]!.pubkey.equals(pfl));
  assert.equal(ixs[1]!.data[0], 16); assert.ok(ixs[1]!.keys[7]!.pubkey.equals(seat)); assert.ok(ixs[1]!.keys[10]!.pubkey.equals(FEED));
});
test("a new post triggers a try, an unchanged feed does not", async () => {
  const c = new Chain(), s = settler(c); c.seat(); c.slot = 1_100n; c.answer = () => no(ord.OERR.notYet);
  await round(c, s); await round(c, s); await round(c, s); assert.equal(c.sent.length, 1, "nothing new on the feed");
  post(c, 2); await round(c, s, 100); assert.equal(c.sent.length, 2); assert.equal(s.health().failed, 0, "too early is normal");
});
test("somebody else was faster: no error, no back-off, and the seat is forgotten", async () => {
  const c = new Chain(), s = settler(c), seat = c.seat(); c.slot = 1_100n; c.answer = () => no(ord.OERR.busy);
  await round(c, s); assert.deepEqual([s.health().quiet, s.health().failed], [1, 0]); assert.equal(c.lines.length, 0);
  c.seat({ at: seat, state: 0 }); post(c, 2); await round(c, s); post(c, 3); await round(c, s); assert.equal(c.sent.length, 1); assert.equal(s.health().asked, 0);
});
test("a seat that always fails backs off and does not keep the others waiting", async () => {
  const c = new Chain(), s = settler(c, { max: 1 }), bad = c.seat({ askSlot: 900n }), good = c.seat({ askSlot: 950n }); c.slot = 1_040n;
  c.answer = (l) => (l.includes(bad.toBase58()) ? no(1025) : no(ord.OERR.notYet));
  for (let i = 2; i < 12; i++) { post(c, i); await round(c, s, 500); }
  const n = (k: PublicKey) => settles(c).filter((x) => x.label.includes(k.toBase58())).length;
  assert.ok(n(good) >= 6, `good ${n(good)}`); assert.ok(n(bad) <= 4, `bad ${n(bad)}: it backs off`);
  // and it is not forgotten: after the back-off it is tried again, also with the same feed
  const k = n(bad); await round(c, s, 61_000); await round(c, s, 500); assert.ok(n(bad) > k);
  // when every back-off is over, the one that fails still goes last
  const g = n(good); for (let i = 20; i < 24; i++) { post(c, i); await round(c, s, 61_000); } assert.equal(n(good) - g, 4);
});
test("a try that hangs blocks its own seat only, and never more than 8 run at once", async () => {
  const c = new Chain(), s = settler(c); for (let i = 0; i < 12; i++) c.seat({ askSlot: 900n + BigInt(i) }); c.slot = 1_040n; c.answer = () => new Promise<SendResult>(() => {});
  for (let i = 2; i < 8; i++) { post(c, i); await round(c, s, 1_000, false); await new Promise((r) => setImmediate(r)); }
  assert.equal(c.sent.length, MAX_AT_ONCE); assert.equal(new Set(c.sent.map((x) => x.label)).size, MAX_AT_ONCE); assert.equal(s.health().running, 8);
});
test("duplicate protection: one settle in flight per seat, and none again right after it went through", async () => {
  const c = new Chain(), s = settler(c); c.seat(); c.slot = 1_100n; let done!: (r: SendResult) => void; c.answer = () => new Promise<SendResult>((r) => { done = r; });
  for (let i = 2; i < 6; i++) { post(c, i); await round(c, s, 1_000, false); await new Promise((r) => setImmediate(r)); }
  assert.equal(c.sent.length, 1); done({ ok: true }); await s.idle(); post(c, 9); await round(c, s, 500); assert.equal(c.sent.length, 1, "the scan may still list it");
  c.answer = () => ({ ok: true }); await round(c, s, 3_000); assert.equal(c.sent.length, 2, "still asked after 3 s: again");
});
test("a dropped wish and a new one: the old one is left, the new one starts fresh", async () => {
  const c = new Chain(), s = settler(c), seat = c.seat({ askSlot: 990n }); c.slot = 1_100n; c.answer = () => no(1025);
  await round(c, s); assert.equal(c.sent.length, 1); c.seat({ at: seat, state: 0 }); await round(c, s, 100_000); assert.equal(c.sent.length, 1, "dropped");
  c.answer = () => ({ ok: true }); c.seat({ at: seat, askSlot: 1_090n }); await round(c, s); assert.equal(c.sent.length, 1, "the new one is young"); c.slot = 1_105n; await round(c, s); assert.equal(c.sent.length, 2);
  // asked again before any scan saw it free: the back-off of the old wish does not hold the new one
  c.answer = () => no(1025); c.seat({ at: seat, askSlot: 1_089n }); for (let i = 0; i < 6; i++) await round(c, s, 61_000); const k = c.sent.length; await round(c, s); assert.equal(c.sent.length, k, "a long back-off"); assert.ok(k >= 7); c.seat({ at: seat, askSlot: 1_080n }); await round(c, s); assert.equal(c.sent.length, k + 1);
});

/** a Hermes answer with one feed */
const update = (publishTime: bigint, prevPublishTime: bigint): PythAccumulatorUpdate => ({ vaa: Buffer.alloc(200, 1), guardianSetIndex: 4, numSignatures: 5,
  updates: [{ feedId: FEED_ID, message: Buffer.alloc(85), proof: [Buffer.alloc(20)], price: 1n, conf: 0n, expo: -8, publishTime, prevPublishTime, priceE6: 1n, confE6: 0n }] });
test("Pyth: the first price 12 s after the ask, posted under a shard of our own, then settled with that account", async () => {
  const c = new Chain(), asked: bigint[] = [], s = settler(c, { type: SOURCE_PYTH_V2, hermes: async (t) => { asked.push(t); return update(t, t - 1n); } }); c.seat({ askTime: 4_995n });
  c.ts = 5_006n; await round(c, s); assert.deepEqual([asked.length, c.sent.length], [0, 0], "11 s after the ask");
  c.ts = 5_007n; await round(c, s); assert.deepEqual(asked, [5_007n]);
  const last = c.sent.at(-1)!, ix = last.ixs.at(-1)!; assert.match(last.label, /^settle/); assert.ok(c.sent.length >= 2 && c.sent.slice(0, -1).every((x) => x.label.startsWith("pyth post")));
  assert.equal(ix.data[0], 16); assert.ok(ix.keys[10]!.pubkey.equals(derivePythPriceFeedAccount(SHARD_BASE, FEED_ID)));
  assert.ok(c.sent.some((x) => x.ixs.some((i) => i.keys.some((k) => k.pubkey.equals(ix.keys[10]!.pubkey)))), "the post writes the same account");
});
test("Pyth: an update that is not the first of its second is not used", async () => {
  for (const [made, before] of [[5_008n, 5_007n], [5_006n, 5_005n]]) {
    const c = new Chain(), s = settler(c, { type: SOURCE_PYTH_V2, hermes: async () => update(made!, before!) }); c.seat({ askTime: 4_995n }); c.ts = 5_008n;
    await round(c, s); assert.equal(c.sent.length, 0); assert.equal(s.health().failed, 1); assert.match(c.lines[0]!, /not the first update/);
  }
});
test("Pyth: nothing after 20 s, and no settle when the post took too long", async () => {
  const c = new Chain(); let calls = 0; const s = settler(c, { type: SOURCE_PYTH_V2, hermes: async (t) => { calls++; return update(t, t - 1n); } }); c.seat({ askTime: 4_995n });
  c.ts = 5_016n; await round(c, s); await round(c, s); assert.deepEqual([calls, c.sent.length, s.health().late], [0, 0, 1]);
  c.ts = 5_015n; c.answer = () => { c.ts = 5_016n; return { ok: true }; }; c.seat({ askTime: 4_995n, at: key() }); await round(c, s);
  assert.ok(c.sent.length > 0); assert.equal(settles(c).length, 0); assert.ok(c.lines.some((l) => /too late/.test(l)));
});
test("Pyth: not there yet is asked again, and a price that is posted already is not posted twice", async () => {
  const c = new Chain(); let have = false; const s = settler(c, { type: SOURCE_PYTH_V2, hermes: async (t) => (have ? update(t, t - 1n) : undefined) }); c.seat(); c.ts = 5_008n;
  await round(c, s); assert.equal(c.sent.length, 0); have = true;
  const b = Buffer.alloc(134); b.writeBigUInt64LE(PRICE_UPDATE_V2_DISC, 0); b[40] = 1; FEED_ID.copy(b, 41); b.writeBigInt64LE(5_007n, 93); b.writeBigInt64LE(5_006n, 101); c.put(derivePythPriceFeedAccount(SHARD_BASE + 3, FEED_ID), b, key());
  await round(c, s); assert.equal(c.sent.length, 1); assert.match(c.sent[0]!.label, /^settle/); assert.ok(c.sent[0]!.ixs.at(-1)!.keys[10]!.pubkey.equals(derivePythPriceFeedAccount(SHARD_BASE + 3, FEED_ID)));
});

// ---- duty C ----
const book = (c: Chain, loss: bigint) => { const b = Buffer.alloc(472); b.writeUInt32LE(0x43524c50, 0); b[7] = 8; b.writeBigUInt64LE(loss, 392); b.writeBigUInt64LE(core.parseMarket(account("market").data).markPrice, 400); b.writeBigUInt64LE(c.slot, 408); c.put(pool.cfg, b, rc); };
test("a pool that lost too much: the winners are asked to close, the losers and a calm pool are left alone", async () => {
  const c = new Chain(); c.slot = BigInt(SLOT); const um = Buffer.from(account("market").data); um.writeBigUInt64LE(90n, 240); c.put(pool.market, um, P.percolator); /* 90 bps a step: a market of a user */ c.put(pool.lpPortfolio, account("short").data, P.percolator);
  const long = key(), short = key(); c.put(long, account("long").data, P.percolator); c.put(short, account("short").data, P.percolator);
  const win = c.seat({ portfolio: long, state: 0 }); c.seat({ portfolio: short, state: 0 }); const w = new Winners({ ...c.base, pools: poolsOf(SOURCE_PUSH) }), eq = core.parsePortfolio(account("short").data), all = eq.capital + eq.totalLockedMm;
  book(c, all / 20n); await w.round(); assert.equal(c.sent.length, 0, "a twentieth is no reason");
  book(c, all); await w.round(); assert.equal(c.sent.length, 1); const ix = c.sent[0]!.ixs.at(-1)!; assert.equal(ix.data[0], 21); assert.ok(ix.keys[3]!.pubkey.equals(win)); assert.ok(ix.keys[4]!.pubkey.equals(long)); assert.equal(ix.keys.length, 6);
  c.seat({ at: win, portfolio: long, state: 2, askSlot: BigInt(SLOT) - 10n }); await w.round(); assert.equal(c.sent.length, 1, "it is being closed"); c.seat({ at: win, portfolio: long, state: 2, askSlot: BigInt(SLOT) - 200n }); await w.round(); assert.equal(c.sent.length, 2, "that one was never filled");
  c.seat({ at: win, portfolio: long, state: 1, askSlot: BigInt(SLOT) - 10n }); await w.round(); assert.equal(c.sent.length, 3, "an ask of the owner is no shelter"); c.sent.pop();
  await new Winners({ ...c.base, pools: poolsOf(SOURCE_PYTH_V2) }).round(); assert.equal(c.sent.length, 2, "a pool on a public feed has no book");
});
test("pushed feed: a wish that is older than 150 slots is not tried", async () => {
  const c = new Chain(), s = settler(c); c.seat({ askSlot: 900n }); c.slot = 1_051n; await round(c, s); assert.equal(c.sent.length, 0); assert.equal(s.health().late, 1);
});
test("a close by the pool (state 2) is settled too, and before the asks of owners", async () => {
  const c = new Chain(), s = settler(c); c.seat({ askSlot: 980n }); const forced = c.seat({ state: 2, askSlot: 982n }); post(c, 2); await round(c, s);
  assert.equal(s.health().asked, 2); assert.equal(settles(c).length, 2); assert.ok(settles(c)[0]!.ixs.at(-1)!.keys.some((k) => k.pubkey.equals(forced)));
});
