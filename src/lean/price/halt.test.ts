/**
 * The chain stands for a minute or more and goes on: until somebody trades in them its pools have the prices of before. So for a minute after it goes on nobody gets a price, neither an order nor a robot (nodes.ts, README "After a stop").
 * SOL goes from $150 to $180 while the chain stands, so a token that is priced in SOL goes from $1.00 to $1.20; its pool hears of it `late` slots after the chain goes on.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, type SimOpts } from "./corpus/sim.ts";
import type { Fault } from "./corpus/world.ts";
import { drawn } from "./corpus/stops.ts";
import type { Env, Prices } from "./index.ts";

const AT = 90, OLD = 1, NEW = 1.2, sol: SimOpts["markets"] = [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], usdc: SimOpts["markets"] = [{ id: "A", pools: [{ kind: "cp", depth: 500_000 }] }];
interface O { stop: number; late?: number; slotMs?: number; markets?: SimOpts["markets"]; seed?: number; leap?: number; /** at the stop, at its end */ during?: (sim: Sim) => void; then?: (sim: Sim) => void; /** ours starts again so many seconds after the end (before, when negative), its disk kept */ again?: number; until?: number; devnet?: boolean; /** our clock is so much off */ skew?: (sim: Sim) => number }
/** the chain stands from second AT for `stop` seconds. An order every second; every reading, every price of the robots and the room, in seconds from the end of the stop */
async function scene(o: O) {
  const sim = await Sim.make({ markets: o.markets ?? sol, seed: o.seed ?? 1, slotMs: o.slotMs ?? 400, devnet: o.devnet ?? false }), on = AT + o.stop, until = o.until ?? 130, read: { s: number; px: number; long: number; short: number }[] = [], posts: { s: number; px: number }[] = [], rooms: { s: number; usd: number }[] = [];
  const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; own.make = (env, ...a) => { const e = env as Env, p = make({ ...e, now: () => e.now() + (o.skew?.(sim) ?? 0) }, ...a); p.onReading = (_, r) => { read.push({ s: sim.s - on, px: r.px, long: r.long, short: r.short }); }; return p; };
  try {
    sim.start(); sim.at(AT, () => { sim.chain.pace(0); o.during?.(sim); if (o.late !== undefined) { const p = o.markets === usdc ? sim.m().pools[0]! : sim.solPool; p.set(sim.slot + (o.leap ?? 0) + o.late, { price: p.last.price * NEW }); } });
    sim.at(on, () => { sim.chain.pace(o.slotMs ?? 400, o.leap ?? 0); o.then?.(sim); }); if (o.again !== undefined) sim.at(on + o.again, () => sim.restart());
    const orders: { s: number; px?: number }[] = []; sim.every(1, () => { const x: { s: number; px?: number } = { s: sim.s - on }; orders.push(x); void sim.impl.order("A", "long").then((r) => { if (r) x.px = r.px; }); }, 30.3);
    sim.every(1, () => { void sim.impl.robot("A", null).then((r) => { if (r) posts.push({ s: sim.s - on, px: r.px }); }); rooms.push({ s: sim.s - on, usd: sim.impl.room("A") }); }, 30.6);
    await sim.run(on + until + 11); return { read, posts, rooms, orders, health: JSON.parse(sim.impl.health()) as { nodes: { stood?: boolean }[] } };
  } finally { sim.close(); }
}
type Got = Awaited<ReturnType<typeof scene>>;
const off = (x: number, y: number) => Math.abs(x / y - 1) > 0.001;
/** nobody is served from the end of the stop until 55 s after it (a robot's mean takes some seconds more); by 80 s everybody is, at the new price only */
function quiet(g: Got, px = NEW, back = 80) {
  const soon = g.read.filter((r) => r.s > 0 && r.s < 55), old = g.read.filter((r) => r.s > 0 && (off(r.long, px) || off(r.short, px)));
  assert.equal(old.length, 0, `${old.length} readings after the stop are of before it, the first at ${old[0]?.s.toFixed(1)} s: $${old[0]?.px}`); assert.equal(soon.length, 0, `a reading ${soon[0]?.s.toFixed(1)} s after the stop`);
  const posts = g.posts.filter((r) => r.s > 0.2 && r.s < 55); assert.equal(posts.length, 0, `robots post $${posts[0]?.px} at ${posts[0]?.s.toFixed(1)} s`); assert.ok(!g.posts.some((r) => r.s > 0.2 && off(r.px, px)), "robots post an old price");
  const late = g.orders.filter((x) => x.s > back && x.s < 118); assert.ok(late.length > 20 && late.every((x) => x.px !== undefined), `${late.filter((x) => x.px === undefined).length} of ${late.length} orders have no price from ${back} s on`); assert.ok(g.posts.some((r) => r.s > 55 && r.s < back + 15), "robots have a price again");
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
test("24 drawn stops: a wrong provider, a silent one, refusals, starts of ours and leaps at once: no reading for 55 s after, and prices again", { timeout: 300_000 }, async () => { for (let k = 1; k <= 24; k++) { const x = await drawn(k); assert.deepEqual(x.bad.slice(0, 3), [], `${k}: ${x.what}`); } });
test("the control: with two wrong providers the drawn stops do let the old price through", async () => { for (let k = 1; k <= 4; k++) assert.ok((await drawn(k, true)).bad.length, `${k}`); });
test("mainnet: the room outlives a stop, it does not start from nothing", async () => {
  const g = await scene({ stop: 4_000, until: 330 }), was = g.rooms.filter((r) => r.s < -3_990).at(-1)!.usd, now = g.rooms.at(-1)!.usd; assert.ok(was > 0 && now >= was, `$${was} before, $${now} after`);
});
