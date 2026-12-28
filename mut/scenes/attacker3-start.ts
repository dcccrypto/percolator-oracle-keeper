/** The helper is restarted while wishes stand: N owners in M markets asked, <late> slots after that a fresh helper starts. S other seats a market, E empty markets. conv3-start.ts <M> <S> <E> <N> <late> <perMin> <seed> */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
/* CAUSE=1: only this is changed: while no market is known yet the next look at the closes waits until one is known */ if (process.env.CAUSE) { const p = Helper.prototype as any, o = p.serve; p.serve = async function () { if (!this.places.size) return 250; return o.call(this); }; }
const [M, S, E, N, late, perMin, seed] = process.argv.slice(2).map(Number) as [number, number, number, number, number, number, number], s = new Sim(seed); s.slotMs = [240, 240];
const l = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000)); for (let i = 0; i < E; i++) await s.market(`E${i}`, 50_000);
for (let i = 0; i < M * S; i++) s.sit(l[i % M]!, 100, i % (2 * M) < M, 9_000); const all = Array.from({ length: N }, (_, i) => s.sit(l[i % M]!, 60 + (i % 7) * 20, i % 2 === 0, 9_000));
s.saver([s.node()], { perMin: 240 }); await s.run(60); for (const x of all) s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const a = s.w.slot, done = new Map<unknown, number>(); s.each.push((n) => { for (const x of all) if (!done.has(x) && !s.open(x)) done.set(x, n - a); });
await s.run(late); const k = s.saver([s.node()], { perMin, as: Helper }), t0 = s.t; await s.run(152 - late, () => done.size === N); const t = [...done.values()].sort((x, y) => x - y);
console.log(`[${process.argv.slice(2).join(" ")}] filled ${t.length} of ${N}; median ${t[t.length >> 1]}, last ${t.at(-1)}; ${Math.round((k.asked * 60_000) / (s.t - t0))} requests a minute; conserved ${s.w.conserved()}; ${JSON.stringify(k.sends)}`); process.exit(0);
