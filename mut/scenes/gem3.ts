/** Fast, 1-core verification part 3: stranger OTHER-market flood, empty-seat reopen during dear round, winner needing loser refresh. */
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";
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

// 6c. Stranger uses OTHER markets l[1..18] (NOT Alice's l[0]) so Alice cannot ride along in a packed tx!
async function case6c_strangerOtherMarkets() {
  const { s, l, w } = await stage(301, 19, [240, 240]);
  for (const p of l) { s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); }
  const alice = s.sit(l[0], 50, true, 9_000);
  const others = l.slice(1); // 18 OTHER markets, never l[0]
  // 3 waves of 18 fresh seats in l[1..18], $60 > Alice's $50
  const waves = [0, 1, 2].map((wIdx) => others.map((p) => s.sit(p, 60, wIdx % 2 === 0, 9_000)));
  s.saver([s.node()], { perMin: 240 });
  s.each.push((slot) => { if (slot % 40 === 0) for (const p of l) w.buffer(p.l.market, 1n); });
  const at: number[] = [];
  const node = new Proxy(s.node(), { get: (c: any, k) => (typeof c[k] === "function" ? (...a: any[]) => { at.push(s.t); return c[k](...a); } : c[k]) });
  s.saver([node], { perMin: 60, as: Helper });
  await s.run(220);
  for (const x of waves[0]) ask(s, x);
  await s.run(5);
  for (const x of waves[1]) ask(s, x);
  await s.run(30);
  for (const x of waves[2]) ask(s, x);
  await s.run(2);
  ask(s, alice);
  const waited = await s.run(152, () => !s.open(alice));
  const win = (ms: number) => { let n = 0, j = 0; for (let i = 0; i < at.length; i++) { while (at[i] - at[j] >= ms) j++; n = Math.max(n, i - j + 1); } return n / ((60 * ms) / 60_000); };
  console.log("CASE 6c (stranger 54 fresh seats in OTHER 18 mkts > Alice):", JSON.stringify({
    aliceExpired: s.open(alice), waitedSlots: waited,
    wavesFilled: waves.map((wv) => wv.filter((x) => !s.open(x)).length),
    max60s: Number(win(60_000).toFixed(2)),
  }));
}

// 4d. Empty seat reopen right after a list() while 12-market crowd keeps `full=true` (everyMs=40s) + Alice in l[0]
async function case4d_emptySeatExpires() {
  const { s, l, w } = await stage(302, 19, [240, 240]);
  for (const p of l) { s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); }
  const alice = w.sit(l[0], 100n * 1_000_000n); // empty seat (in rows, no open leg)
  const others = l.slice(1);
  const crowd1 = others.map((p) => s.sit(p, 60, true, 9_000));
  const crowd2 = others.map((p) => s.sit(p, 60, false, 9_000));
  s.saver([s.node()], { perMin: 240 });
  const h = s.saver([s.node()], { perMin: 60, as: Helper });
  await s.run(220);
  // Start crowd BEFORE next round so `full=true` when the round runs its list()
  for (const x of crowd1) ask(s, x);
  for (const x of crowd2) ask(s, x);
  const l0 = h.facts().looks as number;
  await s.run(300, () => (h.facts().looks as number) > l0);
  // Right after that round's list(), Alice (empty seat) opens and asks close!
  const r = w.fill(alice, true, 50n * 1_000_000n);
  if (!r.ok) throw new Error(`fill: ${r.code}`);
  await s.run(1);
  ask(s, alice);
  const waited = await s.run(152, () => !s.open(alice));
  console.log("CASE 4d (empty seat reopen right after list while full=true):", JSON.stringify({
    aliceExpired: s.open(alice), waitedSlots: waited,
  }));
}

async function main() {
  await case6c_strangerOtherMarkets();
  await case4d_emptySeatExpires();
  process.exit(0);
}
void main();
