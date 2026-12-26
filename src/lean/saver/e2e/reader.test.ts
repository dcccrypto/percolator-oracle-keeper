/** reader.ts: which answers are believed, on states of the real programs */
import assert from "node:assert/strict";
import { test as plain } from "node:test";
import { PublicKey, type Connection } from "@solana/web3.js";
import { readMarket } from "../../rewrite/core.js";
import { PRICE_UPDATE_V2_DISC } from "../../vendor/percolator-cli/lean/pyth.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { Nodes, type Clock } from "../nodes.js";
import { Reader, type Pins } from "../reader.js";
import type { Seat } from "../work.js";
import { Sim, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 120_000 };
const reader = (s: Sim, habits: Habit[] = [{}]) => { const lines: string[] = [], r = new Reader({ nodes: new Nodes(habits.map((h) => s.node({ takes: [1, 2], ...h })), s.clock), pins: s.pins, log: (l) => lines.push(l) }); return { r, z: r as any, lines }; };
const during = async <X>(s: Sim, p: Promise<X>, slots = 40): Promise<X> => { let done = false; void p.then(() => (done = true), () => (done = true)); await s.run(slots, () => done); return p; };
const count = (r: Reader, m: string) => r.o.nodes.calls[m] ?? 0;

test("READ_SLOT the middle one of all nodes says which slot it is", T, async () => {
  const s = new Sim(1), a = reader(s, [{}, { ahead: 5_000 }, { lag: 3 }]); await during(s, a.z.sure()); assert.ok(Math.abs(a.z.ref.slot - s.w.slot) <= 2, `${a.z.ref.slot} at ${s.w.slot}`); const { slot, ms } = a.z.ref;
  a.z.pace = 200; assert.ok(a.z.possible(slot + 40 + Math.floor((s.t - ms) / 200))); assert.ok(!a.z.possible(slot + 41 + Math.ceil((s.t - ms) / 200))); assert.ok(!a.z.possible("7")); assert.ok(!reader(s).z.possible(1), "nothing before the first answer");
  const half = reader(s, [{}, { fails: 1 }, { fails: 1 }]), t = s.t; await during(s, half.z.sure()); assert.ok(half.z.ref, "one of three, when no more come"); assert.ok(s.t - t >= 1_500, "but not at once"); const dead = reader(s, [{ fails: 1 }]); void dead.z.sure(); await s.run(30); assert.equal(dead.z.ref, null);
  // what was read before the nodes agreed on an older slot is taken as from before
  a.z.slot = slot + 61; a.z.rows.set("x", { p: { legs: [] }, slot: slot + 61 }); a.z.ref.next = 0; await s.run(1); await during(s, a.z.sure()); const n = a.z.ref.slot; if (slot + 61 > n + 60) { assert.equal(a.z.rows.get("x").slot, 0); assert.equal(a.z.slot, n); } else { a.z.slot = n + 61; a.z.ref.next = 0; const w = s.w.slot; await during(s, a.z.sure()); if (s.w.slot === w) assert.equal(a.z.slot, a.z.ref.slot); }
});
test("READ_FORGET a slot that never was is forgotten, one that may be is kept", T, async () => {
  const s = new Sim(1), a = reader(s); await during(s, a.z.sure()); const go = async (ahead: number) => { a.z.ref.next = 0; const at = s.w.slot; a.z.slot = at + ahead; a.z.listed = at; a.z.rows.set("x", { p: { legs: [] }, slot: at + ahead }); await during(s, a.z.sure()); return { by: s.w.slot - at, slot: a.z.slot, row: a.z.rows.get("x").slot, listed: a.z.listed, at }; };
  const far = await go(70); assert.equal(far.row, 0); assert.equal(far.listed, -Infinity); assert.ok(far.slot <= s.w.slot); const near = await go(55); assert.equal(near.slot, near.at + 55); assert.equal(near.row, near.at + 55);
  const p = a.z.pace; assert.ok(p >= 180); s.slotMs = [400, 400]; a.z.ref.next = 0; await during(s, a.z.sure()); a.z.ref.next = 0; await s.run(300); await during(s, a.z.sure()); assert.ok(a.z.pace > 300 && a.z.pace < 400, `${a.z.pace} ms a slot: a tenth less than it was, and as if the middle node were behind`);
  // world 408528: the second answer came from a node 19 slots behind, 10 s after the first; then no good node was believed for a minute
  const f = new Sim(1); f.slotMs = [209, 209]; const b = reader(f, [{ lag: 19 }]); b.z.ref = { slot: f.w.slot, ms: f.t, next: 0 }; await f.run(48); await during(f, b.z.sure()); await f.run(280); assert.ok(b.z.possible(f.w.slot), `${f.w.slot}, after ${b.z.ref.slot}`);
});
test("READ_ANSWER one that is late, short, without the clock or from a slot that can not be: the next node is asked", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 10_000), key = p.l.market, w = s.w, real = w.conn as any; let how = (x: any): any => x; const odd: Habit = { also: (m, a) => (m === "getMultipleAccounts" ? real.getMultipleAccountsInfoAndContext(...a).then((x: any) => how(x)) : undefined) }, { r, z } = reader(s, [odd, {}]); await during(s, z.sure());
  const ask = async (f: (x: any) => any): Promise<number> => { how = f; r.o.nodes.first = 0; const n = count(r, "getMultipleAccounts"); const a: any = await during(s, z.read([key])); assert.ok(a.of.get(key.toBase58())); return count(r, "getMultipleAccounts") - n; };
  assert.equal(await ask((x) => x), 1); assert.equal(await ask((x) => ({ ...x, context: { slot: x.context.slot + 30 } })), 1); assert.ok(z.slot <= w.slot, "the clock in the answer says which slot it is"); const clock = (x: any, n: number) => { const data = Buffer.from(x.value[0].data); data.writeBigUInt64LE(BigInt(x.context.slot + n), 0); return { context: { slot: x.context.slot + n }, value: [{ ...x.value[0], data }, ...x.value.slice(1)] }; }; assert.equal(await ask((x) => clock(x, 500)), 2); assert.equal(await ask((x) => ({ ...x, value: x.value.slice(1) })), 2); assert.equal(await ask((x) => ({ ...x, value: [null, ...x.value.slice(1)] })), 2); assert.equal(await ask((x) => ({ ...x, value: [{ ...x.value[0], data: x.value[0].data.subarray(0, 39) }, ...x.value.slice(1)] })), 2); assert.equal(await ask((x) => ({ context: x.context })), 2);
  const behind = async (n: number) => ask((x) => { z.slot = x.context.slot; return { ...x, context: { slot: x.context.slot - n } }; }); assert.equal(await behind(12), 1); assert.equal(await behind(13), 2);
});
test("READ_ADDS an account that is gone while its market still counts it: the answer is wrong, he is kept, and the next node is asked", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, true, 9_000), b = s.sit(p, 1_000, false, 9_000), him = a.pfl.toBase58(), real = s.w.conn as any; let hide = new Set<string>(); const odd: Habit = { also: (m, q) => (m === "getMultipleAccounts" && hide.size ? real.getMultipleAccountsInfoAndContext(...q).then((x: any) => ({ ...x, value: x.value.map((y: any, i: number) => (hide.has((q[0][i] as PublicKey).toBase58()) ? null : y)) })) : undefined) };
  const { r, z, lines } = reader(s, [odd, {}]), k = p.l.market.toBase58(); await during(s, r.see(() => 1)); assert.ok(r.pools.get(k)); assert.equal(r.pools.get(k)!.pool.seats.length, 2); assert.equal(r.hidden(k), false); void b;
  for (const [what, x] of [["a seat", him], ["the pool's account", p.lp.pfl.toBase58()], ["the controller's", p.cfg.toBase58()], ["the relay", p.l.relay.toBase58()], ["the feed", p.l.feed.key.toBase58()]] as const) { hide = new Set([x]); r.o.nodes.first = 0; const n = count(r, "getMultipleAccounts"); await during(s, r.see(() => 1)); assert.equal(count(r, "getMultipleAccounts") - n, 2, what); assert.ok(r.rows.has(him), what); assert.equal(r.hidden(k), false, what); }
  // both nodes hide him: he is not forgotten, and what the market counts is still what we know
  const only = reader(s, [odd]); hide = new Set(); await during(s, only.r.see(() => 1)); hide = new Set([him]); await during(s, only.r.see(() => 1)); assert.ok(only.r.rows.has(him));
  // he really goes: he is gone here too
  hide = new Set(); assert.ok(s.w.fill(a, false, s.w.P(a).legs[0].rawBasis, true).ok); await during(s, r.see(() => 1)); assert.ok(!r.rows.get(him)?.p.legs.some((l) => l.rawBasis > 0n)); assert.equal(r.hidden(k), false); assert.ok(!lines.some((l) => /undefined|Cannot/.test(l)), lines.join("\n"));
});
test("READ_LIST all seats are listed again after 60 slots, and at once when something does not add up", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000); s.sit(p, 1_000, true, 9_000); const { r } = reader(s), look = () => during(s, r.see(() => 1)); await look(); assert.equal(r.stats.lists, 1); await look(); await s.run(2); assert.equal(r.stats.lists, 2, "once more after the first look: only that one says which slot it is"); await look(); await s.run(2); assert.equal(r.stats.lists, 2); const c = s.sit(p, 1_000, true, 9_000); await look(); assert.equal(r.hidden(p.l.market.toBase58()), true, "somebody whom we do not know"); await look(); await s.run(2); assert.ok(r.rows.has(c.pfl.toBase58())); const n = r.stats.lists; await look(); assert.equal(r.hidden(p.l.market.toBase58()), false); await look(); await s.run(2); const m = r.stats.lists; assert.ok(m - n <= 1);
  await s.run(50); await look(); await look(); await s.run(3); assert.equal(r.stats.lists, m); await s.run(20); await look(); await look(); await s.run(3); assert.equal(r.stats.lists, m + 1); assert.equal(r.stats.failed, 0); const q = r as any; assert.ok(q.lookMs > 0);
});

