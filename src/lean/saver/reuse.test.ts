/**
 * An address that had a market of our launcher, after its close: whoever has its key can put a market there again, through our launcher or straight on the Core, on our dex or on his own,
 * or something that is no market; and anybody can send it lamports.
 * A fake node on the accounts of fixtures/launch.json, so these run without the programs. On the programs, e2e/again.test.ts runs a close and a relaunch by another creator, not the odd cases here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { CLOCK } from "../rewrite/answers.js";
import { Controllers } from "../rewrite/controller.js";
import { PAY_MIN, Payouts } from "../rewrite/payouts.js";
import { GONE, Registry, type Served } from "../rewrite/registry.js";
import { account, keyOfAccount as K, pins as mkpins, SLOT } from "../rewrite/fixtures/fixture.js";
import { USER_MARKET } from "../rewrite/vendor/companions/feedrelay.js";
import { ORACLE_CLASS } from "../rewrite/vendor/companions/launcher.js";
import { MktOff } from "../rewrite/vendor/core2/constants.js";
import { PORTFOLIO_HEADER_SIZE } from "../rewrite/vendor/core2/index.js";
import { Helper } from "./helper.js";
import { Nodes, type Clock } from "./nodes.js";
import { Outsider } from "./outsider.js";
import type { Pins } from "./reader.js";

class Time implements Clock {
  t = 0; private l: { at: number; f: () => void }[] = []; now = () => this.t; sleep = (ms: number) => new Promise<void>((f) => { this.l.push({ at: this.t + ms, f }); });
  async drive<X>(p: Promise<X>): Promise<X> { let done = false; void p.then(() => (done = true), () => (done = true)); for (let n = 0; n < 4_000 && !done; n++) { for (let i = 0; i < 60; i++) await Promise.resolve(); if (done) break; this.t += 25; for (const y of this.l.filter((z) => z.at <= this.t)) { this.l.splice(this.l.indexOf(y), 1); y.f(); } } return p; }
}

const other = PublicKey.unique(), k = K("market").toBase58();
const market = (n: bigint, o: { dex?: PublicKey; held?: boolean } = {}) => account("market", (b) => { b.writeBigUInt64LE(n, MktOff.marketId); o.dex?.toBuffer().copy(b, MktOff.dex); if (!o.held) for (const at of [MktOff.rawBasisLong, MktOff.rawBasisShort]) b.writeBigUInt64LE(0n, at); });
const record = (id: bigint, pubkey = K("record"), relay?: PublicKey, o: { launchSlot?: bigint; creator?: PublicKey; class?: number } = {}) => ({ pubkey, account: account("record", (b) => { b.writeBigUInt64LE(id, 104); relay?.toBuffer().copy(b, 176); o.creator?.toBuffer().copy(b, 72); if (o.launchSlot !== undefined) b.writeBigUInt64LE(o.launchSlot, 144); if (o.class !== undefined) b.writeUInt8(o.class, 6); }) });
/** the risk config of the market's number `id`; the fixture's pool is `short` */
const cfgOf = (id: bigint) => account("riskCfg", (b) => { K("short").toBuffer().copy(b, 104); b.writeBigUInt64LE(id, 232); });
const lamports = { data: Buffer.alloc(0), owner: SystemProgram.programId, lamports: 890_880, slot: SLOT };
/** a portfolio that holds nothing any more */
const flat = (n: "long" | "short") => account(n, (b) => { b.fill(0, PORTFOLIO_HEADER_SIZE); });

