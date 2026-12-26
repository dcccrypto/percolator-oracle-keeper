/**
 * One provider is wrong while the settings that really run hold the others back (limits of calls, ten accounts a call, one refusal of ten): the scenes in which silence was once taken for consent. The chain is that of corpus/.
 * The ten launch markets in their own groups of pools, every pool with another price in EVERY slot.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { one, Sim, two, type MarketSpec, type OrderRec } from "./corpus/sim.ts";
import type { Fault } from "./corpus/world.ts";
import type { Prices, Reading } from "./index.ts";
import { strike } from "./strike.ts";

/** as they run (README): the third is publicnode, or one with a key */
const RUNS = { robots: { second: 0.3, third: 0.3 }, feed: { second: 0.6, third: 0.9 } }, cp = { kind: "cp" as const }, cl = { kind: "cl" as const }, sol = true;
const TEN: MarketSpec[] = [{ id: "PENGU", sol, pools: [cl, cp] }, { id: "Fartcoin", sol, pools: [cp] }, { id: "WIF", sol, pools: [cp] }, { id: "BIRB", pools: [cl] }, { id: "jellyjelly", sol, pools: [cp] }, { id: "USELESS", sol, pools: [cp] }, { id: "ZEC", sol, pools: [cl, cl] }, { id: "RAY", sol, pools: [cp, cp] }, { id: "CLAUDIA", sol, pools: [cp] }, { id: "AgenC", sol, pools: [cp] }];
/** out of the reach of [lo, hi], in bp */
const off = (x: number, t: { lo: number; hi: number }) => 1e4 * Math.max(0, 1 - x / t.lo, x / t.hi - 1);
/** what an order server does with the feed (percolator-lean#100): the first reading whose `at` is after the order came fills it */
const serve = (sim: Sim, use: (o: { slot: number; m: string }, r: Reading) => void) => { const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make, waits: { at: number; slot: number; m: string }[] = []; let p!: Prices; own.make = (...a) => { p = make(...a); p.onReading = (m, r) => { for (const o of waits.splice(0)) if (o.m === m && r.at > o.at) use(o, r); else waits.push(o); }; return p; }; return (m: string) => { waits.push({ at: sim.clock.t, slot: sim.slot, m }); p.want(m); }; };
/** the honest free ones refuse one call of ten, each by itself */
const refusals = (sim: Sim, free: number[]) => { const w = sim.world as { fetch: typeof fetch }, real = w.fetch, P = sim.world.providers; w.fetch = (async (u: string, o: RequestInit) => { const i = P.findIndex((p) => String(u).startsWith(new URL(p.url).origin)); if (free.includes(i) && !Object.keys(P[i]!.fault).length && sim.random() < 0.1) { await sim.clock.sleep(60); return new Response("no", { status: 429 }); } return real(u, o); }) as typeof fetch; };

test("A: what holds whichever provider is struck out lies within what the right ones have said, whatever the wrong one says and whoever is silent", () => {
  let x = 7; const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647, says = (n: number, mid: number, wide: number) => Array.from({ length: Math.floor(rnd() * (n + 1)) }, () => mid * (1 + wide * (rnd() - 0.5))); let found = 0;
  for (let i = 0; i < 50_000; i++) { const liar = Math.floor(rnd() * 3), said = [0, 1, 2].map((k) => (k === liar ? says(4, 1 + 0.1 * (rnd() - 0.5), rnd() < 0.5 ? 0.002 : 0.2) : says(3, 1, 0.01))), right = said.filter((_, k) => k !== liar).flat(), s = strike(said); if (!s || s.lo > s.hi) continue; found++; assert.ok(right.length && s.lo >= Math.min(...right) && s.hi <= Math.max(...right), JSON.stringify([said, s])); }
  assert.ok(found > 10_000, `${found}`); for (const [said, s] of [[[[1], [1], []], [1, 1]], [[[1], [], []], undefined], [[[1, 1, 1], [], []], undefined], [[[1], [9], [2]], [2, 2]], [[[1], [1.0001], []], [1.0001, 1]], [[[1, 3], [2, 4], []], [2, 3]]] as const) assert.deepEqual(strike(said), s && { lo: s[0], hi: s[1] });
});

