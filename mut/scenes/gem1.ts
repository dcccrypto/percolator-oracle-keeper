/** Fast, 1-core verification of findings on w/saver (ca15f461 + uncommitted docs/test). */
import { Keypair, PublicKey } from "@solana/web3.js";
import { Helper } from "../helper.js";
import { Lanes } from "../lanes.js";
import * as N from "../nodes.js"; import type { Clock } from "../nodes.js"; const helperMeter = (N as any).helperMeter;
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

// 1. Node with context.slot ahead by 700 slots (Sim Habit.ahead) beside a healthy fallback node
async function case1_ahead() {
  const runOne = async (ahead: number) => {
    const { s, l } = await stage(101, 2);
    const us = Array.from({ length: 4 }, (_, i) => s.sit(l[i % 2], 100, i % 2 === 0, 9_000));
    s.saver([s.node()], { perMin: 240 });
    const h = s.saver([s.node({ ahead }), s.node()], { perMin: 60, as: Helper });
    await s.run(200);
    for (const x of us) ask(s, x);
    await s.run(260);
    const filled = us.filter((x) => !s.open(x)).length;
    const switched = s.lines.filter((x) => /begun anew/.test(x)).length;
    return { ahead, filled, of: us.length, switched, closes: h.facts().closes };
  };
  console.log("CASE 1 (ahead context.slot):", JSON.stringify(await runOne(700)), "control:", JSON.stringify(await runOne(0)));
}

// 2. Node returns empty rows for wishes gPA (offset 6 filter), while accounts & launcher gPA work, beside healthy node 2
async function case2_emptyWishesGpa() {
  const runOne = async (dropWishes: boolean) => {
    const { s, l } = await stage(102, 2);
    const us = Array.from({ length: 4 }, (_, i) => s.sit(l[i % 2], 100, i % 2 === 0, 9_000));
    s.saver([s.node()], { perMin: 240 });
    const bad: Habit = dropWishes ? {
      also: (m, a) => {
        if (m === "getProgramAccounts" && JSON.stringify(a[1]?.filters ?? []).includes('"offset":6')) {
          return { context: { slot: s.w.slot }, value: [] };
        }
        return undefined;
      },
    } : {};
    const h = s.saver([s.node(bad), s.node()], { perMin: 60, as: Helper });
    await s.run(200);
    for (const x of us) ask(s, x);
    await s.run(260);
    const filled = us.filter((x) => !s.open(x)).length;
    const switched = s.lines.filter((x) => /begun anew/.test(x)).length;
    return { dropWishes, filled, of: us.length, switched, closes: h.facts().closes };
  };
  console.log("CASE 2 (empty wishes gPA):", JSON.stringify(await runOne(true)), "control:", JSON.stringify(await runOne(false)));
}

// 3. Node returns null for all accounts in getMultipleAccounts (CLOCK still moves), beside healthy node 2
async function case3_nullAccounts() {
  const runOne = async (nulls: number) => {
    const { s, l } = await stage(103, 2);
    const us = Array.from({ length: 4 }, (_, i) => s.sit(l[i % 2], 100, i % 2 === 0, 9_000));
    s.saver([s.node()], { perMin: 240 });
    const h = s.saver([s.node({ nulls }), s.node()], { perMin: 60, as: Helper });
    await s.run(200);
    for (const x of us) ask(s, x);
    await s.run(260);
    const filled = us.filter((x) => !s.open(x)).length;
    const switched = s.lines.filter((x) => /begun anew/.test(x)).length;
    return { nulls, filled, of: us.length, switched, sinceLookMs: Math.round(h.facts().sinceLookMs), unread: (h.facts().unread as string[]).length };
  };
  console.log("CASE 3 (nulls=1 gMA):", JSON.stringify(await runOne(1)), "control:", JSON.stringify(await runOne(0)));
}