/** an outsider that learned the market number 50 and reads it; then `set` changes what the node shows */
async function world() {
  const pins = mkpins() as unknown as Pins, time = new Time(), now = { market: market(50n) as ReturnType<typeof market> | null, records: [record(50n)], gone: false, closed: false, asked: 0, lists: 0, show: new Map<string, unknown>() };
  let slot = SLOT;
  const clock = () => { const d = Buffer.alloc(40); d.writeBigUInt64LE(BigInt(slot), 0); d.writeBigInt64LE(1n, 32); return { data: d, owner: other }; };
  const conn = {
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => { now.asked++; slot++; const m = new Map<string, unknown>([[k, now.market], ...(["relay", "feed", "launcherCfg", "riskCfg", "long", "short"] as const).filter((n) => (!now.gone || (n !== "relay" && n !== "riskCfg")) && (!now.closed || (n !== "long" && n !== "short"))).map((n) => [K(n).toBase58(), n === "riskCfg" ? cfgOf(50n) : account(n)] as const), ...now.show]); return { context: { slot }, value: keys.map((q) => (q.equals(CLOCK) ? clock() : m.get(q.toBase58()) ?? null)) }; },
    getProgramAccounts: async (p: PublicKey) => { if (p.equals(pins.launcher)) now.lists++; return { context: { slot }, value: p.equals(pins.launcher) ? now.records : [] }; },
    getBalance: async () => 1_000_000_000,
  } as unknown as Connection;
  const lines: string[] = [], z = new Outsider({ nodes: new Nodes([conn], time), pins, log: (l) => lines.push(l) }) as any;
  /** one look: how long it took, how often the node was asked, and whether the market counts as read in it */
  const look = async () => { const t = time.t, n = now.asked, was = z.read.get(k)?.slot ?? 0; await time.drive(z.see(() => 1)); return { ms: time.t - t, asked: now.asked - n, read: (z.read.get(k)?.slot ?? 0) > was }; };
  await time.drive(z.learn()); await look();
  assert.deepEqual(await look(), { ms: 0, asked: 1, read: true }, "before the address is used again");
  return { z, now, pins, look, lines };
}

for (const [name, id] of [["LOWER", 1n], ["HIGHER", 999n]] as const)
  test(`REUSE_OTHER_DEX_${name} a market of another dex at the address is read at once, is nobody's market any more, and no record is asked for`, async () => {
    const t = await world(), lists = t.now.lists;
    t.now.market = market(id, { dex: other });
    for (let i = 0; i < 3; i++) assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
    assert.equal(t.z.pools.has(k), false); assert.equal(t.z.empty.has(k), false); assert.equal(t.now.lists, lists);
  });

for (const [name, what] of [["LAMPORTS", lamports], ["NO_MARKET", account("long")], ["OTHER_PROGRAM", market(50n)], ["EMPTY_OF_CORE", account("market")]] as const)
  test(`REUSE_${name} something at the address that is no market: read at once, nobody's market, no record asked for`, async () => {
    const t = await world(), lists = t.now.lists;
    t.now.market = name === "OTHER_PROGRAM" ? { ...what, owner: other } : name === "EMPTY_OF_CORE" ? { ...what, data: Buffer.alloc(0) } : what;
    for (let i = 0; i < 3; i++) assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
    assert.equal(t.z.pools.has(k), false); assert.equal(t.z.empty.has(k), false); assert.equal(t.now.lists, lists);
  });

test("REUSE_HELD_ELSE something else at the address while our traders hold positions there: not believed, and what we knew of the pool stays", async () => {
  const t = await world();
  t.now.market = market(50n, { held: true });
  for (const n of ["long", "short"] as const) t.z.row(K(n).toBase58(), account(n), t.z.slot);
  await t.look(); const pool = t.z.pools.get(k); assert.ok(pool);
  for (const what of [lamports, market(1n, { dex: other })]) {
    t.now.market = what; const x = await t.look(); assert.ok(x.asked > 1); assert.equal(x.read, false); assert.equal(t.z.pools.get(k), pool);
  }
  assert.ok(t.lines.some((l) => l.startsWith(`MARKET ${k}: what is at its address`)), "said");
  // nothing at all at the address, and the traders not shown either: not believed, as before this change
  t.now.market = null; t.now.closed = true; const x = await t.look(); assert.ok(x.asked > 1); assert.equal(x.read, false); assert.equal(t.z.rows.size, 2);
});