/** [what provider i does, what is still asked for: at most so many of a hundred robot prices and orders missing with a key at the third] */
const FAULTS: Record<string, Fault> = { "is well": {}, "says 1.9 % more": { lie: (s, p) => (p.o.name.startsWith("SOL") ? s : { ...s, price: s.price * 1.019 }) }, "says 0.18 % more": { lie: (s, p) => (p.o.name.startsWith("SOL") ? s : { ...s, price: s.price * 1.0018 }) }, "is 40 slots late": { lag: 40 }, "hangs": { hang: true } };
const RUN = [["B", "robots", false], ["C", "feed", false], ["D", "feed", true]] as const;
for (const [part, who, key] of RUN) for (const [what, fault] of Object.entries(FAULTS)) for (const bad of what === "is well" ? [0] : what.startsWith("says 0.18") ? [0] : [0, 1]) test(`${part}: ten launch markets, ${who} with ${key ? "a key at the third" : "publicnode as the third"}; provider ${bad + 1} ${what}: no price that the pools did not have, and no more calls than agreed`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: TEN, seed: 5 + bad }), P = sim.world.providers, set = sim.cfg.providers; set[1]!.callsPerSecond = RUNS[who].second; if (!key) { P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = RUNS[who].third; } (sim.cfg as { rooms?: boolean }).rooms = false;
  refusals(sim, key ? [1] : [1, 2]); let served = 0, worst = 0, early = 0; const order = serve(sim, (o, r) => { const t = sim.truth(o.m, o.slot, sim.slot); served++; worst = Math.max(worst, off(r.long, t), off(r.short, t)); if (r.long < r.short || r.px > r.long || r.px < r.short) early++; });
  try {
    const g = () => Math.sqrt(-2 * Math.log(1 - sim.random())) * Math.cos(2 * Math.PI * sim.random()), px = new Map(TEN.map((m) => [m.id, 1])); let done = sim.slot;
    sim.every(0.1, () => { while (done < sim.slot + 2) { done++; for (const m of TEN) { const x = px.get(m.id)! * (1 + 0.0005 * g()); px.set(m.id, x); for (const p of sim.m(m.id).pools) p.set(done, { price: (x * (1 + 0.0001 * g())) / (m.sol ? 150 : 1) }); } } }, 0);
    sim.at(15, () => { P[bad]!.fault = fault; }); sim.start(); for (const m of TEN) sim.robot(m.id, 2); if (who === "feed") { let n = 0; sim.every(2, () => { const m = TEN[Math.floor(sim.random() * 10)]!.id; if (n++ % 2) order(m); else sim.order(m, n % 4 ? "short" : "long"); }, 20.35, 88); }
    await sim.run(100); const late = sim.robotRecs.filter((r) => r.t > 45), rs = late.filter((r) => r.res), os = sim.orderRecs.filter((r) => r.res), none = (all: { res: unknown }[]) => (100 * all.filter((r) => !r.res).length) / Math.max(1, all.length);
    for (const r of rs) assert.ok(off(r.res!.px, sim.truth(r.m, sim.slotAt(r.t - 25), r.retSlot)) < 0.01, `robot ${r.m} at ${r.t}: ${r.res!.px}`); for (const r of os) assert.ok(off(r.res!.px, sim.truth(r.m, r.arrSlot, r.retSlot)) < 0.01, `order ${r.m} at ${r.t}: ${r.res!.px}`); assert.ok(worst < 0.01, `served ${worst} bp off`); assert.equal(early, 0, "short <= px <= long");
    if (what === "is well" || key) { assert.ok(none(late) <= 5, `${none(late)} % of the robots' prices are missing`); if (who === "feed") { assert.ok(none(sim.orderRecs) <= 25, `${none(sim.orderRecs)} % of the orders have no price`); assert.ok(served >= 14, `${served} of 17 are served`); } }
    for (const i of [1, 2]) if (set[i]!.callsPerSecond) assert.ok(P[i]!.calls <= 100.5 * set[i]!.callsPerSecond! + 3, `provider ${i + 1} had ${P[i]!.calls} calls in 100 s`);
  } finally { sim.close(); }
});
test("A: publicnode takes 120 calls a minute from one address, api.mainnet-beta about 1.5 a second: three robots and the feed never make more", () => { assert.ok(60 * (3 * RUNS.robots.third + RUNS.feed.third) + 4 * 3 <= 120); assert.ok(3 * RUNS.robots.second + RUNS.feed.second <= 1.5 + 1e-9); });
test("A: who says 'not for 10 seconds' is left alone for them, and an order waits no longer for that; who says an hour is asked again after 10 seconds", { timeout: 60_000 }, async () => {
  for (const says of [10, 3_600]) { const sim = await Sim.make({ markets: [one()], seed: 3 }), w = sim.world as { fetch: typeof fetch }, real = w.fetch, at: number[] = []; w.fetch = (async (u: string, o: RequestInit) => { if (!String(u).startsWith(new URL(sim.world.providers[1]!.url).origin)) return real(u, o); at.push(sim.s); return new Response("", { status: 429, headers: { "retry-after": `${says}` } }); }) as typeof fetch;
    try { sim.start(); sim.robot(); sim.orders("A", 5, 30); await sim.run(100); sim.checkRobot(); sim.checkOrders(); assert.ok(at.length >= 9 && at.length <= 22, `asked ${at.length} times in 100 s`); } finally { sim.close(); } }
});
for (const slotMs of [400, 600]) test(`A: all three are 3 slots behind, as honest ones may be, and the price goes up in every slot of ${slotMs} ms: who comes gets no price from before he came`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [two()], seed: 11, slotMs }); for (const p of sim.world.providers) p.fault = { lag: 1 }; // (and 0 to 2 of their own)
  const w = sim.world as { fetch: typeof fetch }, real = w.fetch; w.fetch = (async (u: string, o: RequestInit) => { const r = await real(u, o), j = JSON.parse(String(o.body)) as { method: string; params?: { commitment?: string }[] }; if (j.method !== "getSlot" || j.params?.[0]?.commitment === "processed") return r; const x = await r.json() as { result: number }; return Response.json({ ...x, result: x.result - 32 }); }) as typeof fetch; // (the newest slot of all is what must be asked for: a final one is 32 old)
  try { let done = sim.slot, x = 1; sim.every(0.1, () => { while (done < sim.slot + 2) { done++; x *= 1.004; for (const p of sim.m("A").pools) p.set(done, { price: x }); } }, 0); sim.start(); sim.orders("A", 1.5, 30); await sim.run(120);
    const got = sim.orderRecs.filter((r) => r.res), bad = got.filter((r) => off(r.res!.px, sim.truth("A", r.arrSlot + 1, r.retSlot)) > 0.01); assert.ok(got.length > 40, `${got.length}`); assert.equal(bad.length, 0, `${bad.length} of ${got.length}`);
  } finally { sim.close(); }
});

