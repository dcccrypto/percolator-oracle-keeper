/**
 * The chain stands for a minute or more and goes on: until somebody trades in them its pools have the prices of before. So for a minute after it goes on nobody gets a price, neither an order nor a robot (nodes.ts, README "After a stop").
 * SOL goes from $150 to $180 while the chain stands, so a token that is priced in SOL goes from $1.00 to $1.20; its pool hears of it `late` slots after the chain goes on.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { countsFrom, examples } from "../../../scripts/halt-figures.ts";
import { Sim, type SimOpts } from "./corpus/sim.ts";
import type { Fault } from "./corpus/world.ts";
import { drawn } from "./corpus/stops.ts";
import { again, at, behind, drawnWays, goesOn, stuck, two, who, X, type Chain, type Says } from "./corpus/ways.ts";
import type { Env, Prices } from "./index.ts";
import { Node, type Memory } from "./nodes.ts";

const AT = 90, OLD = 1, NEW = 1.2, sol: SimOpts["markets"] = [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], usdc: SimOpts["markets"] = [{ id: "A", pools: [{ kind: "cp", depth: 500_000 }] }];
interface O { stop: number; late?: number; slotMs?: number; markets?: SimOpts["markets"]; seed?: number; leap?: number; /** from the first second on, at the stop, at its end */ before?: (sim: Sim) => void; during?: (sim: Sim) => void; then?: (sim: Sim) => void; /** ours starts again so many seconds after the end (before, when negative), its disk kept */ again?: number; until?: number; devnet?: boolean; /** our clock is so much off */ skew?: (sim: Sim) => number; /** as the price robots run: no room */ robots?: boolean; /** ours does not run from so many seconds after the beginning of the stop until so many after its end */ away?: [from: number, to: number]; /** the disk is empty when ours starts again */ empty?: boolean }
/** the chain stands from second AT for `stop` seconds. An order every second; every reading, every price of the robots and the room, in seconds from the end of the stop */
async function scene(o: O) {
  const sim = await Sim.make({ markets: o.markets ?? sol, seed: o.seed ?? 1, slotMs: o.slotMs ?? 400, devnet: o.devnet ?? false }), on = AT + o.stop, until = o.until ?? 130, read: { s: number; px: number; long: number; short: number }[] = [], posts: { s: number; px: number }[] = [], rooms: { s: number; usd: number }[] = [];
  const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; own.make = (env, ...a) => { const e = env as Env, p = make({ ...e, now: () => e.now() + (o.skew?.(sim) ?? 0) }, ...a); p.onReading = (_, r) => { read.push({ s: sim.s - on, px: r.px, long: r.long, short: r.short }); }; return p; };
  if (o.robots) (sim.cfg as { rooms?: boolean }).rooms = false;
  try {
    sim.start(); if (o.away) { sim.at(AT + o.away[0], () => sim.impl.stop()); sim.at(on + o.away[1], () => sim.restart(o.empty && "all")); } o.before?.(sim); sim.at(AT, () => { sim.chain.pace(0); o.during?.(sim); if (o.late !== undefined) { const p = o.markets === usdc ? sim.m().pools[0]! : sim.solPool; p.set(sim.slot + (o.leap ?? 0) + o.late, { price: p.last.price * NEW }); } });
    sim.at(on, () => { sim.chain.pace(o.slotMs ?? 400, o.leap ?? 0); o.then?.(sim); }); if (o.again !== undefined) sim.at(on + o.again, () => sim.restart(o.empty && "all"));
    const orders: { s: number; px?: number }[] = []; sim.every(1, () => { const x: { s: number; px?: number } = { s: sim.s - on }; orders.push(x); void sim.impl.order("A", "long").then((r) => { if (r) x.px = r.px; }); }, 30.3);
    sim.every(1, () => { void sim.impl.robot("A", null).then((r) => { if (r) posts.push({ s: sim.s - on, px: r.px }); }); /* a robot posts it for a feed that never had a price */ const l = (sim.impl as unknown as Prices).last("A"); if (l && (sim.clock.t - l.at) < 30_000) posts.push({ s: sim.s - on, px: l.px }); rooms.push({ s: sim.s - on, usd: sim.impl.room("A") }); }, 30.6);
    await sim.run(on + until + 11); return { read, posts, rooms, orders, until, health: JSON.parse(sim.impl.health()) as { nodes: { stood?: boolean }[] } };
  } finally { sim.close(); }
}
type Got = Awaited<ReturnType<typeof scene>>;
const off = (x: number, y: number) => Math.abs(x / y - 1) > 0.001;
/** nobody is served from the end of the stop until 55 s after it (a robot's mean takes some seconds more); by 80 s everybody is, at the new price only */
function quiet(g: Got, px = NEW, back = 80) {
  const soon = g.read.filter((r) => r.s > 0 && r.s < 55), old = g.read.filter((r) => r.s > 0 && (off(r.long, px) || off(r.short, px)));
  assert.equal(old.length, 0, `${old.length} readings after the stop are of before it, the first at ${old[0]?.s.toFixed(1)} s: $${old[0]?.px}`); assert.equal(soon.length, 0, `a reading ${soon[0]?.s.toFixed(1)} s after the stop`);
  const posts = g.posts.filter((r) => r.s > 0.2 && r.s < 55); assert.equal(posts.length, 0, `robots post $${posts[0]?.px} at ${posts[0]?.s.toFixed(1)} s`); assert.ok(!g.posts.some((r) => r.s > 0.2 && off(r.px, px)), "robots post an old price");
  const late = g.orders.filter((x) => x.s > back && x.s < g.until - 12); assert.ok(late.length > 20 && late.every((x) => x.px !== undefined), `${late.filter((x) => x.px === undefined).length} of ${late.length} orders have no price from ${back} s on`); assert.ok(g.posts.some((r) => r.s > 55 && r.s < back + 15), "robots have a price again");
}
/** without this rule, too: everybody has a price */
const served = (g: Got, from: number, to: number, share = 1) => { const all = g.orders.filter((x) => x.s >= from && x.s <= to), got = all.filter((x) => x.px !== undefined); assert.ok(all.length > 5 && got.length >= share * all.length, `${all.length - got.length} of ${all.length} orders have no price`); };
const fault = (i: number, f: Fault) => (sim: Sim) => { sim.world.providers[i]!.fault = f; };