for (const [name, what] of [["LAMPORTS", lamports], ["OTHER_DEX", market(1n, { dex: other })]] as const)
  test(`REUSE_SEATS_GONE_${name} the traders that we still know are gone in the same answer: it is believed at once and they are forgotten`, async () => {
    const t = await world();
    t.now.market = market(50n, { held: true });
    for (const n of ["long", "short"] as const) t.z.row(K(n).toBase58(), account(n), t.z.slot);
    await t.look(); assert.ok(t.z.live().has(k));
    t.now.market = what; t.now.closed = true;
    const x = await t.look(); assert.deepEqual([x.ms, x.asked, x.read], [0, 1, true]); assert.equal(t.z.rows.size, 0); assert.equal(t.z.pools.has(k), false);
    assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
  });

/** the market held by `long` and `short`, both read */
async function held() {
  const t = await world();
  t.now.market = market(50n, { held: true });
  for (const n of ["long", "short"] as const) t.z.row(K(n).toBase58(), account(n), t.z.slot);
  await t.look(); assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true }); assert.ok(t.z.live().has(k) && t.z.pools.get(k).pool.lp);
  return t;
}
/** `n` traders in place of the two, each with his own keys; the node shows none of them until `now.show` does */
function many(t: Awaited<ReturnType<typeof world>>, n: number): string[] {
  const { p } = t.z.rows.get(K("long").toBase58()); t.z.rows.clear();
  return Array.from({ length: n }, () => { const key = PublicKey.unique().toBase58(); t.z.rows.set(key, { p: { ...p, key, owner: PublicKey.unique() }, slot: t.z.slot, at: t.z.slot }); return key; });
}
const lookAll = async (t: Awaited<ReturnType<typeof world>>, how: number) => { const time = t.z.o.nodes.clock as Time, at = time.t; await time.drive(t.z.see(() => how)); return time.t - at; };

for (const [name, what] of [["LAMPORTS", lamports], ["OTHER_DEX", market(1n, { dex: other })], ["NOTHING", null]] as const)
  test(`REUSE_FLAT_${name} a trader whose account is shown and holds nothing there does not count by what was known before`, async () => {
    const t = await held();
    t.now.market = what; for (const n of ["long", "short"] as const) t.now.show.set(K(n).toBase58(), flat(n));
    assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true }); assert.equal(t.z.live().has(k), false); assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
  });

// (100 seats without their owners, or 60 with them, are more than one request holds)
for (const [name, n, how] of [["WITHOUT_OWNERS", 100, 1], ["WITH_OWNERS", 60, 2]] as const)
  for (const [of, what] of [["LAMPORTS", lamports], ["OTHER_DEX", market(1n, { dex: other })]] as const) {
    test(`REUSE_SPLIT_${name}_${of} traders in two requests, all gone: each is asked once, they are forgotten, and the market is read in that look`, async () => {
      const t = await held(); many(t, n); t.now.market = what; t.now.closed = true;
      const first = t.now.asked, was = t.z.read.get(k).slot; assert.equal(await lookAll(t, how), 100, "the pause between two requests, and no more"); assert.equal(t.now.asked - first, 2); assert.ok(t.z.read.get(k).slot > was);
      assert.equal(t.z.rows.size, 0); assert.equal(t.z.pools.has(k), false);
      const asked = t.now.asked; assert.equal(await lookAll(t, how), 0); assert.equal(t.now.asked - asked, 1);
    });
    test(`REUSE_SPLIT_${name}_${of}_ONE_LEFT one of them is shown holding: he stays, and so does what we knew of the pool`, async () => {
      const t = await held(), keys = many(t, n), pool = t.z.pools.get(k); t.now.market = what; t.now.closed = true; t.now.show.set(keys[n - 1], account("long"));
      for (let i = 0; i < 2; i++) await lookAll(t, how);
      assert.ok(t.z.rows.has(keys[n - 1])); assert.equal(t.z.pools.get(k), pool);
    });
  }

