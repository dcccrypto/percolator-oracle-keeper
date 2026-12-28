/** Council seat "attacker", round 2, local simulator only. An owner whose seat was there before WITHOUT a position (closed earlier) opens a position and asks for its close on the chain at once. Is he filled in time?
 *  attacker-reopen.ts <seats beside> <markets> <rpm> <mode: flat|new> [seed] [gap] [seats of a stranger that ask for one unit again and again]
 *  flat: the same portfolio was flat for a while; new (control): a seat made for it, as in WISH_NEW */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";
const [a, b, c, mode, sd, g] = process.argv.slice(2), n = Number(a), M = Number(b), perMin = Number(c), gap = Number(g ?? 1);
const s = new Sim(Number(sd ?? 71)), { w } = s; s.slotMs = [240, 240]; const l: any[] = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000));
for (let i = 0; i < n; i++) s.sit(l[i % M], 60, i % (2 * M) < M, 9_000);
const us = Array.from({ length: 10 }, (_, i) => mode === "flat" ? s.sit(l[i % M], 80, true, 9_000) : null);
for (const x of us) if (x) { const q = w.P(x.pfl).legs[0].rawBasis, r = w.fill(x, false, q, true); if (!r.ok || s.open(x)) throw new Error(`close ${r.code}`); }
const his = Array.from({ length: Number(process.argv[8] ?? 0) }, (_, i) => s.sit(l[i % M], 100, i % 2 === 0, 9_000)), at = new Map<any, number>(); s.each.push((slot) => { if (slot % 5 === 0) for (const x of his) { const st = w.get(x.seat)!.data[6], id = { seat: x.seat, signer: x.kp.publicKey }; if ((st === 0 || slot - (at.get(x) ?? -1e9) > 151) && w.send([...(st === 1 ? [ord.dropClose(x.pool.keys, id)] : []), ord.askClose(x.pool.keys, { ...id, qty: 1n })], [x.kp]).ok) at.set(x, slot); } });
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(300);
const took: number[] = []; let asked = k.asked, t0 = s.t;
for (let i = 0; i < 10; i++) {
  await s.run(20 + (i * 37) % 90); let x = us[i]; if (x) { const r = w.fill(x, true, 80_000_000n); if (!r.ok) throw new Error(`open ${r.code}`); } else x = s.sit(l[i % M], 80, true, 9_000);
  await s.run(gap); w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const q = await s.run(152, () => !s.open(x!)); took.push(s.open(x) ? 152 : q);
}
process.stdout.write(`${mode}: ${n} seats in ${M} markets, helper ${perMin}: slots ${took.join(" ")}; ran out ${took.filter((x) => x >= 152).length} of 10; ${(((k.asked - asked) * 60_000) / (s.t - t0)).toFixed(0)} req/min; ${JSON.stringify(k.sends)} ${JSON.stringify(k.facts().closes)}\n`); process.exit(0);
