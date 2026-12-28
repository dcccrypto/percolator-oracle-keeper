/** Closes that owners ask for on the chain (op 15), on the real programs: the helper fills them in time, however many seats and markets there are and whatever strangers ask for; and somebody says it when it does not (#620, #623, #624, #625) */
import assert from "node:assert/strict";
import { missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Lanes } from "../lanes.js";
import { Bench, Outsider } from "../outsider.js";
import { Sim, seeded, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 };
const stage = async (seed: number, markets: number) => { const s = new Sim(seed), l: Pool[] = []; s.slotMs = [240, 240]; for (let i = 0; i < markets; i++) l.push(await s.market(`T${i}`, 50_000)); return { s, l, w: s.w }; };
const many = (s: Sim, l: Pool[], n: number, usd: number) => Array.from({ length: n }, (_, i) => s.sit(l[i % l.length], usd, i % (2 * l.length) < l.length, 9_000)), long = (s: Sim, x: Seat) => Number(s.w.P(x.pfl).legs[0].side) === 1;
const ask = (s: Sim, x: Seat, o: { qty?: bigint; worst?: bigint } = {}) => s.w.send([...(s.w.get(x.seat)!.data[6] === 1 ? [ord.dropClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey })] : []), ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: o.qty ?? ord.ALL, ...(o.worst ? { worst: o.worst } : {}) })], [x.kp]).ok;
const run = (s: Sim, perMin: number, h: Habit = {}) => { s.saver([s.node()], { perMin: 240 }); return s.saver([s.node(h)], { perMin, as: Helper }); };
/** they ask one after the other for a close of all that they have, at any price; gives back after how many slots each was filled (152: it ran out) */
const each = async (s: Sim, l: readonly Seat[], pause = 40) => { const dice = seeded(9), took: number[] = []; for (const x of l) { await s.run(5 + Math.floor(dice() * pause)); assert.ok(ask(s, x)); const n = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : n); } return took.sort((a, b) => a - b); };
/** a stranger who asks with each of these seats again as soon as that wish is over */
const again = (s: Sim, l: readonly Seat[], o: (x: Seat) => { qty?: bigint; worst?: bigint }) => { const at = new Map<Seat, number>(), n = { asks: 0 }; s.each.push((slot) => { if (slot % 5 === 0) for (const x of l) if (s.open(x) && (s.w.get(x.seat)!.data[6] === 0 || slot - (at.get(x) ?? -1e9) > 151) && ask(s, x, o(x))) { at.set(x, slot); n.asks++; } }); return n; };
const eyes = (s: Sim, h: Habit = {}) => { const o = new Lanes<Outsider>({ nodes: [s.node(h)], clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), b = new Bench(() => o.is, () => s.t); void o.run(new AbortController().signal); return b; };
const closes = (k: { facts(): Record<string, any> }) => k.facts().closes as { filled: number; ranOut: number; listed: boolean } | undefined, lists = (n: { n: number }, no = false): Habit => ({ also: (m, a) => { if (m === "getProgramAccounts" && JSON.stringify(a[1].filters).includes('"offset":6')) { n.n++; if (no) throw new Error("400 this filter is not allowed"); } return undefined; } });

test("WISH_SEATS 400 seats, 120 requests a minute: whoever asks is filled in time, and it costs no more requests than before (#620)", T, async (c) => {
  const { s, l } = await stage(22, 8), all = many(s, l, 400, 60), n = { n: 0 }, k = run(s, 120, lists(n)); await s.run(200); const from = s.t, asked = k.asked; n.n = 0; const took = await each(s, all.filter((_, i) => i % 41 === 0)), min = (s.t - from) / 60_000;
  c.diagnostic(`filled after ${took.join(" ")} slots, ${((k.asked - asked) / min).toFixed(0)} requests a minute, ${(n.n / min).toFixed(1)} of them lists of wishes`); assert.equal(took.length, 10); assert.ok(took.at(-1)! <= 100, `${took}`); assert.ok((k.asked - asked) / min <= 126); assert.ok(n.n / min <= 6.5); assert.equal(closes(k)?.ranOut, 0); assert.ok(s.fullest().part <= 0.5, JSON.stringify(s.fullest()));
});
test("WISH_FLOOD a stranger has 700 seats with next to nothing in all markets, 60 requests a minute: the others are filled in time (#620)", T, async (c) => {
  const { s, l } = await stage(23, 4), us = many(s, l, 60, 60); many(s, l, 700, 3); run(s, 60); await s.run(200); const took = await each(s, us.slice(0, 8)); c.diagnostic(`${took}`); assert.ok(took.at(-1)! <= 110, `${took}`);
});
test("WISH_UNITS a stranger asks with 40 seats for one unit each, again and again, 60 requests a minute: whoever wants out gets out (#623)", T, async (c) => {
  const { s, l } = await stage(31, 1), his = many(s, l, 40, 100), us = many(s, l, 10, 100), k = run(s, 60); await s.run(100); const n = again(s, his, () => ({ qty: 1n })); await s.run(200); const took = await each(s, us, 1);
  c.diagnostic(`filled after ${took.join(" ")} slots, beside ${n.asks} asks of his; ${JSON.stringify(closes(k))}`); assert.ok(took.at(-1)! <= 110, `${took}`); assert.equal(his.filter((x) => s.open(x)).length, 40);
});
test("WISH_PARTS the same with 40 seats of $400 that ask for $20 each: a small one who closes all is not behind them, nor is a large one who closes a part", T, async (c) => {
  const { s, l } = await stage(32, 1), his = many(s, l, 40, 400), us = many(s, l, 6, 10), big = s.sit(l[0], 1_000, true, 9_000), k = run(s, 60); await s.run(100); again(s, his, () => ({ qty: 20n * U })); await s.run(200); const took = await each(s, us, 1), had = s.w.P(big.pfl).legs[0].rawBasis; assert.ok(ask(s, big, { qty: 500n * U })); const n = await s.run(152, () => s.w.P(big.pfl).legs[0].rawBasis < had);
  c.diagnostic(`filled after ${took.join(" ")} slots, the large one after ${n}; ${JSON.stringify(closes(k))}`); assert.ok(took.at(-1)! <= 110, `${took}`); assert.ok(n <= 110);
});
test("WISH_HOLLOW a stranger asks with 200 seats at a price that never comes: nobody is behind him", T, async (c) => {
  const { s, l } = await stage(24, 4), his = many(s, l, 200, 60), us = many(s, l, 8, 60), k = run(s, 60); await s.run(100); again(s, his, (x) => ({ qty: 1n, worst: long(s, x) ? 50n * U : 1n })); await s.run(200); const took = await each(s, us); c.diagnostic(`${took}`); assert.ok(took.at(-1)! <= 110, `${took}`); assert.equal(closes(k)?.ranOut, 0, "a wish at a price that is not there is not counted");
});
test("WISH_ONCE sixty owners in four markets ask at once, 120 requests a minute: all are filled, six of them in one transaction", T, async (c) => {
  const { s, l } = await stage(25, 4), all = many(s, l, 60, 100), k = run(s, 120); await s.run(100); for (const x of all) assert.ok(ask(s, x)); const n = await s.run(150, () => !all.some((x) => s.open(x))), most = Math.max(...s.w.landed.map((x) => x.ops.filter((o) => o === "risk_controller:16").length)); c.diagnostic(`all after ${n} slots, at most ${most} in one transaction, fullest ${JSON.stringify(s.fullest())}, ${JSON.stringify(k.sends)}`); assert.ok(!all.some((x) => s.open(x))); assert.ok(n <= 110); assert.equal(most, 6); assert.ok(s.fullest().part <= 0.5); await s.run(120, () => closes(k)?.filled === 60); assert.equal(closes(k)?.filled, 60); assert.equal(s.w.conserved(), 0n);
});
test("WISH_MANY many owners in many markets ask in the same moment, with nobody attacking: never fewer are filled than when each close had a transaction of its own; the health file counts them all", { ...T, timeout: 900_000 }, async (c) => {
  const go = async (seed: number, perMin: number, n: number, markets: number) => { const { s, l } = await stage(seed, markets), all = many(s, l, n, 60), k = run(s, perMin); await s.run(200); const from = s.t, asked = k.asked; for (const x of all) assert.ok(ask(s, x)); await s.run(152); const open = all.filter((x) => s.open(x)).length, rate = ((k.asked - asked) * 60_000) / (s.t - from); await s.run(260); c.diagnostic(`${n} in ${markets} markets, ${perMin} requests a minute: ${n - open} filled, ${rate.toFixed(0)} requests a minute meanwhile, ${JSON.stringify(closes(k))}`); assert.deepEqual([closes(k)?.filled, closes(k)?.ranOut], [n - open, open]); assert.equal(s.w.conserved(), 0n); assert.ok(rate <= perMin * 1.5, `${rate}`); return n - open; };
  assert.equal(await go(51, 120, 40, 30), 40); assert.equal(await go(54, 60, 16, 15), 16); assert.equal(await go(55, 60, 50, 8), 50); assert.ok((await go(61, 60, 50, 25)) >= 48); assert.ok((await go(62, 60, 40, 40)) >= 32);
});
test("WISH_DRY the pushers have no price for one market, and 40 owners there ask again and again: the owners in the other markets are filled as if nobody asked there; and those there once it has a price", T, async (c) => {
  const { s, l } = await stage(51, 4), dry = many(s, l.slice(0, 1), 40, 101), us = many(s, l.slice(1), 10, 100); run(s, 60); await s.run(150); (l[0].l.feed as PushFeed).live = false; await s.run(80); const on = { is: true }, at = new Map<Seat, number>(); s.each.push((slot) => { if (on.is && slot % 5 === 0) for (const x of dry) if (slot - (at.get(x) ?? -1e9) > 151 && ask(s, x)) at.set(x, slot); }); await s.run(20);
  const took = await each(s, us, 1); assert.equal(dry.filter((x) => s.open(x)).length, 40); on.is = false; await s.run(160); (l[0].l.feed as PushFeed).live = true; for (const x of dry.slice(0, 10)) assert.ok(ask(s, x)); const n = await s.run(152, () => !dry.slice(0, 10).some((x) => s.open(x))); c.diagnostic(`filled after ${took.join(" ")} slots; those of the first market after ${n}`); assert.ok(took.at(-1)! <= 110, `${took}`); assert.ok(n < 152);
});
test("WISH_BACK nobody can fill him when he asks, and later somebody can: the pushers come back 112 slots after he asked, or his worst price is there for 30 slots only", T, async (c) => {
  const go = async (price: boolean, seed: number) => { const { s, l: [p] } = await stage(seed, 1), us = many(s, [p], 6, 100).filter((x) => long(s, x)), more = Array.from({ length: 5 }, () => s.sit(p, 100, true, 9_000)), f = p.l.feed as PushFeed, took: number[] = []; run(s, 120); await s.run(110);
    for (const x of [...us, ...more].slice(0, 6)) { if (price) { f.live = false; await s.run(70 + Math.floor(s.dice() * 30)); } else { s.price(p, 0.985); await s.run(60 + Math.floor(s.dice() * 30)); } assert.ok(ask(s, x, price ? {} : { worst: 992_000n })); await s.run(price ? 112 : 60); if (price) f.live = true; else s.price(p, 1); const n = await s.run(price ? 40 : 30, () => !s.open(x)); took.push(s.open(x) ? 152 : n); if (!price) s.price(p, 0.985); f.live = true; await s.run(50); }
    c.diagnostic(`${price ? "price back" : "worst price there"}, seed ${seed}: filled so many slots after it ${took.join(" ")}`); return took.filter((n) => n < 152).length; };
  assert.equal(await go(true, 85), 6); assert.equal(await go(true, 86), 6); assert.ok((await go(false, 82)) + (await go(false, 83)) >= 11);
});
test("WISH_FLOW one owner after the other asks for minutes, 25 a minute in 40 markets, 60 requests a minute: not fewer are filled than when each round did it all", { ...T, timeout: 900_000 }, async (c) => {
  const { s, l } = await stage(71, 40), all = many(s, l, 120, 100), k = run(s, 60); await s.run(250); const from = s.t, asked = k.asked; for (const x of all) { assert.ok(ask(s, x)); await s.run(10); } await s.run(152, () => !all.some((x) => s.open(x)));
  const n = all.filter((x) => !s.open(x)).length, rate = ((k.asked - asked) * 60_000) / (s.t - from); c.diagnostic(`${n} of 120 filled, ${rate.toFixed(0)} requests a minute, ${JSON.stringify(k.sends)}`); assert.ok(n >= 117, `${n}`); assert.ok(rate <= 68, `${rate}`);
});
test("WISH_BETWEEN 48 owners ask for a price that the pushers have and the mark does not yet: nobody in the other markets is behind them", T, async (c) => {
  const { s, l } = await stage(22, 8), his = Array.from({ length: 48 }, (_, i) => s.sit(l[i % 2], 100, true, 9_000)), us = many(s, l.slice(2), 12, 60); run(s, 60); await s.run(200); for (const p of l.slice(0, 2)) s.price(p, 1.3); await s.run(4); for (const x of his) assert.ok(ask(s, x, { worst: 1_285_000n })); await s.run(8);
  const took: number[] = [], at = new Map<Seat, number>(); s.each.push((slot) => { for (const [x, t] of at) if (!s.open(x)) { took.push(slot - t); at.delete(x); } }); for (const x of us) { assert.ok(ask(s, x)); at.set(x, s.w.slot); await s.run(8); } await s.run(152); c.diagnostic(`filled after ${took.join(" ")} slots, ${his.filter((x) => s.open(x)).length} of his are open`); assert.equal(took.length, 12); assert.ok(Math.max(...took) <= 110, `${took}`);
});
test("WISH_EMPTY 400 markets that were launched and that nobody trades, 60 requests a minute: closes do not wait for them, nor does the first price of a new one, and each has its turn (#624)", T, async (c) => {
  const { s, l, w } = await stage(33, 1), us = many(s, l, 10, 300), feeds = [1, 2, 3].map((i) => w.pushFeed(`F${i}`, U)), other = Array.from({ length: 400 }, (_, i) => w.launchUser(feeds[i % 3])); run(s, 60); let up = false; s.each.push((slot) => { if (slot % 60) return; up = !up; for (const f of feeds) w.post(f as PushFeed, up ? 1_004_000n : U); }); await s.run(900);
  const took = await each(s, us), young = w.launchUser(feeds[0]), n = await s.run(400, () => w.M(young.market).markPrice > 0n), none = other.filter((x) => w.M(x.market).markPrice === 0n).length; c.diagnostic(`filled after ${took.join(" ")} slots; a new one has its first price after ${n}; ${none} have none`); assert.ok(took.at(-1)! <= 115, `${took}`); assert.ok(n <= 150, `${n}`); assert.equal(none, 0);
});
test("WISH_NEW somebody opens a position and asks for its close in the next slot", T, async (c) => {
  const { s, l } = await stage(26, 2); many(s, l, 20, 60); run(s, 60); await s.run(203); const took: number[] = []; for (let i = 0; i < 5; i++) { const x = s.sit(l[i % 2], 80, true, 9_000); await s.run(1); assert.ok(ask(s, x)); const n = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : n); await s.run(17); } c.diagnostic(`${took}`); assert.ok(Math.max(...took) <= 100, `${took}`);
});
test("WISH_LISTS a node whose lists leave out half of the seats every second time; and one that refuses the list of the wishes: then the seats are read in turns with their owners", T, async (c) => {
  { const { s, l } = await stage(22, 4), all = many(s, l, 120, 60); run(s, 120, { short: 0.5 }); await s.run(200); const took = await each(s, all.slice(0, 8)); c.diagnostic(`half of them left out: ${took}`); assert.ok(took.at(-1)! < 152, `${took}`); }
  { const n = { n: 0 }, { s, l } = await stage(27, 2), all = many(s, l, 60, 60), k = run(s, 120, lists(n, true)); await s.run(200); const took = await each(s, all.slice(0, 8)); c.diagnostic(`refused ${n.n} times: ${took}`); assert.ok(n.n > 10); assert.equal(closes(k)?.listed, false); assert.ok(took.at(-1)! < 152, `${took}`); }
});
test("WISH_ALARM nobody fills what owners ask for: the outsider says so, and stops once it is long ago; not of what no helper has to fill (#625)", T, async (c) => {
  const { s, l, w } = await stage(21, 2), [a, b, d, e] = [500, 500, 500, 500].map((usd, i) => s.sit(l[0], usd, i % 2 === 0, 9_000)), dry = s.sit(l[1], 500, true, 9_000); s.saver([s.node()], { perMin: 240 }); const o = eyes(s); await s.run(400);
  // for next to nothing, at a price of his own, and one while the pushers have no price: 0 (the last market says that itself)
  ask(s, b, { qty: 1n }); ask(s, d, { worst: long(s, d) ? 9n * U : 1n }); await s.run(400); assert.deepEqual(o.verdict(), { code: 0, reasons: [] }); ask(s, a); const n = await s.run(400, () => o.verdict().code === 1), v = o.verdict(); c.diagnostic(`after ${n} slots: ${v.reasons.join("; ")}`); assert.equal(v.code, 1); assert.equal(v.reasons.length, 1); assert.match(v.reasons[0], /^1 close\(s\) that owners asked for on the chain ran out unfilled/); assert.ok(n > 150 && n <= 260, `${n}`);
  (l[1].l.feed as PushFeed).live = false; await s.run(150); ask(s, dry); await s.run(300); assert.ok(o.verdict().reasons.some((x) => /^1 close/.test(x)), o.verdict().reasons.join()); (l[1].l.feed as PushFeed).live = true; await s.run(1_300, () => o.verdict().code === 0); await s.run(200); assert.deepEqual(o.verdict(), { code: 0, reasons: [] }); void e; void w;
});
test("WISH_COUNT the helper's own health file counts what it filled and what ran out", T, async (c) => {
  const { s, l } = await stage(28, 1), us = many(s, l, 8, 300); let no = false; const k = run(s, 60, { also: (m) => { if (no && m === "sendTransaction") throw new Error("503"); return undefined; } }), o = eyes(s); await s.run(200); await each(s, us.slice(0, 3)); await s.run(60); assert.deepEqual(closes(k), { filled: 3, ranOut: 0, listed: true }); assert.equal(o.verdict().code, 0);
  no = true; for (const x of us.slice(3, 5)) ask(s, x); await s.run(300); c.diagnostic(JSON.stringify([closes(k), o.verdict()])); assert.deepEqual(closes(k), { filled: 3, ranOut: 2, listed: true }); assert.match(o.verdict().reasons.join(), /^2 close/); assert.ok(s.lines.some((x) => /RAN OUT/.test(x))); no = false; ask(s, us[3]); await s.run(150, () => !s.open(us[3])); await s.run(60); assert.deepEqual(closes(k), { filled: 4, ranOut: 2, listed: true });
});