test("REUSE_NOT_ASKED traders whom a request did not ask for still count: something else at the address is not believed over them", async () => {
  const t = await held(), time = t.z.o.nodes.clock as Time, pool = t.z.pools.get(k), { p } = t.z.rows.get(K("long").toBase58()), far = PublicKey.unique();
  for (const r of t.z.rows.values()) r.at = 1e9; // read last, so the others go first and no request has room for them
  for (let i = 0; i < 60; i++) { const key = PublicKey.unique().toBase58(); t.z.rows.set(key, { p: { ...p, key, owner: PublicKey.unique(), legs: p.legs.map((l: { market: PublicKey }) => ({ ...l, market: far })) }, slot: t.z.slot, at: -1 }); }
  t.z.places.set(far.toBase58(), { ...t.z.places.get(k), market: far });
  t.z.rows.delete(K("short").toBase58()); // (so no request asks for any trader of this market: the pool's account is asked for, and it is nobody's row here)
  t.now.show.set(far.toBase58(), lamports); // (the other market is closed and its traders are gone, so that nothing about it asks for another answer)
  const asked = t.now.asked; t.now.market = lamports; await time.drive(t.z.see(() => 0));
  assert.equal(t.now.asked - asked, 1, "asking again for the same would not ask for him either"); assert.equal(t.z.pools.get(k), pool); assert.ok(t.z.rows.has(K("long").toBase58()));
});

test("REUSE_LATER_EMPTY a later empty market is not believed over an answer that shows traders holding there", async () => {
  const t = await held(), pool = t.z.pools.get(k);
  t.now.market = market(51n); const x = await t.look(); assert.ok(x.asked > 1); assert.equal(x.read, false); assert.equal(t.z.pools.get(k), pool);
  t.now.market = market(50n, { held: true }); assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
});

// a user market can not do without a pool, a market on a public feed can: what the earlier config says counts no more than no config at all
for (const [kind, moves] of [["PUBLIC", undefined], ["USER", USER_MARKET.maxMoveBps]] as const)
  for (const gone of [false, true])
    test(`REUSE_SAME_CREATOR_${kind}${gone ? "_POOL_GONE" : ""} launched again by the same creator: the config of the earlier life gives no pool`, async () => {
      const t = await held(), time = t.z.o.nodes.clock as Time, m = market(51n, { held: true }); if (moves !== undefined) m.data.writeBigUInt64LE(moves, MktOff.maxMoveBps);
      t.now.records = [record(50n), record(51n, PublicKey.unique())]; await time.drive(t.z.learn());
      t.now.market = m; if (gone) { t.now.show.set(K("short").toBase58(), null); t.z.rows.delete(K("short").toBase58()); } // (the pool of the earlier life was never a trader of this one)
      await t.look(); for (let i = 0; i < 3; i++) assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: moves === undefined });
      assert.equal(t.z.places.get(k).lp, null); assert.equal(t.z.pools.get(k).pool.lp, null); assert.equal(t.z.pools.get(k).pool.cfg.length, 0);
      t.now.show.set(K("riskCfg").toBase58(), cfgOf(51n)); t.now.show.set(K("short").toBase58(), account("short")); await t.look();
      assert.equal(t.z.places.get(k).lp?.toBase58(), K("short").toBase58()); assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
    });

test("REUSE_LATER_EMPTY_GONE a later empty market whose traders of before are gone is read at once", async () => {
  const t = await held(); t.now.market = market(51n); t.now.closed = true;
  assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true }); assert.equal(t.z.pools.has(k), false);
});

test("REUSE_OLDER_ANSWER an answer from a bank before the one a trader was read from does not say that he is gone", async () => {
  const t = await held(); for (const r of t.z.rows.values()) r.slot = t.z.slot + 1_000;
  t.now.market = lamports; t.now.closed = true; const x = await t.look(); assert.ok(x.asked > 1); assert.equal(x.read, false); assert.equal(t.z.rows.size, 2);
});

test("REUSE_WRONG_NUMBER_ONCE after one answer with a higher number, the record's own number ends the asking for a newer record", async () => {
  const t = await held();
  t.now.market = market(51n, { held: true }); await t.look(); t.now.market = market(50n, { held: true });
  await t.look(); await t.look(); // (the record may be asked for once, before the first right answer is there)
  const lists = t.now.lists; for (let i = 0; i < 40; i++) await t.look();
  assert.equal(t.now.lists, lists); assert.ok(t.z.pools.has(k)); assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
});