for (const late of [5, 10, 40, 100]) test(`the chain stood for 10 minutes, the pool of SOL hears of its price ${late} slots after: nobody has the old one`, async () => quiet(await scene({ stop: 600, late })));
test("the same after 25 minutes, and with a pool against USDC", async () => { quiet(await scene({ stop: 1_500, late: 20 })); quiet(await scene({ stop: 600, late: 20, markets: usdc })); });
for (const slotMs of [220, 600]) test(`the same with slots of ${slotMs} ms`, async () => quiet(await scene({ stop: 600, late: 20, slotMs })));
for (const again of [-300, -10, -1, 1, 3, 20, 50]) test(`ours is started ${Math.abs(again)} s ${again < 0 ? "before" : "after"} the chain goes on, its disk kept`, async () => quiet(await scene({ stop: 600, late: 20, again })));
for (const i of [0, 1, 2]) {
  // it names slots as if nothing had happened, with the state of before
  test(`provider ${i + 1} alone says that the chain goes on: nobody has the old price`, async () => {
    const lie = (sim: Sim) => { const t0 = sim.clock.t, p = sim.world.providers[i]!; sim.every(0.4, () => { p.fault = { claim: Math.floor((sim.clock.t - t0) / 400) }; }, 0, AT + 600); }; quiet(await scene({ stop: 600, late: 20, during: lie, then: fault(i, { lag: 0 }) }));
  });
  test(`provider ${i + 1} is away from the stop on, or stays at the old state after it: the two others are enough`, async () => { quiet(await scene({ stop: 600, late: 20, during: fault(i, { hang: true }) })); quiet(await scene({ stop: 600, late: 20, then: (sim) => fault(i, { frozen: sim.slot })(sim) })); });
  test(`no stop, provider ${i + 1} alone stands for five minutes: the others go on, everybody has a price`, async () => { const g = await scene({ stop: 0.001, until: 330, then: (sim) => { fault(i, { frozen: sim.slot })(sim); sim.at(AT + 300, () => fault(i, {})(sim)); } }); served(g, -30, 325); assert.equal(g.health.nodes.filter((n) => n.stood).length, 1, "and the health text says whose words do not count"); });
}
for (const stop of [5, 30, 45]) test(`a stop of ${stop} s: nobody waits longer than before`, async () => { for (const slotMs of [220, 400, 600]) { const g = await scene({ stop, slotMs, until: 60 }); served(g, 0.5, 55); } });