/** time passes only here */
class Time implements Clock {
  t = 0; private l: { at: number; f: () => void }[] = []; now = () => this.t; sleep = (ms: number) => new Promise<void>((f) => { this.l.push({ at: this.t + ms, f }); });
  async to(t: number): Promise<void> { const still = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); }; await still(); for (;;) { const x = this.l.filter((y) => y.at <= t).sort((a, b) => a.at - b.at)[0]; if (!x) break; this.l.splice(this.l.indexOf(x), 1); this.t = x.at; x.f(); await still(); } this.t = t; await still(); }
}
const key = () => PublicKey.unique(), pins: Pins = { percolator: key(), dex: key(), launcher: key(), launcherCfgs: [], feedRelay: key(), riskController: key() };
/** nodes that only say which slot it is; null: that one fails */
test("READ_FIRST a start while only a node answers that names a slot 200 ahead: its list does not hold back what is read after it", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000), x = s.sit(p, 1_000, true, 9_000), { r } = reader(s, [{ ahead: 200 }]), look = () => during(s, r.see(() => 1)), k = x.pfl.toBase58(); await look(); await look(); assert.ok(r.rows.get(k)!.slot > 0 && r.rows.get(k)!.slot <= s.w.slot, `${r.rows.get(k)!.slot} at ${s.w.slot}`);
  s.w.fill(x, false, 200n * U); await look(); assert.equal(r.rows.get(k)!.p.legs[0].rawBasis, s.w.P(x).legs[0].rawBasis);
});
test("READ_WRONG_LIST a list from a slot that can not be is not taken, the next node is asked; a look that failed asks for the slot again after 5 s; a line is said once a minute", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000), x = s.sit(p, 1_000, true, 9_000), { r, z, lines } = reader(s, [{ ahead: 100_000 }, {}, {}]); await during(s, r.see(() => 1)); await during(s, r.see(() => 1)); assert.ok(r.rows.has(x.pfl.toBase58())); assert.ok(count(r, "getProgramAccounts") >= 2, `${count(r, "getProgramAccounts")}`); assert.ok(z.listed <= s.w.slot);
  const t = z.ref.ms, far = z.ref.next; assert.ok(far > t + 5_000); z.read = async () => { throw new Error("none"); }; await during(s, r.see(() => 1)); assert.equal(z.ref.next, t + 5_000); const n = lines.length; assert.ok(lines.some((l) => /^LOOK failed: .*none/.test(l))); z.say("k", "one"); z.say("k", "one"); assert.equal(lines.length, n + 1);
});
const slots = (...at: (number | null)[]) => { const clock = new Time(), n = at.map(() => 0), backs: number[] = [], nodes = new Nodes(at.map((_, i) => ({ getSlot: async () => { n[i]++; if (at[i] === null) throw new Error("503"); return at[i]; } }) as unknown as Connection), clock);
  class R extends Reader { protected override back(x: number): void { backs.push(x); } } const r = new R({ nodes, pins, log: () => undefined }), z = r as any;
  const sure = async () => { let done = false; void z.sure().then(() => (done = true)); await clock.to(clock.t); return () => done; }; return { at, n, clock, r, z, sure, backs }; };