test("REUSE_TAKEN what was read of the earlier life goes when the newer record is taken", async () => {
  for (const make of [held, world]) {
    const t = await make(), time = t.z.o.nodes.clock as Time;
    assert.ok(make === held ? t.z.pools.has(k) : t.z.empty.has(k));
    t.z.aged.add(k); t.now.records = [record(50n), record(51n, PublicKey.unique())]; await time.drive(t.z.learn());
    assert.equal(t.z.pools.has(k), false); assert.equal(t.z.empty.has(k), false); assert.equal(t.z.aged.has(k), false, "no newer record is looked for any more"); assert.equal(t.z.places.get(k).marketId, 51n);
  }
});

test("REUSE_BEHIND a lower number on our dex is an earlier launch: the node is behind and is asked again, the market does not count as read", async () => {
  const t = await world();
  const known = t.z.empty.get(k); assert.ok(known); t.now.market = market(49n);
  const x = await t.look(); assert.ok(x.asked > 1, `asked ${x.asked}`); assert.equal(x.read, false); assert.equal(t.z.empty.get(k), known);
});

test("REUSE_CORE_ONLY a later market on our dex without a launcher record and without positions is read at once, and no record is asked for", async () => {
  const t = await world(), lists = t.now.lists;
  t.now.market = market(51n);
  for (let i = 0; i < 3; i++) assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
  assert.equal(t.z.pools.has(k), false); assert.equal(t.z.empty.has(k), false); assert.equal(t.now.lists, lists);
});

test("REUSE_LAUNCHED with positions it does not count as read until the newer record is taken, and then it is that record's", async () => {
  const t = await world(), relay = PublicKey.unique();
  t.now.market = market(51n, { held: true }); t.now.gone = true;
  // two of our dex hold positions there
  for (const n of ["long", "short"] as const) t.z.row(K(n).toBase58(), account(n), t.z.slot);
  assert.ok(t.z.live().has(k));
  const lists = t.now.lists;
  const first = await t.look(); assert.equal(first.ms, 0, "believed at once although the accounts of the earlier launch are gone"); assert.equal(first.read, false); assert.equal((await t.look()).read, false);
  assert.ok(t.now.lists > lists, "the record was asked for");
  t.now.records = [record(50n), record(51n, PublicKey.unique(), relay)];
  for (let i = 0; i < 20 && t.z.places.get(k).marketId !== 51n; i++) await t.look();
  assert.equal(t.z.places.get(k).marketId, 51n); assert.ok(t.z.places.get(k).relay.equals(relay));
  const after = t.now.lists; for (let i = 0; i < 20; i++) await t.look(); assert.equal(t.now.lists, after, "not asked for again");
});

for (const [name, order] of [["OLD_FIRST", [49n, 50n]], ["NEW_FIRST", [50n, 49n]]] as const)
  test(`REUSE_HELPER_${name} of two records of one address the helper takes the newer one, and a later list with the older one alone does not take it back`, async () => {
    const t = await world(), time = t.z.o.nodes.clock as Time, keys = { 49: PublicKey.unique(), 50: K("record") } as const, row = (n: bigint) => record(n, keys[Number(n) as 49 | 50]);
    const h = helper(t);
    t.now.records = order.map(row); await time.drive(h.launched());
    assert.ok(h.records.get(k).key.equals(keys[50])); assert.equal(h.places.get(k).marketId, 50n);
    t.now.records = [row(49n)]; await time.drive(h.launched());
    assert.ok(h.records.get(k).key.equals(keys[50])); assert.equal(h.places.get(k).marketId, 50n);
  });

const helper = (t: Awaited<ReturnType<typeof world>>) => new Helper({ nodes: t.z.o.nodes, pins: t.pins, log: () => undefined, payer: Keypair.generate(), perMin: 60, live: false } as never) as any;

