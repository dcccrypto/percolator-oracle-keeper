/** A stamp that only gets renewed, over thousands of slots: the real `due` and the real Saver. The chain is made up: it takes a crank two slots after it was sent, and writes nothing while the relay holds */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { STATUS } from "../rewrite/vendor/core2/index.js";
import { holdSlots } from "../rewrite/vendor/companions/feedrelay.js";
import { Nodes } from "./nodes.js";
import { Purse } from "./purse.js";
import { Saver } from "./saver.js";
import { due } from "./work.js";

const key = () => Keypair.generate().publicKey, MARK = 1_000_000n;
const seeded = (x: number) => () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647;
/** `held` markets whose relay writes nothing until the stamp is `hold` slots old, and `free` ones whose relay takes every crank. `lost`: this part of all transactions never lands. `least`: a full chain, nothing under this fee lands. `far`: at these slots the price is 12 bps away, else 8 */
async function chain(o: { seed?: number; life?: bigint; held?: number; free?: number; slots?: number; hold?: number; lost?: number; least?: number; far?: (slot: number) => boolean }) {
  const life = o.life ?? 9_000n, hold = o.hold ?? Number(holdSlots(life)), slots = o.slots ?? 40_000; let ms = 0, slot = 0, txs = 0, high = 0, oldest = 0;
  const clock = { now: () => ms, sleep: async () => undefined }, pins = { percolator: key(), dex: key() }, luck = seeded(o.seed ?? 7);
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: pins as any, payer: Keypair.generate(), live: true, perMin: 240, dice: seeded(5), purse: new Purse(1e15, clock), log: () => undefined }), z = s as any;
  const all = Array.from({ length: (o.held ?? 1) + (o.free ?? 0) }, (_, i) => ({ k: key(), held: i < (o.held ?? 1), stamp: -13 * i, lands: Infinity, asked: 0, keys: { percolator: pins.percolator, market: null as any, cfg: key() }, ids: [key(), key(), key(), key()] })), ages: number[] = [];
  for (const m of all) m.keys.market = m.k;
  const pool = (m: (typeof all)[0]) => ({ keys: m.keys, name: "T", relay: m.ids[0], source: m.ids[1], authority: m.ids[2], feedRelay: m.ids[3], cfg: Buffer.alloc(0), lp: null, seats: [],
    feed: { target: o.far ? MARK + (o.far(slot) ? 1_200n : 800n) : MARK, price: MARK, age: 0n }, m: { key: m.k.toBase58(), status: STATUS.ACTIVE, markPrice: MARK, lastOracleSlot: BigInt(m.stamp), maxStaleness: life, maxMoveBps: 0n, fundingCfg: 1n, oiLong: 1n, oiShort: 1n } });
  z.hand = async (ixs: TransactionInstruction[], fee: number) => { txs++; high = Math.max(high, fee); const landed = luck() >= (o.lost ?? 0) && fee >= (o.least ?? 0); for (const ix of ixs) { const m = all.find((x) => ix.keys.some((k) => k.pubkey.equals(x.k as PublicKey)))!; m.asked++; if (landed) m.lands = Math.min(m.lands, slot + 2); } return { ok: true, sig: "s" }; };
  for (; slot < slots; slot += 4) { // (a look a second, at 250 ms a slot)
    ms = slot * 250; for (const m of all) { if (m.lands <= slot) { if (!m.held || m.lands - m.stamp >= hold) { ages.push(m.lands - m.stamp); m.stamp = m.lands; } m.lands = Infinity; } oldest = Math.max(oldest, slot - m.stamp); s.pools.set(m.k.toBase58(), { slot, pool: pool(m) as any }); }
    s.slot = slot; s.send(s.plan(), 20); await new Promise((r) => setImmediate(r));
  }
  return { txs, asked: all.map((m) => m.asked), renewals: ages.length, mean: Math.round(ages.reduce((a, b) => a + b, 0) / ages.length), oldest, high };
}