plain("SLOT_MOST more than half of the nodes are enough at once; fewer are believed only in the sixth round", async () => {
  const two = slots(500, 501, null); assert.equal((await two.sure())(), true); assert.equal(two.z.ref.slot, 500); assert.deepEqual(two.n, [1, 1, 1]);
  const one = slots(500, null, null); await one.sure(); await one.clock.to(20_000); assert.equal(one.z.ref.slot, 500); assert.deepEqual(one.n, [6, 6, 6]);
});
plain("SLOT_AGAIN the nodes are asked again after 10 s, then every minute; without a majority the old slot stays and the next try is 5 s later", async () => {
  const a = slots(1_000, 1_000, 1_000), calls = async (t: number) => { await a.clock.to(t); await a.sure(); return a.n[0]; }; assert.equal(await calls(0), 1); assert.equal(await calls(10_000), 1); assert.equal(await calls(10_001), 2); assert.equal(await calls(70_001), 2); assert.equal(await calls(70_002), 3);
  a.at[0] = 1_900; a.at[1] = a.at[2] = null; assert.equal(await calls(130_003), 4); assert.equal(a.z.ref.slot, 1_000, "one of three does not move a slot that was agreed"); assert.equal(await calls(135_003), 4); assert.equal(await calls(135_004), 5);
});
plain("SLOT_SPEED the time of a slot is learned only over more than 20 slots, with a tenth off and 40 slots to spare", async () => {
  const a = slots(1_000), at = async (t: number, slot: number) => { await a.clock.to(t); a.at[0] = slot; a.z.ref && (a.z.ref.next = -1); await a.sure(); return a.z.pace; }; assert.equal(await at(0, 1_000), 180); assert.equal(await at(8_000, 1_005), 180); assert.equal(await at(16_000, 1_025), 180); assert.equal(Math.round(await at(56_000, 1_125)), 257, "40 s for 100 slots, and 40 more because the middle node may be behind now"); const c = slots(1_000); await c.sure(); await c.clock.to(20_000); c.at[0] = 1_020; c.z.ref.next = -1; await c.sure(); assert.equal(c.z.pace, 180, "20 slots are too few to learn from");
});
plain("SLOT_POSSIBLE an answer may be 40 slots ahead of the agreed one and one more for each slot of time since", async () => {
  const a = slots(1_000); assert.equal(a.z.possible(1), false); await a.sure(); assert.equal(a.z.possible(1_040), true); assert.equal(a.z.possible(1_041), false); await a.clock.to(1_800); assert.equal(a.z.possible(1_050), true); assert.equal(a.z.possible(1_051), false); assert.equal(a.r.hidden("a market never read"), false);
});
plain("SLOT_BEFORE only a newest slot more than 60 past the agreed one is forgotten, with all that was read, and whoever keeps slots of his own is told", async () => {
  const a = slots(1_000); await a.sure(); const go = async (ahead: number) => { a.z.slot = 1_000 + ahead; a.z.listed = 7; a.r.rows.set("x", { p: { legs: [] } as any, slot: 9 }); a.r.marks.set("x", { state: 1, since: 0n, worst: 0n, slot: 9 }); a.r.pools.set("x", { pool: {} as any, slot: 9 }); a.z.ref.next = -1; await a.sure(); return [a.r.slot, a.z.listed, a.r.rows.get("x")!.slot, a.r.marks.get("x")!.slot, a.r.pools.get("x")!.slot]; };
  assert.deepEqual(await go(55), [1_055, 7, 9, 9, 9]); assert.deepEqual(await go(60), [1_060, 7, 9, 9, 9]); assert.deepEqual(a.backs, []); assert.deepEqual(await go(61), [1_000, -Infinity, 0, 0, 0]); assert.deepEqual(a.backs, [1_000]);
});