for (const [name, order] of [["OLD_FIRST", [900n, 901n]], ["NEW_FIRST", [901n, 900n]]] as const)
  test(`REUSE_HELPER_SAME_NUMBER_${name} of two records with one market number the later launch slot wins`, async () => {
    const t = await world(), h = helper(t), keys = { 900: PublicKey.unique(), 901: PublicKey.unique() } as const;
    t.now.records = order.map((at) => record(50n, keys[Number(at) as 900 | 901], undefined, { launchSlot: at })); await (t.z.o.nodes.clock as Time).drive(h.launched());
    assert.ok(h.records.get(k).key.equals(keys[901])); assert.equal(h.places.get(k).launchSlot, 901n);
  });

test("REUSE_HELPER_OTHER_CLASS a newer record that is not a FeedRelay market ends the helper's work on the older one", async () => {
  const t = await world(), h = helper(t), time = t.z.o.nodes.clock as Time;
  await time.drive(h.launched()); assert.ok(h.records.has(k));
  t.now.records = [record(50n), record(51n, PublicKey.unique(), undefined, { class: ORACLE_CLASS.feedRelay + 1 })]; await time.drive(h.launched());
  assert.equal(h.records.has(k), false);
});

// the full keeper: what it keeps about a market belongs to the launcher record that it was read for
const served = (record: PublicKey, creator: PublicKey): Map<string, Served> => new Map([[k, { key: k, market: K("market"), name: "m", official: false, record, under: K("launcherCfg"), creator } as unknown as Served]]);

test("REUSE_CONTROLLER the pool that was seen under one record is not the pool of the next one, also when the same creator made both", () => {
  const c = new Controllers({ pins: mkpins(), batch: {} as never, budgets: {} as never, now: () => 1_000_000, log: () => undefined }), creator = PublicKey.unique(), first = PublicKey.unique(), second = PublicKey.unique();
  c.wants(served(first, creator)); c.rcs.get(k)!.lp = PublicKey.unique(); c.wants(served(first, creator)); assert.ok(c.pool(k), "kept while the record is the same");
  c.wants(served(second, creator)); assert.equal(c.pool(k), null);
});

test("REUSE_PAYOUT fees go to the accounts of the newest record's creator and split", () => {
  const registry = { cfgs: new Map([[K("launcherCfg").toBase58(), { quoteMint: PublicKey.unique(), protocolOwner: PublicKey.unique() }]]) };
  const p = new Payouts({ pins: mkpins(), registry: registry as never, batch: {} as never, budgets: {} as never, payer: other, now: () => 1_000_000, log: () => undefined }), markets = new Map([[k, { rewardAccrued: PAY_MIN } as never]]);
  const first = PublicKey.unique(), second = PublicKey.unique(), a = PublicKey.unique(), b = PublicKey.unique(), at = (r: PublicKey, c: PublicKey) => p.wants(served(r, c), markets).map(String);
  const one = at(first, a); assert.equal(one.length, 3); assert.deepEqual(at(first, a), one);
  const two = at(second, b); assert.equal(two[0], one[0], "the protocol's account stays"); assert.notEqual(two[1], one[1]); assert.notEqual(two[2], one[2]);
});

test("REUSE_REGISTRY a served market is taken out when a newer record of its address shows, until that one is judged", () => {
  const r = new Registry(mkpins(), () => 1_000_000, () => undefined), row = (id: bigint, pubkey: PublicKey) => ({ pubkey, data: record(id).account.data });
  const read = () => new Map((["launcherCfg", "market", "relay"] as const).map((n) => [K(n).toBase58(), account(n)])), id = account("record").data.readBigUInt64LE(104);
  r.use(new Map([[K("launcherCfg").toBase58(), account("launcherCfg")]])); r.scanResult([row(id, K("record"))]); r.use(read()); assert.equal(r.served.size, 1);
  r.scanResult([row(id, K("record")), row(id + 1n, PublicKey.unique())]); assert.equal(r.served.size, 0); assert.equal(r.launches.get(k)!.state, "wait");
});

const scanRow = (r: ReturnType<typeof record>) => ({ pubkey: r.pubkey, data: r.account.data });
const bankOf = (slot: number, over: Partial<Record<"market" | "relay", unknown>> = {}) => new Map((["launcherCfg", "market", "relay"] as const).map((n) => { const a = n in over ? (over as any)[n] : account(n); return [K(n).toBase58(), a && { ...a, slot }] as const; }));

