/**
 * An address that had a market of our launcher, after its close: whoever has its key can put a market there again, through our launcher or straight on the Core, on our dex or on his own,
 * or something that is no market; and anybody can send it lamports.
 * A fake node on the accounts of fixtures/launch.json, so these run without the programs; the same on the programs: e2e/again.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { CLOCK } from "../rewrite/answers.js";
import { Controllers } from "../rewrite/controller.js";
import { PAY_MIN, Payouts } from "../rewrite/payouts.js";
import { Registry, type Served } from "../rewrite/registry.js";
import { account, keyOfAccount as K, pins as mkpins, SLOT } from "../rewrite/fixtures/fixture.js";
import { MktOff } from "../rewrite/vendor/core2/constants.js";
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
const record = (id: bigint, pubkey = K("record"), relay?: PublicKey) => ({ pubkey, account: account("record", (b) => { b.writeBigUInt64LE(id, 104); relay?.toBuffer().copy(b, 176); }) });

/** an outsider that learned the market number 50 and reads it; then `set` changes what the node shows */
async function world() {
  const pins = mkpins() as unknown as Pins, time = new Time(), now = { market: market(50n) as ReturnType<typeof market> | null, records: [record(50n)], gone: false, closed: false, asked: 0, lists: 0 };
  let slot = SLOT;
  const clock = () => { const d = Buffer.alloc(40); d.writeBigUInt64LE(BigInt(slot), 0); d.writeBigInt64LE(1n, 32); return { data: d, owner: other }; };
  const conn = {
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => { now.asked++; slot++; const m = new Map<string, unknown>([[k, now.market], ...(["relay", "feed", "launcherCfg", "riskCfg", "long", "short"] as const).filter((n) => (!now.gone || (n !== "relay" && n !== "riskCfg")) && (!now.closed || (n !== "long" && n !== "short"))).map((n) => [K(n).toBase58(), account(n)] as const)]); return { context: { slot }, value: keys.map((q) => (q.equals(CLOCK) ? clock() : m.get(q.toBase58()) ?? null)) }; },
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

for (const [name, what] of [["LAMPORTS", { data: Buffer.alloc(0), owner: SystemProgram.programId, lamports: 890_880, slot: SLOT }], ["NO_MARKET", account("long")], ["OTHER_PROGRAM", market(50n)], ["EMPTY_OF_CORE", account("market")]] as const)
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
  for (const what of [{ data: Buffer.alloc(0), owner: SystemProgram.programId, lamports: 890_880, slot: SLOT }, market(1n, { dex: other })]) {
    t.now.market = what; const x = await t.look(); assert.ok(x.asked > 1); assert.equal(x.read, false); assert.equal(t.z.pools.get(k), pool);
  }
  assert.ok(t.lines.some((l) => l.startsWith(`MARKET ${k}: what is at its address`)), "said");
  // nothing at all at the address, and the traders not shown either: not believed, as before this change
  t.now.market = null; t.now.closed = true; const x = await t.look(); assert.ok(x.asked > 1); assert.equal(x.read, false); assert.equal(t.z.rows.size, 2);
});

for (const [name, what] of [["LAMPORTS", { data: Buffer.alloc(0), owner: SystemProgram.programId, lamports: 890_880, slot: SLOT }], ["OTHER_DEX", market(1n, { dex: other })]] as const)
  test(`REUSE_SEATS_GONE_${name} the traders that we still know are gone in the same answer: it is believed at once and they are forgotten`, async () => {
    const t = await world();
    t.now.market = market(50n, { held: true });
    for (const n of ["long", "short"] as const) t.z.row(K(n).toBase58(), account(n), t.z.slot);
    await t.look(); assert.ok(t.z.live().has(k));
    t.now.market = what; t.now.closed = true;
    const x = await t.look(); assert.deepEqual([x.ms, x.asked, x.read], [0, 1, true]); assert.equal(t.z.rows.size, 0); assert.equal(t.z.pools.has(k), false);
    assert.deepEqual(await t.look(), { ms: 0, asked: 1, read: true });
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
    const h = new Helper({ nodes: t.z.o.nodes, pins: t.pins, log: () => undefined, payer: Keypair.generate(), perMin: 60, live: false } as never) as any;
    t.now.records = order.map(row); await time.drive(h.launched());
    assert.ok(h.records.get(k).key.equals(keys[50])); assert.equal(h.places.get(k).marketId, 50n);
    t.now.records = [row(49n)]; await time.drive(h.launched());
    assert.ok(h.records.get(k).key.equals(keys[50])); assert.equal(h.places.get(k).marketId, 50n);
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