// what brought down the longer rule of #651 (councils rw-feedhalt-1229-r1, -r2, -1230-r3)
for (const leap of [21, 200, 1_500]) test(`the slot number leaps by ${leap}, at the end of the stop or 2 s after it`, async () => { quiet(await scene({ stop: 600, late: 20, leap })); quiet(await scene({ stop: 600, late: 20, then: (sim) => sim.at(AT + 602, () => sim.chain.pace(400, leap)) })); });
test("the nodes were started again in the stop and show its last slots once more, 1,450 back, 4 a second, until 20 s before its end", async () => {
  quiet(await scene({ stop: 1_800, late: 20, during: (sim) => { const t = AT + 1_800 - 20 - 1_450 / 4; sim.every(0.25, () => { const lag = Math.max(0, 1_450 - Math.floor((sim.s - t) * 4)); for (const i of [0, 1, 2]) fault(i, { lag })(sim); }, t, AT + 1_795); }, then: (sim) => { for (const i of [0, 1, 2]) fault(i, {})(sim); } }));
});
test("the chain goes on in pieces, 1 s going and 25 s standing, for four minutes: no price while it does, and it is back after", async () => {
  const g = await scene({ stop: 300, until: 380, then: (sim) => { for (let k = 0; k < 10; k++) { sim.at(AT + 300 + 26 * k + 1, () => sim.chain.pace(0)); sim.at(AT + 300 + 26 * (k + 1), () => sim.chain.pace(400)); } } });
  assert.equal(g.read.filter((r) => r.s > 0 && r.s < 260 + 50).length, 0); served(g, 260 + 80, 370);
});
test("no stop, but the newest slot of two providers moves only every 3 or 4 s: everybody has a price, as before", async () => {
  for (const [slotMs, step] of [[220, 3], [400, 4]] as const) { const g = await scene({ stop: 0.001, slotMs, until: 200, then: (sim) => sim.every(step, () => { for (const i of [0, 2]) fault(i, { frozen: sim.slot })(sim); }, AT) }); served(g, 5, 190, 0.95); }
});
for (const slotMs of [900, 2_000]) test(`a slow chain, ${slotMs} ms a slot: robots have a price as before`, async () => { const g = await scene({ stop: 0.001, slotMs, until: 200 }); assert.ok(g.posts.filter((r) => r.s > 0 && r.s < 195).length > 180, `${g.posts.filter((r) => r.s > 0).length}`); });
test("our own clock jumps an hour on, or a minute back: prices are back within 80 s", async () => { for (const by of [3_600_000, -60_000]) served(await scene({ stop: 0.001, skew: (sim) => (sim.s > AT ? by : 0) }), 80, 118); });
test("ours was away for the whole stop and starts 5 s after it, or provider 1 and 2 were: one wait, not two, and nobody has the old price", async () => {
  quiet(await scene({ stop: 600, late: 20, during: (sim) => { for (const p of sim.world.providers) p.fault = { hang: true }; }, then: (sim) => sim.at(AT + 605, () => { for (const p of sim.world.providers) p.fault = {}; }) }), NEW, 85);
  quiet(await scene({ stop: 600, late: 20, during: (sim) => { for (const i of [0, 1]) fault(i, { hang: true })(sim); }, then: (sim) => sim.at(AT + 605, () => { for (const i of [0, 1]) fault(i, {})(sim); }) }), NEW, 85);
});
/** places `who` are started again in the stop: from `gone` on no answer, then `back` old slots, 4 a second, done at second `done` */
const climbs = (sim: Sim, who: number[], back: number, done: number, gone?: number) => { for (const i of who) { if (gone !== undefined) sim.at(gone, () => fault(i, { hang: true })(sim)); for (let k = 0; k <= back; k++) sim.at(done - (back - k) / 4, () => fault(i, back > k ? { lag: back - k } : {})(sim)); } };
for (const back of [120, 1_450]) test(`places 1 and 3 were 60 slots behind and caught up; in a stop of 1,000 s their nodes start again and climb ${back} old slots, done 20 s before its end: nobody has the old price`, async () => {
  quiet(await scene({ stop: 1_000, late: 20, before: (sim) => { for (const i of [0, 2]) { sim.at(10, () => fault(i, { lag: 60 })(sim)); sim.at(70, () => fault(i, {})(sim)); } }, during: (sim) => climbs(sim, [0, 2], back, AT + 980) }));
});
for (const back of [200, 1_450]) test(`a stop of an hour: places 1 and 3 are away for most of it and climb ${back} old slots, done 38 s before its end: nobody has the old price, in the stop or after it`, async () => {
  const g = await scene({ stop: 3_600, late: 20, during: (sim) => climbs(sim, [0, 2], back, AT + 3_562, AT + 600) }); quiet(g); assert.equal(g.read.filter((r) => r.s > -3_400 && r.s <= 0).length, 0, "nor in the stop");
});
test("places 1 and 3 are away since before the stop, so they climb slots that they never named: nobody has the old price", async () => quiet(await scene({ stop: 600, late: 20, before: (sim) => climbs(sim, [0, 2], 1_450, AT + 580, 12) })));
test("ours starts with an empty disk in the stop while places 1 and 3 climb old slots: nobody has the old price", async () => quiet(await scene({ stop: 600, late: 20, again: -300, empty: true, during: (sim) => climbs(sim, [0, 2], 1_450, AT + 580) })));

