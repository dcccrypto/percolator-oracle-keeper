/** N owners over M markets ask at the same moment. risk-many.ts <perMin> <M> <N> <habit json> [usd] */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
const [perMin, M, N, habit = "{}", usd = "60"] = process.argv.slice(2), s = new Sim(25), { w } = s; s.slotMs = [240, 240];
const l = []; for (let i = 0; i < Number(M); i++) l.push(await s.market(`T${i}`, 20_000));
const A = Array.from({ length: Number(N) }, (_, i) => s.sit(l[i % l.length]!, Number(usd), i % (2 * l.length) < l.length, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node(JSON.parse(habit))], { perMin: Number(perMin), as: Helper }); await s.run(250);
const t0 = s.t, a0 = k.asked, at = w.slot, took = new Map<any, number>(); let bad = 0; for (const x of A) if (!w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok) bad++;
s.each.push((n) => { for (const x of A) if (!took.has(x) && !s.open(x)) took.set(x, n - at); }); await s.run(152); const h = [...took.values()].sort((a, b) => a - b);
console.log(`${process.argv.slice(2).join(" ")}: filled ${h.length} of ${A.length}, median ${h[h.length >> 1]}, last ${h.at(-1)}; ${Math.round(((k.asked - a0) * 60_000) / (s.t - t0))} requests a minute; sends ${JSON.stringify(k.sends)}; asks refused ${bad}; conserved ${w.conserved()}; fullest ${JSON.stringify(s.fullest())}`); process.exit(0);
