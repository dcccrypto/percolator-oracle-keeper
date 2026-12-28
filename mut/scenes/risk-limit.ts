/** Nobody attacks, all prices are young. The feed of 2 of 8 markets rises while the marks follow at the relay's pace; N longs there ask to close at no less than a price between mark and feed (a limit that the feed holds, the mark not yet). 12 owners of the other markets ask at any price.
 *  risk-limit.ts <perMin> <N> <late> <limit|none> <gap> <rise %> */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js"; import { Sim, U } from "./sim.js";
const [perMin, N, late, how, gap, rise] = process.argv.slice(2), s = new Sim(22), { w } = s; s.slotMs = [240, 240];
const l = []; for (let i = 0; i < 8; i++) l.push(await s.market(`T${i}`, 50_000));
const A = Array.from({ length: Number(N) }, (_, i) => s.sit(l[i % 2]!, 100, true, 9_000)), V = Array.from({ length: 12 }, (_, i) => s.sit(l[2 + (i % 6)]!, 60, i % 12 < 6, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin: Number(perMin), as: Helper }); await s.run(200);
for (const p of l.slice(0, 2)) s.price(p, 1 + Number(rise) / 100); await s.run(4); const worst = BigInt(Math.round((1 + (Number(rise) * 0.95) / 100) * 1e6));
let bad = 0; const ask = (x: any, o: any) => w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL, ...o })], [x.kp]).ok;
if (how === "limit") for (const x of A) if (!ask(x, { worst })) bad++; await s.run(Number(late));
const at = new Map<any, number>(), took = new Map<any, number>(); s.each.push((n) => { for (const [x, a] of at) if (!took.has(x) && !s.open(x)) took.set(x, n - a); if (n % 40 === 0) console.log(`  slot ${n} mark ${w.M(l[0]!.l.market).markPrice} worst ${worst}`); });
for (const x of V) { if (!ask(x, {})) bad++; at.set(x, w.slot); await s.run(Number(gap)); } await s.run(160); void U;
console.log(`${process.argv.slice(2).join(" ")}: others ${took.size} of 12 filled after ${[...at.keys()].map((x) => took.get(x) ?? "OVER").join(" ")}; with a limit closed ${A.filter((x) => !s.open(x)).length}/${A.length}; refused asks ${bad}; ${JSON.stringify((k.facts() as any).closes)}`); process.exit(0);