/** a reader whose lists of a program come from here */
const lister = (give: (program: PublicKey, filters: any[]) => Promise<{ slot: number; rows: any[] }>, p: Pins = pins) => { const asked: any[][] = []; class R extends Reader { protected override many(program: PublicKey, filters: object[]) { asked.push(filters); return give(program, filters); } } const r = new R({ nodes: new Nodes([{} as Connection], new Time()), pins: p, log: () => undefined }), z = r as any; return { r, z, asked }; };
const seat = (market: string, more: { side?: number; rawBasis?: bigint } = {}, slot = 0) => { const k = key(); return { p: { key: k.toBase58(), owner: key(), dex: pins.dex, legs: [{ market: new PublicKey(market), side: 1, rawBasis: 5n, ...more }] } as any, slot }; };

plain("LIST_DUE at 60 slots after the last list the seats are listed again, not at 59", async () => {
  const a = lister(async () => ({ slot: 100, rows: [] })); a.z.sure = async () => undefined; a.z.look = async () => undefined; const x = seat(key().toBase58()); a.r.rows.set(x.p.key, x); a.z.slot = 100; a.z.listed = 41; await a.r.see(() => 1); assert.equal(a.asked.length, 0); a.z.listed = 40; await a.r.see(() => 1); assert.equal(a.asked.length, 1);
});
plain("LIST_ONCE while a list is on its way no second one is asked for", async () => {
  const a = lister(() => new Promise(() => undefined)); void a.z.list(); void a.z.list(); assert.equal(a.asked.length, 1);
});
plain("FIND_HOW one or two new markets are asked for one by one, three or more with a single list", async () => {
  for (const [n, filters] of [[1, [2]], [2, [2, 2]], [3, [1]], [5, [1]]] as const) { const a = lister(async () => ({ slot: 1, rows: [] })); await a.z.find(Array.from({ length: n }, () => key().toBase58())); assert.deepEqual(a.asked.map((f) => f.length), filters, `${n} markets`); }
});
plain("LIST_TIME a list that does not come is given up after 15 s", async () => {
  const clock = new Time(), r = new Reader({ nodes: new Nodes([{ getProgramAccounts: () => new Promise(() => undefined) } as unknown as Connection], clock), pins, log: () => undefined }), z = r as any; let done = false; void z.list().then(() => (done = true)); await clock.to(14_999); assert.equal(done, false); await clock.to(15_000); assert.equal(done, true); assert.equal(z.listing, false);
});
plain("LIST_LATE a list from 22 slots behind the newest is taken, from 23 the next node is asked", async () => {
  for (const [behind, n] of [[22, 1], [23, 2]]) { const clock = new Time(), node = (slot: number) => ({ getProgramAccounts: async () => ({ context: { slot }, value: [] }) }) as unknown as Connection, r = new Reader({ nodes: new Nodes([node(1_000 - behind), node(1_000)], clock), pins, log: () => undefined }), z = r as any; z.ref = { slot: 1_000, ms: 0, next: 1e9 }; z.slot = 1_000; void z.many(pins.percolator, []); await clock.to(0); assert.equal(r.o.nodes.calls.getProgramAccounts, n, `${behind} behind`); }
});

