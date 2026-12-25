/**
 * The first price of a new market is what its first trades open at, and the person who launches can be the first trader. So: whoever pushes the token's pool for a few seconds around the
 * launch must not move the first price further when the pools were sampled before the feed (warm) than when they are not. Three pushers with the ticks and the confidence cap of the live set,
 * two of them must have posted; the push starts at any moment from 24 s before the feed to 12 s after it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { world } from "./wake-testkit.ts";

const PUSH = 1.018; // just inside the 2 % the pool may differ from Jupiter
interface First { bps: number; sec: number }
/** one pusher: its first posted price against the honest one, and when it came */
async function one(t: Parameters<typeof world>[0], o: { warm: boolean; leadMs: number; fromMs: number; forMs: number; phaseMs: number }): Promise<First | null> {
  const w = await world(t, { phaseMs: o.phaseMs, tickMs: 10_000, confCapBps: 100n, warm: o.warm });
  await w.advance(30_100); const T = Date.now() + o.leadMs;
  const e = w.plan(), begin = o.leadMs, events: [number, () => void][] = [
    [0, () => { w.note(JSON.stringify({ ...e, op: "warm" })); }], [1_000, () => w.socket()?.notify()],
    [begin, () => { w.create(e); }], [begin + 1_000, () => w.socket()?.notify()],
    [begin + o.fromMs, () => w.push(e, PUSH)], [begin + o.fromMs + o.forMs, () => w.push(e, 1)],
  ];
  for (let at = 0; at < begin + 45_000 && !w.firstPost(e.f); at += 100) { for (const [x, f] of events) if (x === at) f(); await w.advance(100); }
  const at = w.firstPost(e.f), px = Number(w.valueOf(e.f) ?? 0); t.mock.timers.reset();
  return at ? { bps: Math.round((px / 1_000_000_000 - 1) * 1e5) / 10, sec: (at - T) / 1_000 } : null;
}
/** the feed has a price when the second pusher has posted: the middle of the two */
async function attack(t: Parameters<typeof world>[0], o: { warm: boolean; leadMs: number; fromMs: number; forMs: number }): Promise<First | null> {
  const all = (await [0, 3_333, 6_666].reduce(async (a, phaseMs) => [...(await a), await one(t, { ...o, phaseMs })], Promise.resolve([] as (First | null)[]))).filter((x): x is First => !!x).sort((a, b) => a.sec - b.sec);
  return all.length < 2 ? null : { bps: Math.round((all[0]!.bps + all[1]!.bps) * 5) / 10, sec: all[1]!.sec };
}

for (const leadMs of [11_000, 15_000, 40_000]) for (const forMs of [3_000, 6_000, 12_000]) {
  test(`a push of ${forMs / 1000} s, quote ${leadMs / 1000} s before the launch: the first price moves no further than without warming`, async (t) => {
    const worst = { warm: 0, cold: 0 }, when = { warm: 0, cold: 0 }, none = { warm: 0, cold: 0 }, late = { warm: 0, cold: 0 };
    for (let fromMs = -Math.min(24_000, leadMs); fromMs <= 12_000; fromMs += 1_500) for (const k of ["warm", "cold"] as const) {
      const r = await attack(t, { warm: k === "warm", leadMs, fromMs, forMs });
      if (!r) { none[k]++; continue; }
      late[k] = Math.max(late[k], r.sec);
      if (Math.abs(r.bps) > Math.abs(worst[k])) { worst[k] = r.bps; when[k] = fromMs; }
    }
    t.diagnostic(`lead ${leadMs / 1000} push ${forMs / 1000}: worst first price: warm ${worst.warm} bps (push from ${when.warm / 1000} s), as today ${worst.cold} bps (push from ${when.cold / 1000} s); no price in ${none.warm}/${none.cold} runs; latest first price ${late.warm}/${late.cold} s`);
    assert.ok(worst.warm <= worst.cold + 1, `warm ${worst.warm} bps, today ${worst.cold} bps`);
  });
}