for (const [name, what] of [["LAMPORTS", lamports], ["EARLIER_LIFE", market(1n, { dex: other })]] as const)
  test(`REUSE_REGISTRY_BEFORE_${name} answers from banks before the launch slot refuse nobody; from the launch slot on they do`, () => {
    const make = () => { const r = new Registry(mkpins(), () => 1_000_000, () => undefined); r.use(bankOf(999, { market: null, relay: null })); r.scanResult([scanRow(record(1n, K("record"), undefined, { launchSlot: 1_000n }))]); return r; };
    const late = make(); for (const slot of [100, 101, 998, 999]) late.use(bankOf(slot, { market: what, relay: null })); assert.equal(late.launches.get(k)!.state, "wait");
    late.use(bankOf(1_100)); assert.equal(late.served.size, 1);
    const after = make(); after.use(bankOf(1_000, { market: what, relay: null })); after.use(bankOf(1_001, { market: what, relay: null })); assert.equal(after.launches.get(k)!.state, "refused");
  });

test("REUSE_REGISTRY_ENDED_BEFORE an ended market in an answer from before the launch does not drop the launch; from the launch slot on it does", () => {
  const make = () => { const r = new Registry(mkpins(), () => 1_000_000, () => undefined); r.scanResult([scanRow(record(1n, K("record"), undefined, { launchSlot: 1_000n }))]); r.use(bankOf(1_100)); assert.equal(r.served.size, 1); return r; };
  const r = make(); assert.equal(r.drop(k, "resolved, and every gain is paid", true, 999), false); assert.equal(r.served.size, 1); assert.equal(r.launches.get(k)!.state, "served");
  for (const bank of [1_000, undefined]) { const q = make(); assert.equal(q.drop(k, "resolved, and every gain is paid", true, bank), true); assert.equal(q.served.size, 0); assert.equal(q.launches.get(k)!.state, "refused"); }
});

test("REUSE_REGISTRY_SAME_NUMBER of two records with one market number the later launch slot wins, in either order", () => {
  const a = record(50n, PublicKey.unique(), undefined, { launchSlot: 900n }), b = record(50n, PublicKey.unique(), undefined, { launchSlot: 901n });
  for (const rows of [[a, b], [b, a]]) { const r = new Registry(mkpins(), () => 1_000_000, () => undefined); r.scanResult(rows.map(scanRow)); assert.ok(r.launches.get(k)!.record!.equals(b.pubkey)); }
  const r = new Registry(mkpins(), () => 1_000_000, () => undefined); r.scanResult([scanRow(a)]); r.scanResult([scanRow(b)]); assert.ok(r.launches.get(k)!.record!.equals(b.pubkey));
});

test("REUSE_REGISTRY_OLDER_AFTER_GONE a launch that was dropped as gone is taken back by its own record, not by an older one", () => {
  const r = new Registry(mkpins(), () => 1_000_000, () => undefined), older = record(49n, PublicKey.unique()), own = record(50n);
  r.scanResult([scanRow(own)]); r.drop(k, GONE);
  r.scanResult([scanRow(older)]); assert.equal(r.launches.get(k)!.state, "refused");
  r.scanResult([scanRow(own)]); assert.equal(r.launches.get(k)!.state, "wait");
});

test("REUSE_REGISTRY_MANIFEST a market of the manifest takes the newer record of the same relay", () => {
  const r = new Registry(mkpins({ official: [{ symbol: "BTC", market: K("market"), cfg: K("relay"), oracle: "relay" }] }), () => 1_000_000, () => undefined);
  const first = PublicKey.unique(), second = PublicKey.unique(), a = record(1n, PublicKey.unique(), K("relay"), { creator: first }), b = record(2n, PublicKey.unique(), K("relay"), { creator: second });
  r.scanResult([scanRow(a)]); assert.ok(r.launches.get(k)!.creator!.equals(first));
  r.scanResult([scanRow(a), scanRow(b)]); assert.ok(r.launches.get(k)!.creator!.equals(second)); assert.ok(r.launches.get(k)!.record!.equals(b.pubkey));
});