/** one look, with requests that are only written down */
const looker = (most = 4) => { const sent: string[][] = []; class R extends Reader { override most = most; protected override async read(keys: readonly PublicKey[]): Promise<never> { sent.push(keys.map((k) => k.toBase58())); throw new Error("not sent"); } } const r = new R({ nodes: new Nodes([{} as Connection], new Time()), pins, log: () => undefined }), z = r as any;
  /** a market with `n` seats; the one read longest ago is the last that was added */ const market = (n: number, state = 1) => { const m = key(), k = m.toBase58(); r.places.set(k, { market: m, relay: key(), authority: key(), cfg: key(), pda: key(), source: null, lp: null }); const l = Array.from({ length: n }, (_, i) => seat(k, {}, 10_000 - i)); for (const x of l) r.rows.set(x.p.key, x); return { k, l, state }; };
  const look = async (near: (x: any) => number) => { sent.length = 0; await z.look(near); const all = new Set(sent.flat()); return { all, read: (l: { p: { key: string } }[]) => l.filter((x) => all.has(x.p.key)).length, owners: (l: { p: { owner: PublicKey } }[]) => l.filter((x) => all.has(x.p.owner.toBase58())).length }; }; return { r, z, sent, market, look }; };

plain("LOOK_ALL when the watched seats fit into the requests of one look, all of them are read, up to the very last place", async () => {
  const a = looker(), x = a.market(300), y = a.market(68), got = await a.look(() => 1); assert.equal(got.read(x.l), 300); assert.equal(got.read(y.l), 68); assert.ok(a.sent.every((q) => q.length < 100));
});
plain("LOOK_TURNS when they do not fit, 368 of 400 are read, those read longest ago first, in requests of less than 100 accounts", async () => {
  const a = looker(), x = a.market(400), got = await a.look(() => 1); assert.equal(got.read(x.l), 368); assert.equal(got.read(x.l.slice(32)), 368); assert.equal(a.sent.length, 4); assert.ok(a.sent.every((q) => q.length < 100), a.sent.map((q) => q.length).join());
});
plain("LOOK_OWNERS a seat that the pool closes takes two places (its owner is read too), another seat only one", async () => {
  const a = looker(), x = a.market(200), got = await a.look(() => 2); assert.equal(got.read(x.l), 184); assert.equal(got.owners(x.l), 184); assert.equal(got.read(x.l.slice(16)), 184); assert.ok(a.sent.every((q) => q.length < 100), a.sent.map((q) => q.length).join());
  const b = looker(), y = b.market(20), plain = await b.look(() => 1); assert.equal(plain.read(y.l), 20); assert.equal(plain.owners(y.l), 0);
});
plain("LOOK_FREE seats that need no watching only fill the free places, those read longest ago first", async () => {
  const a = looker(), x = a.market(200), first = x.l[0].p.key, got = await a.look((r) => (r.p.key === first ? 1 : 0)), rest = x.l.slice(1), n = got.read(rest); assert.equal(a.sent.length, 1); assert.ok(n > 40 && n < 50, `${n}`); assert.equal(got.read(rest.slice(-n)), n); assert.equal(got.read([x.l[0]]), 1);
});
plain("LOOK_GONE the pool of a market in which nobody holds a position any more is dropped", async () => {
  const a = looker(), x = a.market(1); a.r.pools.set("left", { pool: {} as any, slot: 1 }); a.r.pools.set(x.k, { pool: {} as any, slot: 1 }); await a.look(() => 1); assert.deepEqual([...a.r.pools.keys()], [x.k]);
});