// 4. Existing empty seat reopens and asks close during a dear round (stranger buffer dust in 40 markets) or calm 400ms slots
async function case4_emptySeatReopen() {
  // 4a: calm, 400ms/slot, no attacker
  {
    const { s, l, w } = await stage(104, 2, [400, 400]);
    s.sit(l[0], 100, true, 9_000);
    // Create Alice's seat with NO open position (deposit only, no fill)
    const alice = w.sit(l[0], 100n * 1_000_000n);
    s.saver([s.node()], { perMin: 240 });
    const h = s.saver([s.node()], { perMin: 60, as: Helper });
    await s.run(120); // helper lists alice's empty portfolio into rows
    // Wait until right after a round finishes (looks increments)
    const l0 = h.facts().looks as number;
    await s.run(200, () => (h.facts().looks as number) > l0);
    // Alice opens a position and asks to close 1 slot later
    const r = w.fill(alice, true, 50n * 1_000_000n);
    if (!r.ok) throw new Error(`fill failed: ${r.code}`);
    await s.run(1);
    ask(s, alice);
    const waited = await s.run(152, () => !s.open(alice));
    console.log("CASE 4a (empty seat reopen, calm 400ms/slot):", JSON.stringify({ openAfter152: s.open(alice), waitedSlots: waited, waitedSec: (waited * 0.4).toFixed(1) }));
  }
  // 4b: beside stranger dust in 35 markets (dear round), 240ms/slot
  {
    const { s, l, w } = await stage(105, 35, [240, 240]);
    for (const p of l) s.sit(p, 100, true, 9_000);
    const alice = w.sit(l[0], 100n * 1_000_000n);
    s.saver([s.node()], { perMin: 240 });
    s.each.push((slot) => { if (slot % 40 === 0) for (const p of l) w.buffer(p.l.market, 1n); });
    const h = s.saver([s.node()], { perMin: 60, as: Helper });
    await s.run(250);
    const l0 = h.facts().looks as number;
    await s.run(400, () => (h.facts().looks as number) > l0);
    const r = w.fill(alice, true, 50n * 1_000_000n);
    if (!r.ok) throw new Error(`fill failed: ${r.code}`);
    await s.run(1);
    ask(s, alice);
    const waited = await s.run(152, () => !s.open(alice));
    console.log("CASE 4b (empty seat reopen, dear round 35 mkts 240ms/slot):", JSON.stringify({ openAfter152: s.open(alice), waitedSlots: waited, waitedSec: (waited * 0.24).toFixed(1) }));
  }
}

// 5. Two short lists only 20 s apart during a dear round -> worker replaced at 46 s despite node being healthy since t=21s (disproves docs "45 s apart or more")
async function case5_shortList20sApart() {
  let t = 0;
  const timers: { at: number; f: () => void }[] = [];
  const clock: Clock = { now: () => t, sleep: (ms) => new Promise((f) => { timers.push({ at: t + Math.max(0, ms), f }); }) };
  const to = async (target: number) => {
    const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
    await flush();
    for (;;) {
      const next = timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.splice(timers.indexOf(next), 1);
      t = next.at;
      next.f();
      await flush();
    }
    t = target;
    await flush();
  };
  const { s } = await stage(106, 1);
  const logs: string[] = [];
  let worker!: any;
  const lanes = new Lanes({
    nodes: [s.node(), s.node()],
    clock,
    inTurn: true,
    meter: helperMeter(clock, 60),
    log: (l) => logs.push(`${t}ms: ${l}`),
    make: (nodes) => {
      const h = new Helper({ nodes, pins: s.pins, payer: s.w.keeperKey, live: false, perMin: 60, log: () => undefined });
      const z = h as any;
      z.lookMs = z.slotMs = Infinity; // node's accounts are completely well
      z.run = async () => new Promise(() => undefined); // simulate round sleeping in dear round
      if (!worker) worker = z;
      return h;
    },
  });
  const stop = new AbortController();
  void lanes.run(stop.signal);
  await to(1_000);
  worker.lacks(); // 1st short list at t=1s
  await to(21_000);
  worker.lacks(); // 2nd short list at t=21s (only 20 s later; node healthy from t=21s onward, dear round sleeps to t=50s)
  await to(45_000);
  const before46 = logs.length;
  await to(47_000);
  stop.abort();
  console.log("CASE 5 (two short lists 20s apart):", JSON.stringify({ replacedBy45s: before46, replacedBy47s: logs.length, log: logs[0] }));
}

