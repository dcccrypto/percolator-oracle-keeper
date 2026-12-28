/** Nobody attacks, good node, young prices: owners in M markets ask for a close of all, one every D slots, for as long as N last (longer than the minute that closes have saved). conv-stream.ts <N> <M> <perMin> <D> <seed> [slot ms] */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";
const [N, M, perMin, D, seed, ms = 240, warm = 90] = process.argv.slice(2).map(Number) as [number, number, number, number, number, number?, number?], s = new Sim(seed); s.slotMs = [ms, ms];
const l = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000)); const all = Array.from({ length: N }, (_, i) => s.sit(l[i % M]!, 60 + (i % 7) * 20, i % (2 * M) < M, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(warm);
const from = new Map<Seat, number>(), done = new Map<Seat, number>(); s.each.push((slot) => { for (const [x, f] of from) if (!done.has(x) && !s.open(x)) done.set(x, slot - f); });
const zero = s.t, asked = k.asked; for (const x of all) { if (s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok) from.set(x, s.w.slot); await s.run(D); }
const rate = Math.round(((k.asked - asked) * 60_000) / (s.t - zero)); await s.run(153, () => done.size === from.size); const t = [...done.values()].sort((a, b) => a - b), over = all.map((x, i) => (done.has(x) ? -1 : i)).filter((i) => i >= 0);
console.log(`N=${N} M=${M} ${perMin}/min every ${D} slots of ${ms} ms seed=${seed}: ${done.size} of ${from.size} filled, half after ${t[Math.floor(t.length / 2)]}, last after ${t.at(-1)}; ran out: number ${over.join(" ") || "none"}; ${rate} requests a minute; conserved ${s.w.conserved()}; ${JSON.stringify(k.sends)}`); process.exit(0);