/** one real market with a long and a short seat, and what one answer showed of it. Every test gets copies */
let made: Promise<any> | null = null;
const fixture = async () => {
  const f = await (made ??= (async () => { const s = new Sim(1), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, true, 9_000), b = s.sit(p, 1_000, false, 9_000), { r } = reader(s), k = p.l.market.toBase58(); await during(s, r.see(() => 1)); const fed = !!r.pools.get(k)?.pool.feed, x = r.places.get(k)!;
    const keys = [x.market, x.relay, x.cfg, x.source!, x.lp!, a.pfl, b.pfl, a.seat, b.seat]; return { s, p, a, b, r, k, x, fed, slot: s.w.slot, unix: s.w.unix, acct: keys.map((q) => [q.toBase58(), s.w.get(q)!] as const) }; })());
  const { r } = reader(f.s), z = r as any; r.places.set(f.k, { ...f.x }); for (const [k, v] of f.r.rows) r.rows.set(k, { ...v }); z.ref = { slot: f.slot, ms: f.s.t, next: Infinity };
  const of = new Map<string, { data: Buffer; owner: PublicKey } | null>(f.acct.map(([k, v]: any) => [k, { data: Buffer.from(v.data), owner: v.owner }])), ans = { slot: f.slot as number, unix: f.unix as bigint, of }, x: any = r.places.get(f.k), at = (q: PublicKey) => of.get(q.toBase58())!, use = () => { z.use(ans, [f.k]); return r.pools.get(f.k); };
  return { ...f, r, z, ans, of, at, use, x, him: f.a.pfl.toBase58() as string, her: f.b.pfl.toBase58() as string };
};
/** a row that no answer counts: its account is gone */
const ghost = (t: any, market = t.k, size = 5n, gone = true) => { const g = seat(market, { rawBasis: size }); t.r.rows.set(g.p.key, g); if (gone) t.of.set(g.p.key, null); return g.p.key as string; };