test("a hold costs about ten transactions more than where the stamps land, all for the lowest fee; how many times as many that is follows from how often a hold begins", async () => {
  /** life of the price, slots after which each hold ends (none: the relay's own), at most so many times as many */
  for (const [life, hold, times] of [[9_000n, undefined, 1.2], [4_500n, undefined, 1.35], [1_500n, undefined, 2.05], [600n, undefined, 2.65], [9_000n, 200, 4.4]] as const) {
    const held = await chain({ life, hold }), lands = await chain({ life, held: 0, free: 1 }), say = `life ${life}, hold ${hold ?? "its own"}: ${held.txs} held, ${lands.txs} landing, ${held.renewals} holds`;
    assert.ok(held.txs <= lands.txs * times, say); assert.ok(held.txs <= lands.txs + 10 * held.renewals, say); assert.equal(held.high, 5_000, say);
  }
  const one = await chain({ slots: 7_876 }), lands = await chain({ slots: 7_876, held: 0, free: 1 }); assert.ok(one.txs <= lands.txs + 10, `one hold: ${one.txs} held, ${lands.txs} landing`);
});
test("a held market beside others with funding goes along in their transactions: it is asked for more often, and there are no more transactions than if its stamp landed", async () => {
  for (const [held, free] of [[1, 7], [4, 4], [8, 0]] as const) { const a = await chain({ held, free, slots: 7_876 }), b = await chain({ held: 0, free: held + free, slots: 7_876 }); assert.ok(a.txs <= b.txs, `${held} held beside ${free}: ${a.txs} transactions, all landing ${b.txs}`); assert.ok(Math.max(...a.asked) <= 85, `asked ${a.asked}`); }
  const two = await chain({ free: 1, slots: 7_876 }), lands = await chain({ held: 0, free: 2, slots: 7_876 }); assert.ok(two.txs <= lands.txs + 10, `${two.txs}, both landing ${lands.txs}`);
});
test("a stamp that the relay would take waits too: with transactions lost it gets this old (lost whatever the fee; the figures of docs/lean-saver.md)", async () => {
  /** part that is lost, mean age at most, oldest at most */
  for (const [lost, mean, most] of [[0.5, 175, 1_100], [0.8, 360, 4_900], [0.9, 1_100, 8_000], [0.95, 2_300, 8_800]] as const) { const r = await chain({ held: 0, free: 1, lost, slots: 200_000 }), say = `lost ${lost}: mean ${r.mean}, oldest ${r.oldest}`; assert.ok(r.mean <= mean && r.oldest <= most, say); assert.ok(r.mean >= mean * 0.8, `${say}: better than the document says`); }
});
test("a price that goes back and forth across GAP_BPS over such a stamp begins pause and fee anew each time", async () => {
  // a full chain (nothing under 80,000 lands): more transactions than a saver that never rests, and the stamp waits for the end of the hold
  const full = await chain({ held: 0, free: 1, least: 80_000, far: (s) => s % 16 < 8 }); assert.ok(full.txs > 4_500 && full.txs < 5_200 && full.oldest > 7_875, `${full.txs} transactions, oldest ${full.oldest}`);
  // (when the price stays, the same full chain: such a stamp waits for the end of the hold, then its fee rises)
  const rests = await chain({ held: 0, free: 1, least: 80_000 }); assert.ok(rests.oldest > 7_875 && rests.oldest < 8_000 && rests.high >= 80_000, `oldest ${rests.oldest}, up to ${rests.high}`);
  // nothing lands at all: the fee never gets past the lowest, and more is sent than by a saver that never rests (494)
  const none = await chain({ held: 0, free: 1, slots: 4_000, least: 1e12, far: (s) => s % 24 < 12 }); assert.equal(none.high, 5_000); assert.ok(none.txs > 600 && none.txs < 700, `${none.txs}`);
});
test("a mark that is far away but that the relay would not let go yet waits like one that only gets a stamp", () => {
  const pins = { percolator: key(), dex: key() }, market = key(), m = { key: market.toBase58(), status: STATUS.ACTIVE, markPrice: MARK, lastOracleSlot: 0n, maxStaleness: 9_000n, maxMoveBps: 0n, fundingCfg: 1n, oiLong: 1n, oiShort: 1n };
  const of = (still: boolean) => due({ keys: { percolator: pins.percolator, market, cfg: key() } as any, name: "T", relay: key(), source: key(), authority: key(), feedRelay: key(), cfg: Buffer.alloc(0), lp: null, seats: [], feed: { target: MARK + 1_200n, price: MARK, age: 0n, still }, m: m as any }, pins.percolator, pins.dex, 200n, () => 0).map((j) => [j.sure, j.pause]);
  assert.deepEqual(of(true), [[false, 0]]); assert.deepEqual(of(false), [[true, undefined]]);
});