// every way in which a slot can move, without prices (corpus/ways.ts): two who count make a price
const nobody = (got: Map<number, number>, from: number, to: number) => { const x = [...got].find(([s, m]) => s >= from && s < to && two(m)); assert.equal(x, undefined, `two count at second ${x?.[0]}`); };
const price = (got: Map<number, number>, from: number, to = Infinity, all = false) => { const x = [...got].find(([s, m]) => s >= from && s < to && (all ? m !== 7 : !two(m))); assert.equal(x, undefined, `who counts at second ${x?.[0]}: ${x?.[1]}`); };
/** [who it is, how its slot moves in a stop of `c`, how long after the end it is done] */
const MOVES: [string, (c: Chain) => Says, number?][] = [
  ...[40, 200, 1_450].map((n): [string, (c: Chain) => Says] => [`is started again when the stop is 10 s old and climbs ${n} old slots`, (c) => again(at(c), 10, c.stop - 30 - n / 4, n)]),
  ["was 60 behind and caught up, then the same", (c) => again(behind(at(c), 60, -350, -250), 10, c.stop - 30 - 1_450 / 4, 1_450)],
  ["climbs 1,450 old slots and is not done before a minute and a half after the end", (c) => again(at(c), 10, c.stop + 80 - 1_450 / 4, 1_450), 90],
  ["is away since before the stop and climbs 1,450 slots", (c) => again(at(c), -200, c.stop + 180 - 1_450 / 4, 1_450)],
  ["the same, and is not done before a minute and a half after the end", (c) => again(at(c), -200, c.stop + 290 - 1_450 / 4, 1_450), 90],
  ["stands since before the stop and climbs the rest in it", (c) => stuck(at(c), -200, c.stop + 180 - 200_000 / c.ms / 4)],
  ["is 1,450 behind all the time and catches up in the stop", (c) => (s) => at(c)(s) - Math.max(0, 1_450 - Math.max(0, Math.floor((s - c.stop + 20) * 4 + 1_450)))],
];
for (const [what, move, late = 0] of MOVES) for (const stop of [600, 1_800, 3_600]) test(`a stop of ${stop} s; places 1 and 3, or one place beside a wrong one: ${what}`, () => {
  for (const ms of [220, 400, 600]) { const c = { stop, ms }, real = at(c), m = move(c); for (const says of [[m, real, m], [m, goesOn(c), real], [real, m, goesOn(c)]] as [Says, Says, Says][]) { const got = who(says, { to: stop + late + 160 }); nobody(got, 80, stop + 55); price(got, stop + late + 85); } }
});
test("the chain leapt by 200, and in a stop ten minutes later places 1 and 3 name one old slot, or climb 1,450: nobody counts before a minute after the stop", () => {
  for (const ms of [220, 400, 600]) { const c = { stop: 600, ms }, real = behind(at(c), 200, -400, -300), one: Says = (s) => real(s)! - (s >= 450 && s < 453 ? 40 : 0); for (const m of [one, again(real, 10, 200, 1_450)]) { const got = who([m, real, m], { to: 760 }); nobody(got, 80, 655); price(got, 685); } }
});
test("all three are started again in the stop, for one of them it began before it: nobody counts before a minute after the stop", () => {
  for (const stop of [600, 3_600]) { const c = { stop, ms: 400 }, m = again(at(c), 10, stop - 30 - 1_450 / 4, 1_450); for (const b of [m, again(at(c), -200, stop + 180 - 1_450 / 4, 1_450)]) for (const says of [[m, m, b], [b, m, m]] as [Says, Says, Says][]) { const got = who(says, { to: stop + 160 }); nobody(got, 80, stop + 55); price(got, stop + 85); } }
});
for (const back of [100, 1_000, 5_000, 20_000]) test(`the chain goes on ${back} slots before the newest one: two count a minute after it has passed that one, however long it takes, and not before`, () => {
  const c = { stop: 600, ms: 400, back }, real = at(c), got = who([real, real, real], { to: 600 + 0.4 * back + 200 }); nobody(got, 80, 600 + 0.4 * back + 55); price(got, 600 + 0.4 * back + 85);
});
test("the chain went back 5,000 slots, by hand: ours starts with an empty disk 100 s after it goes on, and two count a minute later", () => { const c = { stop: 600, ms: 400, back: 5_000 }, real = at(c), got = who([real, real, real], { to: 900, start: 700, empty: true }); nobody(got, 80, 755); price(got, 775); });
test("no stop: one names slots far too high, once or twice in a row, for 20 s or for five minutes, and is right again: all three count all the time", () => {
  const c = { stop: 0, ms: 400 }, real = at(c); for (const n of [300, 5_000, 50_000_000]) for (const long of [20, 300]) for (const i of [0, 1, 2]) { const says: [Says, Says, Says] = [real, real, real]; says[i] = behind(real, -n, 0, long); price(who(says, { to: 700 }), -300, Infinity, true); says[i] = behind(behind(real, -n, 0, long), -2 * n, long, 2 * long); price(who(says, { to: 1_000 }), -300, Infinity, true); }
});
test("no stop: places 1 and 3 name slots far too high together and are right again: all three count all the time", () => { const c = { stop: 0, ms: 400 }, real = at(c); for (const n of [300, 5_000, 50_000_000]) for (const long of [20, 300]) { const m = behind(real, -n, 0, long); price(who([m, real, m], { to: 700 }), -300, Infinity, true); } });
test("no stop: one names the same slot again and again, far too high or its last: the two others count all the time, also when ours has started with an empty disk", () => {
  const c = { stop: 0, ms: 400 }, real = at(c); for (const n of [0, 60, 5_000, 50_000_000]) for (const i of [0, 1, 2]) { const says: [Says, Says, Says] = [real, real, real]; says[i] = (s) => (s < 0 ? real(s) : X + n); price(who(says, { to: 900 }), -300); }
  for (const i of [0, 1, 2]) { const says: [Says, Says, Says] = [real, real, real]; says[i] = (s) => (s < 0 ? real(s) : X + 50_000_000); price(who(says, { to: 900, start: 100, empty: true }), 175); }
});
test("one goes on alone through the stop, another one falls silent when it is 10 s old: from its second minute on nobody has a price", () => { const c = { stop: 600, ms: 400 }, real = at(c), gone: Says = (s) => (s < 10 ? real(s) : null); for (const says of [[goesOn(c), gone, real], [real, goesOn(c), gone], [gone, real, goesOn(c)]] as [Says, Says, Says][]) nobody(who(says, { to: 660 }), 63, 655); });
test("ours starts with an empty disk in the stop, and one names slots that go on: the two others have a word a minute after its end", () => { const c = { stop: 1_800, ms: 400 }, real = at(c); for (const lie of [goesOn(c), goesOn(c, 100_000), goesOn(c, -1_450)]) for (const start of [100, 1_000, 1_700]) { const got = who([lie, real, real], { to: 1_960, start, empty: true }); nobody(got, start, 1_855); price(got, 1_885); } });
test("ours starts with an empty disk 45 s before the end while one names slots that go on and one climbs old ones, the right one is asked once in 15 s: nobody has a price before a minute after the stop", () => {
  const c = { stop: 600, ms: 400 }, real = at(c), m = again(real, 290, 10, 1_450); for (const says of [[goesOn(c), m, real], [m, goesOn(c, 100_000), real]] as [Says, Says, Says][]) nobody(who(says, { to: 655, ask: [2, 3, 15], start: 555, empty: true }), 555, 655);
});
test("ours starts again in the second half minute of the stop, its disk kept, while one names slots far ahead and one climbs slots that are new to it: nobody has a price from the stop's 80th second on", () => { for (const start of [35, 49, 55]) for (const ms of [220, 400]) { const c = { stop: 180, ms }, real = at(c); for (const ask of [[2, 3, 2], [3, 2, 3]] as [number, number, number][]) nobody(who([goesOn(c, 100_000), real, again(real, -200, 1, 1_450)], { to: 235, start, ask }), 80, 235); } });
test("one that is heard once in 20 s names now a slot that goes on and now the one of before the stop: it holds nobody, two have a word a minute after the end", () => { for (const [every, ms] of [[40, 400], [70, 400], [130, 400], [90, 700]] as const) for (const i of [0, 1, 2]) { const c = { stop: 600, ms }, real = at(c); const says: [Says, Says, Says] = [real, real, real], ask: [number, number, number] = [2, 3, 2]; ask[i] = 20; says[i] = (s) => (s < 0 || s % every < 20 ? goesOn(c)(s) : X); const got = who(says, { to: 900, ask }); nobody(got, 80, 655); price(got, 685); } });
test("the chain leapt by 200, and in a stop five minutes later places 1 and 3, away since before it, climb slots that are new to them: the one that stands holds them, nobody counts before a minute after the stop", () => {
  for (const ms of [220, 400, 600]) { const c = { stop: 600, ms }, real = behind(at(c), 200, -400, -300), m = again(real, -200, 580 - 1_450 / 4 + 200, 1_450), got = who([m, real, m], { to: 760 }); nobody(got, 80, 655); price(got, 685); }
});
test("one is 1,450 behind all the time and goes on in the stop, one is started again when it is 10 s old, the right one is asked once in 14 s and seen to stand after 69 s: from the stop's 62nd second on nobody has a price", () => {
  const c = { stop: 300, ms: 400 }, real = at(c), low = behind(goesOn(c), 1_450, -1_000, 1e9), m = again(real, 10, 1, 1_450); for (const says of [[m, low, real], [low, m, real]] as [Says, Says, Says][]) nobody(who(says, { from: -394, to: 355, ask: [2, 3, 14] }), 62, 355);
});
test("places 1 and 3, away since before the stop, are back when it is 5 s old and climb slots that are new to them: from its 63rd second on nobody has a price", () => { const c = { stop: 600, ms: 400 }, real = at(c), m = again(real, -200, 205, 480), got = who([m, real, m], { to: 760 }); nobody(got, 63, 655); price(got, 685); });
test("ours starts again 5 s after the stop, its disk kept, while places 1 and 3 climb slots that are new to them until 200 s after it: nobody has a price before a minute after they have passed the newest one of before", () => { const c = { stop: 600, ms: 400 }, real = at(c), m = again(real, -200, 637, 1_450), got = who([m, real, m], { to: 900, start: 605 }); nobody(got, 80, 770); price(got, 800); });
test("no stop: one is silent for 15 minutes, one names slots 3,000 too high for 20 s then and is right again: there is a price all the time", () => { const c = { stop: 0, ms: 400 }, real = at(c), gone: Says = (s) => (s < 0 ? real(s) : null), high = behind(real, -3_000, 900, 920); for (const says of [[high, real, gone], [gone, high, real], [real, gone, high]] as [Says, Says, Says][]) price(who(says, { to: 1_300 }), -300); });
// what stays open, so that the texts say no more than is so (README "After a stop", "not covered")
test("open: two climb slots that are new to them while the third is silent: both count in the stop", () => { const c = { stop: 1_800, ms: 400 }, m = again(at(c), -200, 700, 1_450); assert.ok([...who([m, (s) => (s < -200 ? at(c)(s) : null), m], { to: 1_000 })].some(([s, x]) => s > 600 && two(x))); });
test("open: no right one is heard that still names the newest slot: place 1 climbs slots that it had named, place 3 some that are new to it, place 2 is silent or goes on alone: both count in the stop; with place 2 right nobody does", () => {
  const c = { stop: 1_800, ms: 400 }, real = at(c), own = again(real, 10, 700, 1_450), late: Says = (s) => real(s)! - Math.max(0, 1_450 - Math.max(0, s - 600)), run = (p2: Says) => who([own, p2, late], { to: 1_990 }); for (const p2 of [((s) => (s < -200 ? real(s) : null)) as Says, goesOn(c)]) assert.ok([...run(p2)].some(([s, m]) => s > 700 && s < 1_100 && two(m))); nobody(run(real), 80, 1_855);
});
test("open: the chain leapt by 200 when places 1 and 3 had been away for over a minute, so nobody has confirmed the slot of the right one: they climb slots that are new to them, and both count in the stop", () => { const c = { stop: 1_800, ms: 400 }, real = behind(at(c), 200, -400, -100), m = again(real, -200, 700, 1_450); assert.ok([...who([m, real, m], { to: 1_000 })].some(([s, x]) => s > 600 && two(x))); });
test("open: one goes on alone through a stop of ten minutes and then stands: the others wait until the chain has passed its number, ten minutes, and count then", () => { const c = { stop: 600, ms: 400 }, real = at(c), lie: Says = (s) => goesOn(c)(Math.min(s, 600)), got = who([real, lie, real], { to: 1_400 }); nobody(got, 80, 655); assert.ok([...got].some(([s, x]) => s > 700 && s < 1_200 && !two(x))); price(got, 1_275); });
test("open: no stop; one is silent for 15 minutes, then names a slot 3,000 ahead that a chain could have by then, and repeats it: the others wait until the chain has passed it, 20 minutes, and count then", () => { const c = { stop: 0, ms: 400 }, real = at(c), lie: Says = (s) => (s < 0 ? real(s) : s < 900 ? null : X + 2_250 + 3_000), got = who([real, lie, real], { to: 2_300 }); price(got, -300, 900); assert.ok([...got].some(([s, x]) => s > 1_000 && s < 2_000 && !two(x))); price(got, 2_100 + 75); });
test("600 drawn ways of three slots at once around a stop: never two who count from its 80th second to 55 s after it, and two again when all are done", { timeout: 300_000 }, () => { const bad: string[] = []; for (let k = 1; k <= 600; k++) { const x = drawnWays(k); if (x.bad.length) bad.push(`${k}: ${x.bad.join(", ")}: ${x.what}`); } assert.deepEqual(bad.slice(0, 8), [], `${bad.length} of 600`); });
/** one provider alone, asked once in 2 s: `slot(s)` is what it names at second s; who does not count, second by second */
async function alone(slot: (s: number) => number, to: number, clock: (s: number) => number = (s) => s, /** null: none at all */ memory?: Memory | null): Promise<{ stood: boolean[]; memory: Memory }> {
  let s = 0; const T0 = 1_800_000_000_000 + clock(0) * 1_000, knows: Memory = { seen: [[T0, slot(0)]], heardAt: T0, wentAt: T0, stoodAt: null, stands: false }, n = new Node("node 1", { now: () => 1_800_000_000_000 + clock(s) * 1_000, sleep: () => new Promise(() => {}), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async () => Response.json({ result: slot(s) })) as unknown as typeof fetch }, { url: "https://p1/" }), stood: boolean[] = [];
  if (memory !== null) n.recall(JSON.parse(JSON.stringify(memory ?? knows))); for (; s <= to; s += 2) { await n.slot(); stood.push(n.stood); } return { stood, memory: n.memory };
}
const line = (s: number) => 400_000_000 + Math.floor(s / 0.4);
test("no stop: a provider names slots that are far too high for 20 s, or for five minutes, and is right again, now and then some slots behind: it counts all the time", async () => {
  for (const claim of [300, 5_000, 50_000_000]) for (const long of [20, 300]) { const { stood } = await alone((s) => line(s) - (s % 6 ? 0 : 6) + (s > 100 && s <= 100 + long ? claim : 0), 700); assert.equal(stood.filter(Boolean).length, 0, `${claim} too high for ${long} s: it does not count for ${2 * stood.filter(Boolean).length} s`); }
  const { stood } = await alone((s) => (s > 100 && s <= 300 ? 450_000_000 : line(s)), 700); assert.ok(!stood.slice(190).some(Boolean), "one number for 200 s, then right again: a minute later it counts");
});
test("our clock is set back by five minutes in a stop while a node climbs slots that it had named: it has no word before it has passed the newest one", async () => {
  const { stood } = await alone((s) => (s < 150 ? line(Math.min(s, 100)) : line(100) - Math.max(0, 1_450 - 4 * (s - 150))), 500, (s) => (s < 160 ? s : s - 300)); assert.ok(stood.slice(85).every(Boolean), `it counts at second ${2 * (85 + stood.slice(85).indexOf(false))}`);
});
test("no stop: a provider names slots that are 50 million too high, then 5,000, and is right again: it counts all the time", async () => {
  const { stood } = await alone((s) => line(s) + (s <= 100 || s > 140 ? 0 : s <= 120 ? 50_000_000 : 5_000), 500); assert.equal(stood.filter(Boolean).length, 0);
});
test("ours starts again while a provider names slots that are too high: it is not held to them", async () => { const { memory } = await alone((s) => line(s) + (s > 100 ? 5_000 : 0), 120), { stood } = await alone((s) => line(s + 122), 300, (s) => s + 122, memory); assert.equal(stood.filter(Boolean).length, 0); });
test("one wrong number in the stop, and what stood still stands: it counts a minute after the chain goes on, not before", async () => {
  const { stood } = await alone((s) => (s === 400 ? 450_000_000 : s < 100 ? line(s) : s < 700 ? line(100) : line(s - 600)), 900); assert.ok(stood.slice(85, 378).every(Boolean), `it counts at ${2 * (85 + stood.slice(85, 378).findIndex((x) => !x))} s`); assert.ok(!stood.slice(388).some(Boolean));
});
test("no stop, our clock is set back by 2.5 s: a provider counts all the time, whenever that comes", async () => { for (const at of [100, 102]) { const { stood } = await alone(line, 300, (s) => (s < at ? s : s - 2.5)); assert.equal(stood.filter(Boolean).length, 0, `at ${at} s`); } });
test("our clock is set back by an hour, and later the chain stands: it is noticed all the same", async () => { const { stood } = await alone((s) => (s < 300 ? line(s) : line(300)), 420, (s) => (s < 100 ? s : s - 3_600)); assert.equal(stood.slice(0, 50).filter(Boolean).length, 0); assert.ok(stood.slice(50, 80).every(Boolean), "how long it was is not known, so it is as after a stop"); assert.equal(stood.slice(83, 150).filter(Boolean).length, 0); assert.ok(stood.at(-1)); });
test("nothing is remembered, or what is not of this form: nobody can say whether the chain has just stood, so it counts after a minute, once", async () => {
  for (const bad of [null, 1, {}, { seen: 1 }, { seen: [[1, "x"]] }, { seen: [[9e15, 5]] }, { seen: [], before: 3, stoodAt: "x", stands: 1 }, { seen: [], heardAt: 9e15, wentAt: "x" }]) { const { stood } = await alone(line, 200, undefined, bad as unknown as Memory); assert.ok(stood.slice(0, 30).every(Boolean), JSON.stringify(bad)); assert.equal(stood.slice(32).filter(Boolean).length, 0, JSON.stringify(bad)); }
});
test("a leap of the chain, and a quarter of an hour later one wrong number in a stop: the stop is noticed when it is a minute old", async () => {
  const at = (s: number) => line(s) + (s >= 100 ? 200 : 0), { stood } = await alone((s) => (s === 1_130 ? at(s) + 5_000 : s < 1_100 ? at(s) : s < 1_300 ? at(1_100) : at(s - 200)), 1_500);
  assert.equal(stood.slice(0, 550).filter(Boolean).length, 0); assert.ok(stood.slice(583, 678).every(Boolean), `it counts at ${2 * (583 + stood.slice(583, 678).findIndex((x) => !x))} s`); assert.equal(stood.slice(688).filter(Boolean).length, 0);
});
// ours starts again: the robots, which keep no room, and the orders feed; in the stop, after it, or not there for a while around it
for (const robots of [true, false]) for (const stop of [65, 100, 180, 600]) test(`${robots ? "a robot" : "the orders feed"}, a stop of ${stop} s: ours starts again in it or after it, at any moment`, async () => {
  for (const again of [5 - stop, -50, -31, -10, 5, 30]) quiet(await scene({ stop, late: 20, again, robots }));
  for (const from of [-29, 0, 30]) for (const to of [-10, 5]) quiet(await scene({ stop, late: 20, away: [from, to], robots, until: 150 }), NEW, 90);
});
for (const robots of [true, false]) test(`${robots ? "a robot" : "the orders feed"} starts with an empty disk, in the stop or after it: a minute from its start on nobody has a price, then everybody`, async () => {
  for (const again of [-30, -2, 1, 5, 20]) { const g = await scene({ stop: 600, late: 20, again, robots, empty: true, until: 160 }); quiet(g, NEW, Math.max(80, again + 80)); assert.equal(g.read.filter((r) => r.s > again && r.s < again + 60).length, 0); }
});
for (const robots of [true, false]) test(`no stop, ${robots ? "a robot" : "the orders feed"} is not there for up to 30 s: everybody has a price at once. For 90 s: after a minute`, async () => {
  for (const gone of [1, 10, 30]) served(await scene({ stop: 0.001, away: [5, 5 + gone], until: 5 + gone + 60, robots }), 5 + gone + 12, 5 + gone + 58);
  const g = await scene({ stop: 0.001, away: [5, 95], until: 220, robots }); assert.equal(g.read.filter((r) => r.s > 95 && r.s < 155).length, 0); served(g, 95 + 80, 218);
});
test("a provider that was silent since long before the stop is back at its end, while another one says that nothing happened: nobody has the old price", async () => {
  for (const [liar, silent] of [[0, 1], [1, 2], [2, 0]] as const) for (const long of [200, 40]) {
    const during = (sim: Sim) => { const t0 = sim.clock.t, p = sim.world.providers[liar]!; sim.every(0.4, () => { p.fault = { claim: Math.floor((sim.clock.t - t0) / 400) }; }, 0, AT + long); };
    quiet(await scene({ stop: long + 60, late: 20, during: (sim) => { during(sim); }, then: (sim) => { fault(liar, { lag: 0 })(sim); sim.at(AT + long + 63, () => fault(silent, {})(sim)); }, before: (sim) => sim.at(20, () => fault(silent, { hang: true })(sim)), until: 160 }), NEW, 95);
  }
});
for (const stop of [62, 66, 70, 75, 82, 90]) test(`a stop of ${stop} s, nobody starts again: the robots' mean of just before it was noticed is not posted after it`, async () => { for (const seed of [1, 2]) quiet(await scene({ stop, late: 20, seed })); });
test("nobody answers for more than a minute, so nobody can say whether the chain stands: the last reading is not given any more", async () => {
  const sim = await Sim.make({ markets: [{ id: "A", pools: [{ kind: "cp" }] }], seed: 3 }), last: [number, boolean][] = []; sim.at(40, () => { for (const p of sim.world.providers) p.fault = { hang: true }; }); sim.every(1, () => last.push([sim.s, !!(sim.impl as unknown as Prices).last("A")]), 30);
  try { sim.start(); await sim.run(160); } finally { sim.close(); }
  assert.ok(last.filter(([s]) => s < 90).every(([, x]) => x)); assert.ok(last.filter(([s]) => s > 101).every(([, x]) => !x));
});
test("our clock is set back by five minutes in the stop: nobody has the old price", async () => quiet(await scene({ stop: 600, late: 20, skew: (sim) => (sim.s > AT + 300 ? -300_000 : 0) })));
test("no stop, our clock is set back by a second: nobody waits", async () => { for (const at of [0.2, 1.3, 2.4]) served(await scene({ stop: 0.001, until: 60, skew: (sim) => (sim.s > AT + at ? -1_000 : 0) }), 8, 55); });
test("no stop, no orders for ten minutes: the third one is asked for its slot now and then, so when the first one fails it counts at once", async () => {
  for (const second of [undefined, 0.3]) { const sim = await Sim.make({ markets: usdc!, seed: 3 }); if (second) sim.cfg.providers[1]!.callsPerSecond = second; try { sim.start(); sim.robot("A", 2); let was = 0; sim.at(300, () => { was = sim.world.providers[2]!.calls; }); sim.at(600, () => { const n = sim.world.providers[2]!.calls - was; assert.ok(n >= 19 && n <= 40 || second, `${n} calls in five minutes`); fault(0, { hang: true })(sim); }); await sim.run(700); sim.checkRobot("A", { from: 40 }); } finally { sim.close(); } }
});
test("mainnet: the room does not rise while the chain stands", async () => {
  const g = await scene({ stop: 1_800, until: 200 }), at = (s: number) => g.rooms.filter((r) => r.s <= s).at(-1)!.usd; assert.ok(at(-1_600) > 0); assert.equal(at(-2), at(-1_600)); assert.ok(at(195) > at(-2), "and goes on after it");
});
test("24 drawn stops: a wrong provider, a silent one, refusals, starts of ours and leaps at once: no reading for 55 s after, and prices again", { timeout: 300_000 }, async () => { for (let k = 1; k <= 24; k++) { const x = await drawn(k); assert.deepEqual(x.bad.slice(0, 3), [], `${k}: ${x.what}`); } });
test("the control: with two wrong providers the drawn stops do let the old price through", async () => { let n = 0; for (let k = 1; k <= 16; k++) if ((await drawn(k, true)).bad.some((x) => x.startsWith("a reading"))) n++; assert.ok(n >= 6, `${n} of 16`); });
test("mainnet: the room outlives a stop, it does not start from nothing", async () => {
  const g = await scene({ stop: 4_000, until: 330 }), was = g.rooms.filter((r) => r.s < -3_990).at(-1)!.usd, now = g.rooms.at(-1)!.usd; assert.ok(was > 0 && now >= was, `$${was} before, $${now} after`);
});
test("a stop of 28 s does not count and one of a minute does, whenever it begins, at 220 ms to 2 s a slot, asked every 3 s or every 15 s", () => { for (const ask of [3, 15]) for (const ms of [220, 400, 600, 1_000, 1_500, 2_000]) { const [can, does] = countsFrom(ask, ms); assert.ok(can > 28 && does < 60, `asked every ${ask} s, ${ms} ms a slot: from ${can} s, always from ${does} s`); } });
test("scripts/halt-examples.md is what scripts/halt-figures.ts prints, whole", () => assert.equal(readFileSync(new URL("../../../scripts/halt-examples.md", import.meta.url), "utf8"), examples()));
