/** who is served when there is more urgent work than transactions (schedule.ts): thousands of random crowds, no program */
import test from "node:test";
import assert from "node:assert/strict";
import { schedule, type Job } from "./schedule.js";
import { costOf } from "./pack.js";
const rnd = (seed: number) => { let x = (seed * 2_654_435_761) >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; }; };
interface J extends Job { id: number } const sum = (l: readonly J[]) => l.reduce((s, x) => s + x.weight, 0), cost = (l: readonly J[]) => l.reduce((s, x) => s + x.cost, 0);
/** can all of these be served, each before his time is over (less 8 slots until it lands)? */
const fits = (l: readonly J[], room: number, slots: number) => { let used = 0; return [...l].sort((a, b) => a.left - b.left).every((x) => (used += x.cost) <= room * (Math.floor(Math.max(0, x.left - 8) / slots) + 1) + 1e-9); };
const crowd = (r: () => number, n: number, costs = [1 / 16]): J[] => Array.from({ length: n }, (_, id) => ({ id, weight: 1 + Math.floor(r() ** 4 * 1e6), left: Math.floor(r() * 170), cost: costs[Math.floor(r() * costs.length)] }));

test("3,000 random crowds: nobody is lost from the list; who is in can be served in time together with all others who are; when there is room for all nobody is late, and all who are not in come behind nobody who could wait", () => {
  const r = rnd(5); for (let i = 0; i < 3_000; i++) {
    const n = 1 + Math.floor(r() * 80), room = 1 + Math.floor(r() * 4), slots = 2 + Math.floor(r() * 12), l = crowd(r, n, [1 / 24, 1 / 16, 1 / 5, 1 / 4, 1]), { order, late, must } = schedule(l, room, slots); assert.deepEqual(order.map((x) => x.id).sort((a, b) => a - b), l.map((x) => x.id)); const inn = order.filter((x) => !late.includes(x)); assert.ok(fits(inn, room, slots)); if (fits(l, room, slots)) assert.equal(late.length, 0);
    assert.ok(must >= 0 && must <= cost(inn) + 1e-9); if (late.length) { const before = order.slice(0, order.indexOf(late[0])); assert.ok(cost(before) <= must + 1, "those who can wait stand behind those who are late"); }
  }
});
test("with places for not all, as much is saved as by the best choice of all 2^n when everybody needs the same share, and never less than half of it when they do not", () => {
  const r = rnd(9); let worst = 1; for (let i = 0; i < 600; i++) for (const same of [true, false]) {
    const n = 2 + Math.floor(r() * 9), l = crowd(r, n, same ? [1 / 2] : [1 / 16, 1 / 5, 1 / 2, 1]).map((x) => ({ ...x, left: Math.floor(r() * 40) })), room = 1, slots = 8, { late } = schedule(l, room, slots), got = sum(l.filter((x) => !late.includes(x))); let best = 0; for (let m = 0; m < 1 << n; m++) { const s = l.filter((_, k) => m & (1 << k)), w = sum(s); if (w > best && fits(s, room, slots)) best = w; }
    if (same) assert.ok(Math.abs(got - best) < 1e-6, `${got} ${best} ${JSON.stringify(l)}`); else { worst = Math.min(worst, best ? got / best : 1); assert.ok(got >= best / 2, `${got} of ${best}`); }
  } assert.ok(worst > 0.5);
});
test("little time left stands in front of much (independent read, F2): one with $100,000 and 20 slots beside 320 with $1,000 is in, and in front; one who is broke is served in this very round", () => {
  const small = (n: number, weight = 100, left = 160): J[] => Array.from({ length: n }, (_, id) => ({ id: id + 1, weight, left, cost: 1 / 16 })), first = (l: readonly J[], room: number) => { const { order } = schedule(l, room, 8); let c = 0; return order.filter((x) => (c += x.cost) <= room + 1e-9).map((x) => x.id); };
  assert.ok(first([{ id: 0, weight: 10_000, left: 20, cost: 1 / 16 }, ...small(320)], 2).includes(0)); assert.ok(first([{ id: 0, weight: 10_000, left: 0, cost: 1 / 24 }, ...small(480)], 2).includes(0));
  const { late } = schedule([...small(320, 300), ...small(160, 100).map((x) => ({ ...x, id: x.id + 1_000 }))], 2, 8); assert.equal(late.length, 0, "480 in 20 rounds of 32 each");
});
test("crumbs: 1,000 accounts with $10 at the very edge do not delay a large trader, and those who would be alone in a transaction count what they use", () => {
  const dust: J[] = Array.from({ length: 1_000 }, (_, id) => ({ id: id + 1, weight: 1, left: 1, cost: 1 / 16 })), he = (left: number): J => ({ id: 0, weight: 3_600, left, cost: 1 / 16 }); assert.ok(schedule([he(60), ...dust], 1, 8).order.findIndex((x) => x.id === 0) < 16, "in this round");
  let left = 160; for (; schedule([he(left), ...dust], 1, 8).order.slice(0, 16).every((x) => x.id !== 0); left -= 8); assert.ok(left >= 72, `served with ${left} slots left`);
  const alone: J[] = Array.from({ length: 6 }, (_, id) => ({ id: id + 1_000, weight: 130, left: 10, cost: 1 })), honest: J[] = Array.from({ length: 16 }, (_, id) => ({ id, weight: 100, left: 12, cost: 1 / 16 })), { order: o } = schedule([...alone, ...honest], 1, 8); assert.ok(o.slice(0, 16).every((x) => x.id < 1_000), "sixteen with $100 are worth more than one with $130");
  const two = schedule([{ id: 0, weight: 300, left: 30, cost: 1 }, { id: 1, weight: 100, left: 5, cost: 1 }], 1, 8).order.map((x) => x.id); assert.deepEqual(two, [1, 0], "three times as large, but he has time for another try");
});
test("5,000 in trouble are put in order in less than 100 ms", () => { const l = crowd(rnd(3), 5_000), t = process.cpuUsage(); schedule(l, 20, 3); const u = process.cpuUsage(t), ms = (u.user + u.system) / 1_000; /* (processor time: other work on the machine does not count) */ assert.ok(ms < 100, `${ms} ms`); });
test("the share of a transaction is what was measured on real ones: 16 with one market, 13 with two, 9 with four, 5 with eight; 5 whole traders with three markets that all fall; 24 closings", () => {
  for (const [markets, takes, n] of [[1, 1, 16], [2, 1, 13], [4, 1, 9], [8, 1, 5], [3, 3, 5]] as const) assert.equal(Math.floor(1 / costOf("take", markets, takes)), n, `${markets} ${takes}`); assert.equal(Math.floor(1 / costOf("close", 1)), 24); assert.equal(Math.floor(1 / costOf("close", 8)), 15);
});
test("when there is time for all, those whom waiting costs most come first, and whoever has waited long before them; whoever is running out of time is before both", () => {
  const j = (id: number, rank: number, left = 160) => ({ id, weight: 100, left, cost: 1 / 16, rank }), l = [j(1, 5), j(2, 50), j(3, Infinity), j(4, 1, 20), j(5, 0.1, 159)]; assert.deepEqual(schedule(l, 1, 5).order.map((x) => x.id), [4, 3, 2, 1, 5]);
});
