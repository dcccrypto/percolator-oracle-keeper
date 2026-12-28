/** Council seat "attacker", round 2: conv-atonce.ts with a node of the helper that loses a part of what it takes. attacker-loss.ts <N> <M> <perMin> <spread> <seed> <part lost> */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";
const [N, M, perMin, spread, seed, lost] = process.argv.slice(2).map(Number) as [number, number, number, number, number, number], s = new Sim(seed); s.slotMs = [240, 240];
const l = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000)); const all = Array.from({ length: N }, (_, i) => s.sit(l[i % M]!, 60 + (i % 7) * 20, i % (2 * M) < M, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node({ loses: lost })], { perMin, as: Helper }); await s.run(250);
const from = new Map<Seat, number>(), done = new Map<Seat, number>(); s.each.push((slot) => { for (const [x, f] of from) if (!done.has(x) && !s.open(x)) done.set(x, slot - f); });
const zero = s.t, asked = k.asked; let no = 0; for (let i = 0; i < N; i++) { const x = all[i]!; if (s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok) from.set(x, s.w.slot); else no++; if (spread && i % Math.ceil(N / spread) === 0) await s.run(1); }
await s.run(152, () => done.size === from.size); const took = [...done.values()].sort((a, b) => a - b), perTx = s.w.landed.map((x) => x.ops.filter((o) => o === "risk_controller:16").length).filter(Boolean);
console.log(`lost=${lost} N=${N} M=${M} ${perMin}/min spread=${spread} seed=${seed}: ${done.size} of ${from.size} filled (not taken ${no}), half after ${took[Math.floor(took.length / 2)]}, last after ${took.at(-1)}; ${perTx.length} transactions, at most ${Math.max(0, ...perTx)} in one; ${Math.round(((k.asked - asked) * 60_000) / (s.t - zero))} requests a minute; conserved ${s.w.conserved()}; ${JSON.stringify(k.sends)}`); process.exit(0);
