/** Two helpers with their own keys, on two machines, on the real programs: they do not hinder each other, and one is enough when the other is off. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 };
const help = (s: Sim, perMin: number) => s.saver([s.node()], { perMin, as: Helper });
const wish = (s: Sim, x: Seat) => s.w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]);
const failed = (s: Sim) => s.w.landed.filter((x) => !x.ok);
const forty = async (s: Sim) => { const p = await s.market("T0", 50_000); return Array.from({ length: 40 }, (_, i) => s.sit(p, 200, i % 2 === 0, 9_000)); };

// one helper beside two, the same five stages: how many of forty closes are still open when the wishes have run out, and what was sent for nothing
for (const perMin of [60, 120])
  for (const helpers of [1, 2])
    test(`TWO_WISHES forty owners ask at once, ${helpers} helper(s) at ${perMin} requests a minute each`, T, async (c) => {
      const rows: string[] = [];
      for (const seed of [6, 16, 26, 36, 46]) {
        const s = new Sim(seed), all = await forty(s), h = Array.from({ length: helpers }, () => help(s, perMin));
        await s.run(100);
        for (const x of all) wish(s, x);
        const n = await s.run(150, () => !all.some((x) => s.open(x))), open = all.filter((x) => s.open(x)).length;
        rows.push(`seed ${seed}: ${open} open, ${n} slots, ${failed(s).length} failed on chain, ${h.reduce((m, x) => m + x.sends.refused, 0)} refused before sending`);
        assert.equal(s.w.conserved(), 0n);
      }
      c.diagnostic(rows.join(" | "));
    });

test("TWO_PAY fees that wait are paid out once, with two helpers", T, async (c) => {
  const s = new Sim(7), p = await s.market("T0", 50_000), { w } = s, x = s.sit(p, 500, true, 9_000);
  for (let i = 0; w.M(p.l.market).rewardAccrued < 7n * U; i++) { assert.ok(i < 400); assert.ok(w.fill(x, i % 2 === 1, 500n * U).ok); }
  const a = help(s, 120), b = help(s, 120);
  await s.run(600, () => w.M(p.l.market).rewardAccrued === 0n);
  await s.run(100);
  const paid = w.landed.filter((t) => t.ok && t.ops.includes("launcher:2")).length;
  c.diagnostic(`${paid} payouts; ${failed(s).length} failed on chain; sends ${JSON.stringify(a.sends)} and ${JSON.stringify(b.sends)}`);
  assert.equal(w.M(p.l.market).rewardAccrued, 0n);
  assert.equal(w.conserved(), 0n);
});

test("TWO_ONE_OFF one helper is switched off: the other fills the closes alone", T, async (c) => {
  const s = new Sim(6), all = await forty(s), a = help(s, 120), b = help(s, 120);
  await s.run(100);
  s.kill(a);
  await s.run(50);
  for (const x of all) wish(s, x);
  const n = await s.run(150, () => !all.some((x) => s.open(x)));
  c.diagnostic(`all closed after ${n} slots; the one left sent ${b.sends.sent}`);
  assert.ok(!all.some((x) => s.open(x)));
  assert.equal(s.w.conserved(), 0n);
});

// how fast one helper alone must ask, with as many markets as devnet has and slots of 240 ms. Twelve owners ask, one every 40 slots.
for (const perMin of [60, 120])
  test(`PACE 64 markets, one helper at ${perMin} requests a minute: closes on the chain`, T, async (c) => {
    const s = new Sim(4), { w } = s, pools: Pool[] = [], seats: Seat[] = [];
    for (let i = 0; i < 4; i++) { const p = await s.market(`P${i}`, 50_000); pools.push(p); for (let j = 0; j < 3; j++) seats.push(s.sit(p, 300, j % 2 === 0, 9_000)); }
    const feed = w.pushFeed("F", U), rest = Array.from({ length: 60 }, () => w.launchUser(feed));
    s.slotMs = [240, 240];
    help(s, perMin);
    await s.run(1_500, () => rest.every((l) => w.M(l.market).markPrice > 0n));
    const waits: number[] = [];
    for (const x of seats) {
      wish(s, x);
      const from = w.slot;
      await s.run(150, () => !s.open(x));
      waits.push(s.open(x) ? Infinity : w.slot - from);
      await s.run(40);
    }
    c.diagnostic(`slots until closed (Infinity = the wish ran out): ${waits.join(" ")}`);
    assert.equal(w.conserved(), 0n);
  });