for (const claim of [-300, 300]) test(`A: provider 1 names a slot ${claim} off, slots of 600 ms, the price jumps in every one, provider 2 refuses one of ten: nobody is filled at a price from before he came`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [two()], seed: 11, slotMs: 600 }), bad: OrderRec[] = []; sim.cfg.providers[1]!.callsPerSecond = 3; refusals(sim, [1]);
  try { let done = sim.slot, x = 1; sim.every(0.1, () => { while (done < sim.slot + 2) { done++; x *= 1.004; for (const p of sim.m("A").pools) p.set(done, { price: x }); } }, 0); sim.start(); sim.orders("A", 1.5, 30); sim.at(20, () => { sim.world.providers[0]!.fault = { claim, only: "slot" }; }); await sim.run(120);
    const got = sim.orderRecs.filter((r) => r.res); assert.ok(got.length > 40, `${got.length}`); bad.push(...got.filter((r) => off(r.res!.px, sim.truth("A", r.arrSlot + 1, r.retSlot)) > 0.01)); assert.equal(bad.length, 0, `${bad.length} of ${got.length}`);
  } finally { sim.close(); }
});
test("A: an order server fills with the first reading after the order: also one of the looks for the robots is never from before he came", { timeout: 60_000 }, async () => {
  for (const slotMs of [400, 600]) { const sim = await Sim.make({ seed: 5, slotMs }); let n = 0, wrong = 0; const order = serve(sim, (o, r) => { n++; if (off(r.long, sim.truth("A", o.slot, sim.slot)) > 0.01) wrong++; });
    try { let x = 1, done = sim.slot; sim.every(0.1, () => { while (done < sim.slot + 2) { done++; if (done % 7 === 0) x *= sim.random() < 0.5 ? 1.02 : 1 / 1.02; for (const p of sim.m("A").pools) p.set(done, { price: x }); } }, 0); sim.start(); sim.every(1.37, () => order("A"), 20); await sim.run(400); assert.ok(n > 200, `${n}`); assert.equal(wrong, 0, `${wrong} of ${n}, slots of ${slotMs} ms`); } finally { sim.close(); } }
});

