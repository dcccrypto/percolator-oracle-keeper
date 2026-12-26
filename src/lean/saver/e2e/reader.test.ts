/** reader.ts: which answers are believed, on states of the real programs */
import assert from "node:assert/strict";
import type { PublicKey } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { Nodes } from "../nodes.js";
import { Reader } from "../reader.js";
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
  const s = new Sim(1), p = await s.market("T0", 50_000); s.sit(p, 1_000, true, 9_000); const { r } = reader(s), look = () => during(s, r.see(() => 1)); await look(); assert.equal(r.stats.lists, 1); await look(); assert.equal(r.stats.lists, 1); const c = s.sit(p, 1_000, true, 9_000); await look(); assert.equal(r.hidden(p.l.market.toBase58()), true, "somebody whom we do not know"); await look(); await s.run(2); assert.ok(r.rows.has(c.pfl.toBase58())); const n = r.stats.lists; await look(); assert.equal(r.hidden(p.l.market.toBase58()), false); await look(); await s.run(2); const m = r.stats.lists; assert.ok(m - n <= 1);
  await s.run(50); await look(); await look(); await s.run(3); assert.equal(r.stats.lists, m); await s.run(20); await look(); await look(); await s.run(3); assert.equal(r.stats.lists, m + 1); assert.equal(r.stats.failed, 0); const q = r as any; assert.ok(q.lookMs > 0);
});
