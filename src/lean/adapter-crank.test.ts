/** AdapterCranker against an in-memory connection: what is due, reads per tick, batching and the split on a failed batch, hot reload */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type Transaction } from "@solana/web3.js";
import { AdapterCranker, PER_TX, fitsPacket, type UserMarketCfg } from "./adapter-crank.ts";
import { adapterCrank, deriveOracleAuth } from "./vendor/percolator-cli/lean/index.js";
import { adapterBytes, coreMarketBytes, feedBytes, key, newIds, userIds } from "./fastpath-test-helpers.ts";

const SLOT = 1_000_000n;
function rig(n: number, o: { live?: boolean; perHour?: number; simErr?: () => Error | null } = {}) {
  const p = userIds(newIds()), accts = new Map<string, { owner: PublicKey; data: Buffer }>(), logs: string[] = [];
  const reads: number[] = [], sims: PublicKey[][] = [], sent: number[] = [], bad = new Set<string>();
  const set = (k: PublicKey, owner: PublicKey, data: Buffer) => accts.set(k.toBase58(), { owner, data });
  const make = (name: string, m: { mark?: bigint; price?: bigint; age?: bigint; feedAge?: bigint; paused?: boolean; oi?: bigint } = {}): UserMarketCfg => {
    const u = { name, cfg: key(), market: key(), feed: key() };
    set(u.market, p.percolator, coreMarketBytes({ dex: p.dex, oracleAuth: deriveOracleAuth(p.oracleAdapter, u.cfg)[0], mark: m.mark ?? 1_000_000n, maxStaleness: 1_000n, lastOracleSlot: SLOT - (m.age ?? 10n), oiLong: m.oi, oiShort: m.oi }));
    set(u.cfg, p.oracleAdapter, adapterBytes(p, { cfg: u.cfg, market: u.market, feed: u.feed }));
    set(u.feed, p.pushfeed, feedBytes({ set: p.set, price: m.price ?? 1_010_000n, publishSlot: SLOT - (m.feedAge ?? 5n), paused: m.paused }));
    return u;
  };
  const cranked = (tx: Transaction): PublicKey[] => {
    return (tx as Transaction).instructions.filter((i) => i.programId.equals(p.oracleAdapter)).map((i) => i.keys[1].pubkey); // keys[1] = the market
  };
  const conn = {
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => { reads.push(ks.length); return { context: { slot: Number(SLOT) }, value: ks.map((k) => accts.get(k.toBase58()) ?? null) }; },
    getLatestBlockhash: async () => ({ blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async (tx: Transaction) => { const down = o.simErr?.(); if (down) throw down; const ms = cranked(tx); sims.push(ms); return { value: ms.some((m) => bad.has(m.toBase58())) ? { err: { InstructionError: [1, { Custom: r_code }] }, logs: [`Program consumed ${++units} of 400000 compute units`] } : { err: null, logs: [] } }; },
    sendRawTransaction: async (raw: Buffer) => { sent.push(raw.length); return "sig"; },
    getSignatureStatuses: async () => ({ context: { slot: 1 }, value: [{ err: null, confirmationStatus: "confirmed" }] }),
  };
  let now = 1_000_000, units = 0, r_code = 302;
  const cranker = (markets: UserMarketCfg[]) => new AdapterCranker({ conn: conn as never, payer: Keypair.generate(), percolator: p.percolator, program: p.oracleAdapter, pushfeed: p.pushfeed, markets, live: !!o.live, ...(o.perHour ? { emptyCranksPerHour: o.perHour } : {}), log: (l) => logs.push(l), now: () => now });
  const simulated = () => sims.flat().map((k) => k.toBase58());
  return { p, make, cranker, reads, sims, sent, bad, logs, simulated, set, advance: (ms: number) => { now += ms; }, code: (n: number) => { r_code = n; } };
}

test("due: a gap or 60 % of maxStaleness; a stale or paused feed is alarmed and never simulated", async () => {
  const r = rig(0);
  const gap = r.make("gap", { oi: 5_000_000n }), old = r.make("old", { price: 1_000_000n, age: 600n }), quiet = r.make("quiet", { price: 1_000_000n, age: 599n });
  const stale = r.make("stale", { feedAge: 151n }), paused = r.make("paused", { paused: true });
  const c = r.cranker([gap, old, quiet, stale, paused]);
  await c.tick();
  assert.deepEqual(new Set(r.simulated()), new Set([gap.market, old.market].map(String)));
  assert.match(c.alarms.get("stale:feed")!, /151 slots old/);
  assert.match(c.alarms.get("paused:feed")!, /PAUSED/);
  assert.equal(c.nextPollMs(), 800, "a gap stays: poll fast, the clamp is per crank");
  const idle = r.cranker([quiet, stale]); await idle.tick();
  assert.equal(idle.nextPollMs(), 5_000);
});

test("markets with open interest go first, and cranks are packed into transactions that fit a packet", async () => {
  const r = rig(0, { live: true });
  const ms = Array.from({ length: 20 }, (_, i) => r.make(`m${i}`, { oi: i === 17 ? 5n : 0n }));
  const c = r.cranker(ms);
  await c.tick();
  assert.equal(r.sims[0][0].toBase58(), ms[17].market.toBase58());
  const per = r.sims[0].length;
  assert.equal(per, PER_TX);
  const ix = (m: UserMarketCfg) => adapterCrank(r.p.oracleAdapter, { cfg: m.cfg, market: m.market, feed: m.feed, percolator: r.p.percolator });
  assert.ok(fitsPacket(Keypair.generate().publicKey, ms.slice(0, per).map(ix)));
  assert.ok(!fitsPacket(Keypair.generate().publicKey, ms.slice(0, per + 1).map(ix)));
  assert.ok(r.sent.every((n) => n <= 1_232));
  assert.equal(c.stats.cranks, 20);
  assert.equal(c.stats.txs, Math.ceil(20 / per));
});

test("a failed batch is sent member by member; the bad market backs off and does not block the others", async () => {
  const r = rig(0, { live: true });
  const ms = ["a", "b", "c"].map((n) => r.make(n, { oi: 5_000_000n }));
  r.bad.add(ms[1].market.toBase58());
  const c = r.cranker(ms);
  assert.equal(await c.safeTick(), true, "one bad market is an alarm, not a failing keeper");
  assert.deepEqual(r.sims.map((s) => s.length), [3, 1, 1, 1]);
  assert.equal(c.stats.cranks, 2); assert.equal(c.stats.splits, 1); assert.equal(c.stats.failed, 1);
  assert.ok(c.alarms.has("b:crank"));
  r.sims.length = 0;
  await c.tick();
  assert.deepEqual(r.sims.map((s) => s.length), [2], "backed off: left out of the next batch");
  r.bad.clear(); r.advance(61_000); r.sims.length = 0;
  await c.tick();
  assert.deepEqual(r.sims.map((s) => s.length), [3]);
  assert.ok(!c.alarms.has("b:crank"));
});

test("200 markets: every tick is at most 6 reads of at most 99 keys, and all are cranked within two", async () => {
  const r = rig(0);
  const c = r.cranker(Array.from({ length: 200 }, (_, i) => r.make(`m${i}`)));
  await c.tick();
  assert.ok(r.reads.length <= 6, `${r.reads.length} reads`);
  r.reads.length = 0; r.advance(5_000);
  await c.tick();
  assert.ok(r.reads.length <= 6 && r.reads.every((n) => n <= 99), r.reads.join());
  assert.equal(new Set(r.simulated()).size, 200);
});

test("hot reload: setMarkets serves the new set from the next tick and drops the state of removed markets", async () => {
  const r = rig(0);
  const a = r.make("a", { oi: 5_000_000n }), b = r.make("b", { paused: true }), d = r.make("d");
  const c = r.cranker([a, b]);
  await c.tick();
  assert.deepEqual(c.setMarkets([a, d]), { added: ["d"], removed: ["b"] });
  assert.ok(!c.alarms.has("b:feed") && !c.stats.perMarket.b);
  r.sims.length = 0;
  await c.tick();
  assert.deepEqual(new Set(r.simulated()), new Set([a.market, d.market].map(String)));
});

test("a feed wider than maxConfBps is alarmed and never simulated; at the limit it is cranked", async () => {
  const r = rig(0);
  const at = r.make("at"), over = r.make("over");
  const limit = (1_010_000n * 102n) / 10_000n;
  for (const [u, conf] of [[at, limit], [over, limit + 1n]] as const) r.set(u.feed, r.p.pushfeed, feedBytes({ set: r.p.set, price: 1_010_000n, conf, publishSlot: SLOT - 5n }));
  const c = r.cranker([at, over]);
  await c.tick();
  assert.deepEqual(r.simulated(), [at.market.toBase58()]);
  assert.match(c.alarms.get("over:feed")!, /wider than maxConfBps/);
});

test("an adapter cfg bound to another market, feed or Core is alarmed and never simulated", async () => {
  const r = rig(0);
  const otherMarket = r.make("otherMarket"), otherFeed = r.make("otherFeed"), otherCore = r.make("otherCore");
  r.set(otherMarket.cfg, r.p.oracleAdapter, adapterBytes(r.p, { cfg: otherMarket.cfg, market: key(), feed: otherMarket.feed }));
  r.set(otherFeed.cfg, r.p.oracleAdapter, adapterBytes(r.p, { cfg: otherFeed.cfg, market: otherFeed.market, feed: key() }));
  r.set(otherCore.cfg, r.p.oracleAdapter, adapterBytes(r.p, { cfg: otherCore.cfg, market: otherCore.market, feed: otherCore.feed, percolator: key() }));
  const c = r.cranker([otherMarket, otherFeed, otherCore]);
  await c.tick();
  assert.deepEqual(r.simulated(), []);
  for (const n of ["otherMarket", "otherFeed", "otherCore"]) assert.match(c.alarms.get(`${n}:account`)!, /bound to other accounts/);
});

test("a gap that cranks do not close is cranked ever more rarely and becomes an alarm; the age still gets its crank; a moving mark is never slowed", async () => {
  const r = rig(0, { live: true }), m = r.make("m", { mark: 1_000_000n, price: 1_010_000n, oi: 5_000_000n }), c = r.cranker([m]);
  const at = (mark: bigint, age = 10n) => r.set(m.market, r.p.percolator, coreMarketBytes({ dex: r.p.dex, oracleAuth: deriveOracleAuth(r.p.oracleAdapter, m.cfg)[0], mark, maxStaleness: 1_000n, lastOracleSlot: SLOT - age, oiLong: 5_000_000n, oiShort: 5_000_000n }));
  for (let i = 0; i < 20; i++) { r.advance(800); at(1_000_000n + BigInt(i)); await c.tick(); }
  assert.equal(c.stats.cranks, 20, "each crank moved it");
  for (let i = 0; i < 750; i++) { r.advance(800); await c.tick(); } // 10 minutes without a move
  assert.ok(c.stats.cranks - 20 <= 20, `${c.stats.cranks - 20} cranks in 10 minutes`);
  assert.match(c.alarms.get("m:stuck")!, /did not move the mark/);
  const n = c.stats.cranks; r.advance(800); at(1_000_019n, 600n); await c.tick();
  assert.equal(c.stats.cranks, n + 1, "60 % of maxStaleness");
  r.advance(800); at(1_000_100n); await c.tick();
  assert.equal(c.stats.cranks, n + 2, "it moves again: back to normal"); assert.equal(c.alarms.has("m:stuck"), false);
  r.advance(800); await c.tick(); assert.equal(c.stats.cranks, n + 3, "the count started again with the move"); assert.equal(c.alarms.has("m:stuck"), false);
});

test("markets without open interest: gap cranks on the slow poll and inside an hourly budget, widest gap first; the age crank and open interest are never held back", async () => {
  const r = rig(0, { live: true, perHour: 60 }); // 10 at once, then one a minute
  const empty = Array.from({ length: 30 }, (_, i) => r.make(`e${i}`, { price: 1_010_000n + BigInt(i) * 1_000n }));
  const old = r.make("old", { price: 1_010_000n, age: 600n }), open = r.make("open", { oi: 5_000_000n });
  const c = r.cranker([...empty, old, open]);
  await c.tick();
  const names = (ks: string[]) => new Set([...empty, old, open].filter((m) => ks.includes(m.market.toBase58())).map((m) => m.name));
  assert.deepEqual(names(r.simulated()), new Set(["old", "open", ...empty.slice(20).map((m) => m.name)]));
  assert.ok(r.logs.some((l) => /ALARM ADAPTER crank budget .* used up \(60 an hour\): 20 wait/.test(l)), r.logs.join("\n"));
  r.sims.length = 0; r.advance(800); await c.tick();
  assert.deepEqual(names(r.simulated()), new Set(["old", "open"]));
  r.sims.length = 0; r.advance(60_000); await c.tick();
  assert.equal([...names(r.simulated())].filter((n) => n.startsWith("e")).length, 1, "one more a minute later");
});

test("a market without open interest is cranked at most every 4.5 s and does not speed up the poll", async () => {
  const r = rig(0, { live: true }), m = r.make("m"), c = r.cranker([m]);
  await c.tick(); assert.equal(c.stats.cranks, 1); assert.equal(c.nextPollMs(), 5_000);
  r.advance(4_499); await c.tick(); assert.equal(c.stats.cranks, 1);
  r.advance(1); await c.tick(); assert.equal(c.stats.cranks, 2);
});

test("an RPC failure says nothing about the markets: the batch is not split, nobody backs off, the tick fails", async () => {
  let down: Error | null = new Error("429 Too Many Requests");
  const r = rig(0, { live: true, simErr: () => down }), ms = ["a", "b", "c"].map((n) => r.make(n, { oi: 5_000_000n })), c = r.cranker(ms);
  assert.equal(await c.safeTick(), false);
  assert.equal(c.stats.splits, 0); assert.equal(c.stats.failed, 0); assert.equal(c.alarms.size, 0);
  down = null; await c.tick();
  assert.deepEqual(r.sims.map((s) => s.length), [3], "all three in the next tick");
});

test("while an open position waits for its mark, a round is four transactions at most, the oldest of the others first; without one, everything goes", async () => {
  const r = rig(0), old = Array.from({ length: 60 }, (_, i) => r.make(`o${i}`, { price: 1_000_000n, age: 600n + BigInt(i) })), gap = Array.from({ length: 60 }, (_, i) => r.make(`g${i}`));
  const open = r.make("open", { oi: 5_000_000n }), c = r.cranker([...gap, ...old, open]);
  await c.tick();
  assert.equal(r.simulated()[0], open.market.toBase58());
  assert.deepEqual(new Set(r.simulated()), new Set([open, ...old.slice(33)].map((m) => m.market.toBase58())));
  assert.ok(!r.logs.some((l) => /budget/.test(l)), "held back by the round, not by the budget");
  r.sims.length = 0; c.setMarkets([...gap, ...old]); await c.tick();
  assert.equal(r.simulated().length, 120);
});

test("many real markets with a gap, and many that only grow old: a round stays at four transactions, the market with the most at stake is in every one, and nothing goes stale", async () => {
  const r = rig(0), small = Array.from({ length: 100 }, (_, i) => r.make(`s${i}`, { oi: 2_000_000n, age: 50n })), whale = r.make("whale", { oi: 9_000_000_000n, age: 1n });
  const old = Array.from({ length: 95 }, (_, i) => r.make(`o${i}`, { price: 1_000_000n, age: 600n })), c = r.cranker([...small, ...old, whale]), seen = new Set<string>();
  for (let i = 0; i < 14; i++) {
    r.sims.length = 0; await c.tick(); const now = r.simulated();
    assert.equal(now.length, 28); assert.ok(now.includes(whale.market.toBase58()));
    const aged = old.filter((m) => now.includes(m.market.toBase58())); assert.equal(aged.length, Math.min(7, old.length - i * 7 > 0 ? old.length - i * 7 : 0));
    for (const m of aged) { seen.add(m.name); r.set(m.market, r.p.percolator, coreMarketBytes({ dex: r.p.dex, oracleAuth: deriveOracleAuth(r.p.oracleAdapter, m.cfg)[0], mark: 1_000_000n, maxStaleness: 1_000n, lastOracleSlot: SLOT - 1n })); }
  }
  assert.equal(seen.size, 95, "200 markets: every old one had its crank within 14 rounds");
});

test("more real markets than a round has room for: the one that waited longest is next, so each has its crank within 4 rounds", async () => {
  const r = rig(0), ms = Array.from({ length: 60 }, (_, i) => r.make(`r${i}`, { oi: 2_000_000n, age: 50n })), c = r.cranker(ms), seen = new Set<string>();
  for (let i = 0; i < 4; i++) {
    r.sims.length = 0; await c.tick(); const now = r.simulated(); assert.equal(now.length, 28);
    for (const m of ms) if (now.includes(m.market.toBase58())) { seen.add(m.name); r.set(m.market, r.p.percolator, coreMarketBytes({ dex: r.p.dex, oracleAuth: deriveOracleAuth(r.p.oracleAdapter, m.cfg)[0], mark: 1_000_000n, maxStaleness: 1_000n, lastOracleSlot: SLOT - 1n, oiLong: 2_000_000n, oiShort: 2_000_000n })); }
  }
  assert.equal(seen.size, 60);
});

test("dust open interest does not count as real: it neither speeds up the poll nor takes a place from a real market, but goes before empty ones", async () => {
  const r = rig(0), dust = Array.from({ length: 199 }, (_, i) => r.make(`d${i}`, { oi: 1n })), empty = r.make("empty", { price: 1_090_000n }), real = r.make("real", { oi: 1_000_000n }), c = r.cranker([real, empty, ...dust]);
  await c.tick(); assert.equal(c.nextPollMs(), 800);
  assert.equal(r.simulated().length, 28); assert.equal(r.simulated()[0], real.market.toBase58()); assert.ok(!r.simulated().includes(empty.market.toBase58()));
  r.sims.length = 0; r.advance(800); await c.tick(); assert.deepEqual(r.simulated(), [real.market.toBase58()], "the next round is the real market alone");
  c.setMarkets(dust); await c.tick(); assert.equal(c.nextPollMs(), 5_000);
});

test("an alarm whose numbers move with every tick is written once in two minutes, not at every tick; health keeps the numbers of now; another reason, or one that is back, is said at once", async () => {
  const r = rig(0), old = r.make("old", { feedAge: 151n, age: 1_001n }), c = r.cranker([old]), count = (re: RegExp) => r.logs.filter((l) => re.test(l)).length;
  const feed = (f: object) => r.set(old.feed, r.p.pushfeed, feedBytes({ set: r.p.set, price: 1_000_000n, publishSlot: SLOT - 5n, ...f }));
  const market = (age: bigint) => r.set(old.market, r.p.percolator, coreMarketBytes({ dex: r.p.dex, oracleAuth: deriveOracleAuth(r.p.oracleAdapter, old.cfg)[0], mark: 1_000_000n, maxStaleness: 1_000n, lastOracleSlot: SLOT - age }));
  for (let i = 0n; i < 100n; i++) { feed({ publishSlot: SLOT - 151n - i }); market(1_001n + i); await c.tick(); r.advance(1_000); }
  assert.equal(count(/the feed is \d+ slots old/), 1); assert.equal(count(/oracle STALE/), 1); assert.match(c.alarms.get("old:feed")!, /250 slots old/, "health says the age of now");
  r.advance(21_000); await c.tick(); assert.equal(count(/slots old/), 2, "again after two minutes");
  feed({ paused: true }); await c.tick(); await c.tick(); assert.equal(count(/PAUSED/), 1, "another reason at once");
  for (let i = 0n; i < 5n; i++) { feed({ conf: 900_000n + i }); await c.tick(); } assert.equal(count(/wider than maxConfBps/), 1);
  feed({}); await c.tick(); assert.equal(count(/feed alarm cleared/), 1); feed({ paused: true }); await c.tick(); assert.equal(count(/PAUSED/), 2, "back again");
  c.setMarkets([]); c.setMarkets([old]); await c.tick(); assert.equal(count(/PAUSED/), 3, "taken off and served again");
});

test("the used-up budget is said once in ten minutes, however the number of those that wait moves", async () => {
  const r = rig(0, { live: true, perHour: 60 }), ms = Array.from({ length: 30 }, (_, i) => r.make(`m${i}`)), c = r.cranker(ms);
  for (let i = 0; i < 20; i++) { c.setMarkets(ms.slice(0, 30 - (i % 5))); await c.tick(); r.advance(10_000); }
  assert.equal(r.logs.filter((l) => /crank budget/.test(l)).length, 1, r.logs.filter((l) => /budget/.test(l)).join("\n"));
});

test("a mark that no crank moves, and a crank that fails with other units in its log each time: said once in two minutes; another error at once", async () => {
  const r = rig(0, { live: true }), m = r.make("m", { oi: 5_000_000n }), c = r.cranker([m]), count = (re: RegExp) => r.logs.filter((l) => re.test(l)).length;
  for (let i = 0; i < 900; i++) { r.advance(800); await c.tick(); } // 12 minutes; from the 8th crank on the count in the text moves with every crank, one a minute
  assert.ok(c.stats.cranks >= 16, `${c.stats.cranks}`); assert.ok(count(/did not move the mark/) >= 2 && count(/did not move the mark/) <= 6, `${count(/did not move the mark/)} lines`);
  const f = rig(0, { live: true }), b = f.make("b", { oi: 5_000_000n }), k = f.cranker([b]), said = () => f.logs.filter((l) => /ALARM ADAPTER b: crank fails/.test(l)).length; f.bad.add(b.market.toBase58());
  for (let i = 0; i < 100; i++) { f.advance(1_000); await k.tick(); } assert.ok(k.stats.failed >= 5, `${k.stats.failed}`); assert.equal(said(), 1);
  f.code(305); f.advance(61_000); await k.tick(); assert.equal(said(), 2, "another error at once");
});