test("FIRST_LOOK the first look at a new market already gives its price, and its seats are exactly those with a position in it", T, async () => {
  const t = await fixture(); assert.equal(t.fed, true); ghost(t, key().toBase58(), 5n, false); const closed = seat(t.k, { side: 0, rawBasis: 0n }); t.r.rows.set(closed.p.key, closed); const pool = t.use()!.pool;
  assert.deepEqual(pool.seats.map((s: Seat) => s.p.key).sort(), [t.him, t.her].sort()); assert.equal(pool.lp!.key, t.x.lp.toBase58()); assert.ok(pool.feed);
});
test("WHOLE an answer is complete only when the accounts that it shows cover what the market counts, on each side", T, async () => {
  const ok = async (f: (t: any) => void) => { const t = await fixture(); f(t); return t.z.adds(t.k, t.ans); };
  assert.equal(await ok(() => undefined), true); assert.equal(await ok((t) => t.of.set(t.him, null)), false, "the long one is hidden"); assert.equal(await ok((t) => t.of.set(t.her, null)), false, "the short one is hidden");
  assert.equal(await ok((t) => void ghost(t)), true, "one is gone whom the market does not count: what is shown is exactly enough");
  assert.equal(await ok((t) => { for (const [k, r] of t.r.rows) if (r.p.legs.some((l: any) => l.side === 2)) t.r.rows.delete(k); t.at(t.x.market).data.writeBigUInt64LE(0n, 344); ghost(t); }), true, "each side is held against its own count: here only longs are counted and shown");
  assert.equal(await ok((t) => { ghost(t, key().toBase58(), 10n ** 18n, false); t.of.set(t.him, null); }), false, "a position of another market does not stand in for one of this");
});
test("WHOLE_NONE a market that counts nothing needs no other account; one that counts a single side still does", T, async () => {
  const t = await fixture(), d = t.at(t.x.market).data, set = (name: "rawBasisLong" | "rawBasisShort") => { d.writeBigUInt64LE(0n, name === "rawBasisLong" ? 336 : 344); assert.equal(readMarket(t.k, d)[name], 0n); };
  t.of.set(t.x.relay.toBase58(), null); assert.equal(t.z.adds(t.k, t.ans), false); set("rawBasisShort"); assert.ok(readMarket(t.k, d).rawBasisLong > 0n); assert.equal(t.z.adds(t.k, t.ans), false, "only longs are counted"); set("rawBasisLong"); assert.equal(t.z.adds(t.k, t.ans), true);
});
test("GONE whoever is gone in a complete answer is forgotten with his mark", T, async () => {
  const t = await fixture(), g = ghost(t); t.r.marks.set(g, { state: 1, since: 0n, worst: 0n, slot: 0 }); t.use(); assert.equal(t.r.rows.has(g), false); assert.equal(t.r.marks.has(g), false); assert.ok(t.r.rows.has(t.him));
});
test("NEVER_OLDER a mark and a pool from a newer slot stay; an answer of the same slot replaces them", T, async () => {
  const t = await fixture(), owner = t.a.seat.toBase58(), bytes = (state: number) => { const d = Buffer.alloc(136); d[6] = state; return { data: d, owner: t.s.pins.riskController }; };
  const go = (state: number) => { t.of.set(owner, bytes(state)); t.use(); return t.r.marks.get(t.him)?.state; }; assert.equal(go(1), 1, "a seat of 136 bytes is read"); assert.equal(go(2), 2); t.r.marks.get(t.him)!.slot = t.ans.slot + 1; assert.equal(go(1), 2);
  const old = t.r.pools.get(t.k)!; t.use(); assert.notEqual(t.r.pools.get(t.k), old); old.slot = t.ans.slot + 1; t.r.pools.set(t.k, old); t.use(); assert.equal(t.r.pools.get(t.k), old);
});
test("FOREIGN a portfolio of another program or of another dex, and a market of another program, are not believed", T, async () => {
  const t = await fixture(); t.of.get(t.him)!.owner = key(); const d = t.of.get(t.her)!.data, i = d.indexOf(t.s.pins.dex.toBuffer()); assert.ok(i > 0); key().toBuffer().copy(d, i); t.use(); assert.equal(t.r.rows.has(t.him), false); assert.equal(t.r.rows.has(t.her), false);
  const u = await fixture(); u.at(u.x.market).owner = key(); assert.equal(u.use(), undefined);
});
test("NO_PRICE a relay of another program, a market with another oracle, a halted relay and a paused feed give no price", T, async () => {
  const feed = async (f: (t: any) => void) => { const t = await fixture(); t.use(); f(t); t.ans.slot++; return t.use()!.pool.feed; };
  assert.ok(await feed(() => undefined)); assert.equal(await feed((t) => (t.at(t.x.relay).owner = key())), null); assert.equal(await feed((t) => (t.x.authority = key())), null); assert.equal(await feed((t) => (t.at(t.x.relay).data[7] = 1)), null); assert.equal(await feed((t) => (t.at(t.x.source).data = Buffer.alloc(10))), null);
});
test("PRICE_AGE a price as old as the relay allows is taken, one slot older is not", T, async () => {
  const at = async (less: bigint) => { const t = await fixture(); t.ans.slot += 100; t.z.ref.slot += 100; const age = t.use()!.pool.feed!.age; assert.ok(age > 1n); t.at(t.x.relay).data.writeBigUInt64LE(age - less, 200); return t.use()!.pool.feed; };
  assert.ok(await at(0n)); assert.equal(await at(1n), null);
});
test("PRICE_PYTH a Pyth price is taken up to the relay's age and confidence, both at the limit included", T, async () => {
  const feed = async (age: bigint, conf: bigint) => { const t = await fixture(), r = t.at(t.x.relay).data, d = Buffer.alloc(134); r[5] = 0; r.writeBigUInt64LE(150n, 200); r.writeBigUInt64LE(200n, 208);
    d.writeBigUInt64LE(PRICE_UPDATE_V2_DISC, 0); d[40] = 1; d.writeBigInt64LE(1_000_000n, 73); d.writeBigUInt64LE(conf, 81); d.writeInt32LE(-6, 89); d.writeBigInt64LE(t.ans.unix - age, 93); t.at(t.x.source).data = d; return t.use()!.pool.feed; };
  assert.deepEqual(await feed(150n, 20_000n), { target: 1_000_000n, price: 1_000_000n, age: 150n }); assert.equal(await feed(151n, 0n), null); assert.equal(await feed(5n, 20_001n), null);
});
test("POOL_ACCOUNT the pool is named only by the controller's own account of the right size; without that account no pool is given", T, async () => {
  const other = async (f: (c: { data: Buffer; owner: PublicKey }) => void) => { const t = await fixture(), lp = t.x.lp.toBase58(), c = t.at(t.x.cfg); key().toBuffer().copy(c.data, 104); f(c); const pool = t.use(); return { kept: t.x.lp.toBase58() === lp, pool }; };
  assert.equal((await other(() => undefined)).kept, false); assert.equal((await other((c) => (c.owner = key()))).kept, true); const short = await other((c) => (c.data = c.data.subarray(0, 100))); assert.equal(short.kept, true); assert.ok(short.pool);
  const t = await fixture(); t.of.set(t.x.cfg.toBase58(), null); assert.equal(t.use()!.pool.lp, null);
  const u = await fixture(); u.x.lp = null; u.of.set(u.x.cfg.toBase58(), null); assert.equal(u.use()?.pool.lp, null);
});
test("LIST_TAKES a list updates rows that are not newer, and drops only older rows without a position that it does not show", T, async () => {
  const t = await fixture(), slot = t.slot + 5, listed = () => ({ slot, rows: [t.him, t.her].map((k) => ({ key: k, owner: t.s.pins.percolator, data: t.s.w.get(new PublicKey(k))!.data.subarray(0, 232) })) }); t.z.many = async () => ({ ...listed(), slot: slot + 30 }); t.z.slot = slot; // (it says 30 slots too many: a list counts as no newer than the newest look)
  const flat = { side: 0, rawBasis: 0n }, open = seat(t.k, {}, 1), shut = seat(t.k, flat, 1), young = seat(t.k, flat, slot); for (const x of [open, shut, young]) t.r.rows.set(x.p.key, x); t.r.marks.set(shut.p.key, { state: 1, since: 0n, worst: 0n, slot: 1 });
  t.r.rows.get(t.him)!.slot = slot; t.r.rows.get(t.her)!.slot = slot + 1; const her = t.r.rows.get(t.her)!.p, his = t.r.rows.get(t.him)!.p; await t.z.list();
  assert.notEqual(t.r.rows.get(t.him)!.p, his, "of the same slot: replaced"); assert.equal(t.r.rows.get(t.her)!.p, her, "newer: kept"); assert.ok(t.r.rows.has(open.p.key)); assert.ok(t.r.rows.has(young.p.key)); assert.equal(t.r.rows.has(shut.p.key), false); assert.equal(t.r.marks.has(shut.p.key), false); assert.equal(t.r.slot, slot); assert.equal(t.z.listed, slot);
});
