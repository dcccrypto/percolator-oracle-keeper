/** Nobody attacks, good node, young prices. M markets with positions, S seats in each that ask for nothing, E markets without positions; N owners ask for a close of all, one every <gap> slots (0: at once), spread over all M markets.
 *  conv3-mix.ts <M> <S> <E> <N> <gap> <perMin> <seed> [slot ms] */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
const [M, S, E, N, gap, perMin, seed, ms = 240] = process.argv.slice(2).map(Number) as [number, number, number, number, number, number, number, number?], s = new Sim(seed); s.slotMs = [ms, ms];
const l = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000)); for (let i = 0; i < E; i++) await s.market(`E${i}`, 50_000);
for (let i = 0; i < M * S; i++) s.sit(l[i % M]!, 100, i % (2 * M) < M, 9_000); const all = Array.from({ length: N }, (_, i) => s.sit(l[(i * 7) % M]!, 60 + (i % 7) * 20, i % 2 === 0, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(250);
const from = new Map<Seat, number>(), done = new Map<Seat, number>(); s.each.push((n) => { for (const [x, f] of from) if (!done.has(x) && !s.open(x)) done.set(x, n - f); }); const t0 = s.t, asked = k.asked;
for (const x of all) { if (s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok) from.set(x, s.w.slot); if (gap) await s.run(gap); }
await s.run(152, () => done.size === from.size); const t = [...done.values()].filter((x) => x <= 152).sort((a, b) => a - b);
console.log(`[${process.argv.slice(2).join(" ")}] filled ${t.length} of ${from.size}; median ${t[t.length >> 1]}, last ${t.at(-1)}; ${Math.round(((k.asked - asked) * 60_000) / (s.t - t0))} requests a minute; conserved ${s.w.conserved()}; ${JSON.stringify(k.sends)}`); process.exit(0);