for (const [what, fault] of [["hangs", { hang: true }], ["says ten times the money", { lie: (s) => ({ ...s, depth: s.depth * 10 }) }], ["says a tenth of it", { lie: (s) => ({ ...s, depth: s.depth / 10 }) }]] as [string, Fault][]) for (const bad of [0, 1]) test(`A: the money leaves a minute after provider ${bad + 1} ${what}, and the third takes ten accounts a call: the room follows it within 2.2 minutes and does not rise again`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [{ id: "A", pools: [{ kind: "cl", depth: 4_000_000, spacing: 4, feeBps: 25 }], dexVol: 0 }], seed: 4 }), P = sim.world.providers, set = sim.cfg.providers; P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = 0.4; set[1]!.callsPerSecond = 3;
  try { sim.start(); sim.rooms("A", 10); sim.at(840, () => { P[bad]!.fault = fault; }); sim.at(900, () => sim.m().pools[0]!.set(sim.slot + 1, { depth: 120_000 })); await sim.run(2_700);
    const least = sim.roomBound("A"), before = sim.roomAt("A", 830), after = Math.max(...sim.roomRecs.filter((r) => r.t > 900 + 135).map((r) => r.usd)); assert.ok(before > 90, `$${before} before`); assert.ok(after <= least * 1.01, `$${after}, the pool allows $${least}`); if (what === "hangs") assert.ok(after > 0.5 * least, `$${after} of $${least}: the third says the depth too, in parts`);
  } finally { sim.close(); }
});
test("A: an answer of any size is read no further than an honest one can be long, and the two others go on", { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [one()], seed: 3 }), w = sim.world as { fetch: typeof fetch }, real = w.fetch, packed = gzipSync(Buffer.alloc(30_000_000, 32)); let read = 0, asked = 0; assert.ok(packed.length < 40_000);
  w.fetch = (async (u: string, o: RequestInit) => { if (!String(u).startsWith(new URL(sim.world.providers[0]!.url).origin)) return real(u, o); asked++; const plain = new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")); return new Response(plain.pipeThrough(new TransformStream({ transform(x: Uint8Array, c) { read += x.length; c.enqueue(x); } }))); }) as typeof fetch;
  try { sim.start(); sim.robot(); sim.orders("A", 5, 30); await sim.run(60); sim.checkRobot(); sim.checkOrders(); assert.ok(asked > 20); assert.ok(read / asked < 600_000, `${Math.round(read / asked)} bytes of 30,000,000 are unpacked`); } finally { sim.close(); }
});
/** [calls a second of provider 2 and 3, at most so many of 100 without a price within the 6 s of an order server]. The second: as the feed runs with publicnode, which is few calls for so many orders */
for (const [second, third, late] of [[3, 0.4, 0], [0.6, 0.9, 40]] as const) test(`A: ten orders a second on 14 markets, ${second} and ${third} calls a second at the providers with few: ${late ? `${100 - late} of 100` : "each"} filled in 6 s, no limit is passed, and orders of the same moment share their questions`, { timeout: 60_000 }, async () => {
  const ids = Array.from({ length: 14 }, (_, i) => `m${i}`), sim = await Sim.make({ markets: ids.map((id) => ({ id, sol: true, pools: [{ kind: "cp" as const }] })), seed: 1 }), P = sim.world.providers, set = sim.cfg.providers; set[1]!.callsPerSecond = second; set[2]!.callsPerSecond = third; P[2]!.maxAccounts = set[2]!.maxAccounts = 10; (sim.cfg as { rooms?: boolean }).rooms = false;
  try {
    let n = 0, was: number[] = [], calls: number[] = []; sim.start(); sim.at(30, () => { was = P.map((x) => x.calls); }); sim.every(0.1, () => sim.order(ids[n++ % 14]!, "long"), 30, 39.95); sim.at(40, () => { calls = P.map((x, i) => (x.calls - was[i]!) / 10); }); await sim.run(55);
    const over = sim.orderRecs.filter((r) => !r.res || r.ret - r.t > 6).length; assert.equal(sim.orderRecs.length, 100); assert.ok(over <= late, `${over} of 100`); assert.ok(calls[0]! <= 8 && calls[1]! <= second + 0.3 && calls[2]! <= third + 0.3, `${calls}`); // (13 at the first when each order asks by itself; 0.3: the calls that were kept)
  } finally { sim.close(); }
});
