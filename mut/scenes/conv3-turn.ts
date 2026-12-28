/** The helper's first node stops answering for good, the second is good; meanwhile one owner after the other asks for a close of all (4 markets). conv3-turn.ts <habit json of the first node from then on> <owners> <gap slots> <perMin> <seed>; CAUSE=1 as in conv3-start.ts. Control: habit {} */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
if (process.env.CAUSE) { const p = Helper.prototype as any, o = p.serve; p.serve = async function () { if (!this.places.size) return 250; return o.call(this); }; }
const [h, ...a] = process.argv.slice(2), [N, gap, perMin, seed] = a.map(Number) as [number, number, number, number], s = new Sim(seed); s.slotMs = [240, 240]; const habit: any = {};
const l = []; for (let i = 0; i < 4; i++) l.push(await s.market(`T${i}`, 50_000)); const all = Array.from({ length: N }, (_, i) => s.sit(l[i % 4]!, 60 + (i % 7) * 20, i % 8 < 4, 9_000));
s.saver([s.node()], { perMin: 240 }); s.saver([s.node(habit), s.node()], { perMin, as: Helper }); await s.run(200 + seed % 40); Object.assign(habit, JSON.parse(h!));
const from = new Map<unknown, number>(), done = new Map<unknown, number>(); s.each.push((n) => { for (const x of all) if (from.has(x) && !done.has(x) && !s.open(x)) done.set(x, n - from.get(x)!); });
for (const x of all) { if (s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok) from.set(x, s.w.slot); await s.run(gap); } await s.run(152, () => done.size === from.size);
console.log(`[${process.argv.slice(2).join(" ")}] filled ${done.size} of ${from.size}: ${all.map((x) => done.get(x) ?? "-").join(" ")}; conserved ${s.w.conserved()}`); process.exit(0);
