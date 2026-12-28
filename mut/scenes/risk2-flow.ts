/** A long run on the exit: every <gap> slots one owner asks, N in all, spread over M markets. Nobody attacks. risk2-flow.ts <N> <M> <perMin> <gap slots> <seed> [slot ms] [habit json] */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
const a = process.argv.slice(2), [N, M, perMin, gap, seed] = a.map(Number) as number[] as [number, number, number, number, number], ms = Number(a[5] ?? 240), habit = JSON.parse(a[6] ?? "{}"), s = new Sim(seed); s.slotMs = [ms, ms];
const l = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000)); const all = Array.from({ length: N }, (_, i) => s.sit(l[i % M]!, 60 + (i % 7) * 20, i % (2 * M) < M, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node(habit)], { perMin, as: Helper }); await s.run(250);
const from = new Map<Seat, number>(), done = new Map<Seat, number>(); s.each.push((n) => { for (const [x, f] of from) if (!done.has(x) && !s.open(x)) done.set(x, n - f); }); const t0 = s.t, asked = k.asked; let no = 0;
for (let i = 0; i < N; i++) { const x = all[i]!; if (w(x)) from.set(x, s.w.slot); else no++; if (gap >= 1) await s.run(gap); else if (gap && i % Math.round(1 / gap) === 0) await s.run(1); }
function w(x: Seat) { return s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok; }
await s.run(152, () => done.size === from.size); const took = [...done.values()].sort((x, y) => x - y);
console.log(`[${a.join(" ")}] filled ${done.size} of ${from.size} (not taken ${no}); median ${took[took.length >> 1]}, last ${took.at(-1)}; ${Math.round(((k.asked - asked) * 60_000) / (s.t - t0))} requests a minute; conserved ${s.w.conserved()}; ${JSON.stringify(k.sends)}`); process.exit(0);
