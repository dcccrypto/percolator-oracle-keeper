/** Fast, 1-core verification part 2: stranger credit-drain expiry, empty-seat reopen expiry, loser-refresh wait, refused-wishes failover. */
import { Helper } from "../helper.js";
import { Sim, type Habit } from "./sim.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";

const ask = (s: Sim, x: Seat, o: { qty?: bigint; worst?: bigint } = {}) =>
  s.w.send([
    ...(s.w.get(x.seat)!.data[6] === 1 ? [ord.dropClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey })] : []),
    ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: o.qty ?? ord.ALL, ...(o.worst ? { worst: o.worst } : {}) }),
  ], [x.kp]).ok;

const stage = async (seed: number, markets: number, slotMs: [number, number] = [240, 240]) => {
  const s = new Sim(seed), l: Pool[] = [];
  s.slotMs = slotMs;
  for (let i = 0; i < markets; i++) l.push(await s.market(`T${i}`, 50_000));
  return { s, l, w: s.w };
};

// 4c. Empty seat reopens & asks close while `full = true` (everyMs = 40s > 36s wish life at 240ms/slot!)
async function case4c_emptySeatWhileFull() {
  const { s, l, w } = await stage(201, 12, [240, 240]);
  for (const p of l) { s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); }
  const alice = w.sit(l[0], 100n * 1_000_000n); // empty seat (no position yet)
  // 25 seats across 12 markets asking to create a brief `full=true` moment (everyMs=40s)
  const crowd = Array.from({ length: 30 }, (_, i) => s.sit(l[i % 12], 60, i % 2 === 0, 9_000));
  s.saver([s.node()], { perMin: 240 });
  const h = s.saver([s.node()], { perMin: 60, as: Helper });
  await s.run(220);
  // Wait right until a round finishes
  const l0 = h.facts().looks as number;
  await s.run(200, () => (h.facts().looks as number) > l0);
  // Trigger full=true and have Alice open + ask close right after the round's list()
  for (const x of crowd) ask(s, x);
  const r = w.fill(alice, true, 50n * 1_000_000n);
  if (!r.ok) throw new Error(`fill: ${r.code}`);
  await s.run(1);
  ask(s, alice);
  const waited = await s.run(152, () => !s.open(alice));
  console.log("CASE 4c (empty seat reopen while full=true, 240ms/slot):", JSON.stringify({
    aliceExpired: s.open(alice), waitedSlots: waited, crowdFilled: crowd.filter((x) => !s.open(x)).length,
  }));
}

// 6b. Stranger drains credit (30 burst) with wave0 across 18 markets, then beats Alice with wave1+wave2 (fresh seats > Alice's $50)
async function case6b_strangerDrainsCredit() {
  const { s, l, w } = await stage(202, 18, [240, 240]);
  for (const p of l) { s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); }
  const alice = s.sit(l[0], 50, true, 9_000);
  // 3 waves of 18 fresh seats (one per market, $60 > Alice's $50)
  const waves = [0, 1, 2].map((wIdx) => l.map((p) => s.sit(p, 60, wIdx % 2 === 0, 9_000)));
  s.saver([s.node()], { perMin: 240 });
  s.each.push((slot) => { if (slot % 40 === 0) for (const p of l) w.buffer(p.l.market, 1n); });
  const at: number[] = [];
  const node = new Proxy(s.node(), { get: (c: any, k) => (typeof c[k] === "function" ? (...a: any[]) => { at.push(s.t); return c[k](...a); } : c[k]) });
  s.saver([node], { perMin: 60, as: Helper });
  await s.run(220);
  // Wave 0 + Wave 1 drain the 30-request credit buffer and put serve() into 20s full-sleep mode
  for (const x of waves[0]) ask(s, x);
  await s.run(5);
  for (const x of waves[1]) ask(s, x);
  await s.run(30); // credit now drained & full=true
  // Wave 2 asked right BEFORE Alice
  for (const x of waves[2]) ask(s, x);
  await s.run(2);
  ask(s, alice);
  const waited = await s.run(152, () => !s.open(alice));
  const win = (ms: number) => { let n = 0, j = 0; for (let i = 0; i < at.length; i++) { while (at[i] - at[j] >= ms) j++; n = Math.max(n, i - j + 1); } return n / ((60 * ms) / 60_000); };
  console.log("CASE 6b (stranger 54 fresh seats > Alice in 18 mkts + dust):", JSON.stringify({
    aliceExpired: s.open(alice), waitedSlots: waited,
    wavesFilled: waves.map((wv) => wv.filter((x) => !s.open(x)).length),
    max60s: Number(win(60_000).toFixed(2)),
  }));
}

// 7b. Refused wishes gPA (400) beside 40 markets + dust (dear rounds) with healthy Node 2: helper stays on Node 1 & closes expire!
async function case7b_refusedWishesWithBusyRounds() {
  const { s, l, w } = await stage(203, 25, [240, 240]);
  for (const p of l) { s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); }
  const us = Array.from({ length: 6 }, (_, i) => s.sit(l[i], 100, true, 9_000));
  s.saver([s.node()], { perMin: 240 });
  s.each.push((slot) => { if (slot % 40 === 0) for (const p of l) w.buffer(p.l.market, 1n); });
  const bad: Habit = {
    also: (m, a) => {
      if (m === "getProgramAccounts" && JSON.stringify(a[1]?.filters ?? []).includes('"offset":6')) {
        throw new Error("400 memcmp filter disabled");
      }
      return undefined;
    },
  };
  const h = s.saver([s.node(bad), s.node()], { perMin: 60, as: Helper });
  await s.run(260);
  const l0 = h.facts().looks as number;
  await s.run(400, () => (h.facts().looks as number) > l0);
  for (const x of us) ask(s, x);
  const waited = await s.run(152, () => !us.some((x) => s.open(x)));
  const switched = s.lines.filter((x) => /begun anew/.test(x)).length;
  console.log("CASE 7b (refused wishes gPA + 25 mkts):", JSON.stringify({
    filled: us.filter((x) => !s.open(x)).length, of: us.length, waitedSlots: waited, switched, closes: h.facts().closes,
  }));
}

async function main() {
  await case4c_emptySeatWhileFull();
  await case6b_strangerDrainsCredit();
  await case7b_refusedWishesWithBusyRounds();
  process.exit(0);
}
void main();
