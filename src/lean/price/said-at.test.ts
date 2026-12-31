/** The orders feed waits by a clock that never goes back (`onward`) and says when a price is from by the machine's clock, which the order servers read. */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one } from "./corpus/sim.ts";
import * as settings from "./settings.ts";
import { Rooms } from "./room.ts";
import type { MarketCfg } from "./pools.ts";

type Clocks = { now: () => number; saidAt: (at: number) => number };
/** as src/lean-orders-feed.ts makes them: Date.now for both, or `feedClock` where there is one */
const clocks = (settings as { feedClock?: (wall: () => number, passed: () => number) => Clocks }).feedClock ?? ((wall: () => number): Clocks => ({ now: wall, saidAt: (at) => at }));
for (const back of [0, 5, 60, 300]) test(`machine set back by ${back} s: an order still gets a price, and none that is older than the order`, { timeout: 100_000 }, async () => {
  const s = await Sim.make({ markets: [one()], seed: 3 }); (s.cfg as { rooms?: boolean }).rooms = false; const from = s.clock.t, world = () => s.clock.t, set = () => (world() - from > 100_350 ? back * 1_000 : 0), wall = () => world() - set(), c = clocks(wall, world);
  const make = s as unknown as { make: (env: { now: () => number }, cfg: unknown, sim: unknown) => unknown }, was = make.make; make.make = (env, cfg, sim) => was({ ...env, now: c.now }, cfg, sim);
  let asked = 0, served = 0, worst = 0, early = 0; const open: { t: number; real: number }[] = [];
  try {
    s.start(); (s.impl as unknown as { onReading: (id: string, r: { at: number }) => void }).onReading = (_, r) => {
      const at = c.saidAt(r.at), age = world() - (at + set()); if (age < -1) early++;
      for (let i = open.length - 1; i >= 0; i--) if (open[i]!.t < at) { worst = Math.max(worst, world() - open[i]!.real); served++; open.splice(i, 1); }
    };
    for (let t = 45; t < 400; t += 7.3) s.at(t, () => { asked++; open.push({ t: wall(), real: world() }); (s.impl as unknown as { want: (id: string) => void }).want("A"); });
    await s.run(420);
  } finally { s.close(); }
  console.log(`set back by ${back} s: ${served} of ${asked} orders served, the longest wait ${(worst / 1_000).toFixed(1)} s, ${early} prices said to be from later than now`);
  assert.equal(served, asked); assert.ok(worst < 5_000); assert.equal(early, 0);
});
test("a moment is never said to be later than it was, and at most an eighth of its age earlier", () => {
  const { feedClock } = settings as { feedClock?: (wall: () => number, passed: () => number) => Clocks }; assert.ok(feedClock); let real = 1_800_000_000_000, set = 0, r = 7; const rand = () => (r = (r * 48_271) % 2_147_483_647) / 2_147_483_647, c = feedClock(() => real - set, () => real), said: { at: number; real: number; set: number }[] = [];
  for (let i = 0; i < 60_000; i++) {
    real += 100; if (rand() < 0.0005) set += Math.floor(rand() * 20_000); if (rand() < 0.0003) set = 0; said.push({ at: c.now(), real, set }); if (said.length > 90) said.shift();
    const x = said[Math.floor(rand() * said.length)]!, at = c.saidAt(x.at) + set, age = real - x.real; assert.ok(at <= x.real + 1, `${at - x.real} ms later than it was`); assert.ok(set !== x.set || at >= x.real - age / 8 - 2, `${x.real - at} ms earlier, its age is ${age}`);
  }
});

test("the orders feed's clock set back an hour, and a restart: what it remembers of the depth is still there", () => {
  const { feedClock } = settings as { feedClock?: (wall: () => number, passed: () => number) => Clocks }; assert.ok(feedClock);
  let wall = 1_800_000_000_000, passed = 0, disk: string | undefined; const tickOn = () => { wall += 60_000; passed += 60_000; };
  const env = (c: Clocks) => ({ now: c.now, saidAt: c.saidAt, sleep: async () => {}, fetch, log: () => {}, store: { get: () => disk, set: (v: string) => { disk = v; } } });
  const m: MarketCfg = { id: "x", pools: [], maxSpreadBps: 200, dexVol24hUsd: 0 }, says = { depth: 1_000_000, feeBp: 25, share: 1 } as never, limits = { share: 0.1, most: Infinity, rise: 1, fullFeeBp: 0 };
  const r = new Rooms(env(feedClock(() => wall, () => passed)), true, limits, "A");
  const run = (n: number) => { for (let i = 0; i < n; i++) { tickOn(); for (const k of [0, 1]) r.say(m, k, says); r.minute(["x"]); } };
  run(120); wall -= 3_600_000; run(30); const before = r.room("x"); assert.ok(before > 1_000, `${before}`);
  let started = 0; const again = new Rooms(env(feedClock(() => wall, () => started)), true, limits, "A"); // a new process: it starts at the machine's time
  for (const k of [0, 1]) again.say(m, k, says);
  assert.ok(again.room("x") > before * 0.8, `${again.room("x")} after a restart, ${before} before`);
});