// 6. Stranger with fresh seats across 18 markets + dust rounds: checks Alice's close expiry AND Meter 1.75 / 1.35 cap
async function case6_strangerFlood() {
  const { s, l, w } = await stage(107, 18, [240, 240]);
  for (const p of l) { s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); }
  const alice = s.sit(l[0], 50, true, 9_000);
  // Stranger opens 2 fresh seats per market (36 seats across 18 markets), $60 each (> Alice's $50)
  const wave1 = l.map((p) => s.sit(p, 60, true, 9_000));
  const wave2 = l.map((p) => s.sit(p, 60, false, 9_000));
  s.saver([s.node()], { perMin: 240 });
  s.each.push((slot) => { if (slot % 40 === 0) for (const p of l) w.buffer(p.l.market, 1n); });
  const at: number[] = [];
  const node = new Proxy(s.node(), { get: (c: any, k) => (typeof c[k] === "function" ? (...a: any[]) => { at.push(s.t); return c[k](...a); } : c[k]) });
  s.saver([node], { perMin: 60, as: Helper });
  await s.run(220);
  // Stranger asks wave1 right BEFORE Alice, then wave2 right after
  for (const x of wave1) ask(s, x);
  await s.run(2);
  ask(s, alice);
  await s.run(2);
  for (const x of wave2) ask(s, x);
  const waited = await s.run(152, () => !s.open(alice));
  const win = (ms: number) => { let n = 0, j = 0; for (let i = 0; i < at.length; i++) { while (at[i] - at[j] >= ms) j++; n = Math.max(n, i - j + 1); } return n / ((60 * ms) / 60_000); };
  console.log("CASE 6 (stranger 36 fresh seats > Alice in 18 mkts + dust):", JSON.stringify({
    aliceExpired: s.open(alice), waitedSlots: waited,
    wave1Filled: wave1.filter((x) => !s.open(x)).length,
    wave2Filled: wave2.filter((x) => !s.open(x)).length,
    max60s: Number(win(60_000).toFixed(2)),
  }));
}

// 7. Refused wishes gPA (throws 400) beside healthy node 2: helper NEVER leaves node 1!
async function case7_refusedWishesGpa() {
  const { s, l } = await stage(108, 2);
  const us = Array.from({ length: 4 }, (_, i) => s.sit(l[i % 2], 100, i % 2 === 0, 9_000));
  s.saver([s.node()], { perMin: 240 });
  const bad: Habit = {
    also: (m, a) => {
      if (m === "getProgramAccounts" && JSON.stringify(a[1]?.filters ?? []).includes('"offset":6')) {
        throw new Error("400 memcmp filter disabled");
      }
      return undefined;
    },
  };
  const h = s.saver([s.node(bad), s.node()], { perMin: 60, as: Helper });
  await s.run(350); // > 80s
  for (const x of us) ask(s, x);
  const waited = await s.run(152, () => !us.some((x) => s.open(x)));
  const switched = s.lines.filter((x) => /begun anew/.test(x)).length;
  console.log("CASE 7 (refused wishes gPA 400):", JSON.stringify({ filled: us.filter((x) => !s.open(x)).length, of: us.length, waitedSlots: waited, switched, closes: h.facts().closes }));
}

async function main() {
  await case1_ahead();
  await case2_emptyWishesGpa();
  await case3_nullAccounts();
  await case4_emptySeatReopen();
  if (helperMeter) await case5_shortList20sApart();
  await case6_strangerFlood();
  await case7_refusedWishesGpa();
  process.exit(0);
}
void main();
