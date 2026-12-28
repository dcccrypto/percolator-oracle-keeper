/** The helper starts; the launcher's record of the LAST market is left out of the first <omit> answers that should hold it (the node answers, but short), then all is right.
 * M markets, near owners in market 0, far owners in the last; all have <left> slots left at the start (or [from,to]). mode: omit | dice (for <sick> ms every list leaves each row out with chance <part>) | none (control)
 * risk5-left.ts '<json>' seed seed ... */
import * as ord from "../../rewrite/vendor/companions/orders.js"; import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
/* CAUSE4=1: only this is changed: a round is also due soon while a market with positions has no record */ if (process.env.CAUSE4) { const p = Helper.prototype as any, g = p.grew; p.grew = async function () { return (await g.call(this)) || [...this.live()].some((k: string) => !this.places.has(k)); }; }
const o = { M: 2, near: 2, far: 2, S: 2, pm: 120, left: 100, mode: "omit", omit: 1, sick: 8000, part: 0.5, takes: [40, 250], ...JSON.parse(process.argv[2]!) } as any; let FN = 0, FF = 0, AN = 0, AF = 0; const tn: number[] = [], tf: number[] = [];
for (const seed of process.argv.slice(3).map(Number)) {
  const s = new Sim(seed), { w } = s; s.slotMs = [240, 240]; const l: any[] = []; for (let i = 0; i < o.M; i++) l.push(await s.market(`T${i}`, 50_000)); for (let i = 0; i < o.M * o.S; i++) s.sit(l[i % o.M], 100, i % (2 * o.M) < o.M, 9_000);
  const near = Array.from({ length: o.near }, (_, i) => s.sit(l[0], 60 + (i % 7) * 20, i % 2 === 0, 9_000)), far = Array.from({ length: o.far }, (_, i) => s.sit(l[o.M - 1], 60 + (i % 7) * 20, i % 2 === 0, 9_000)), all: Seat[] = [...near, ...far];
  s.saver([s.node()], { perMin: 240 }); await s.run(60 + (seed % 23) + Number(process.env.AGE ?? 0));
  for (const x of all) { const r = w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); if (!r.ok) throw new Error("ask"); }
  const t0 = w.slot, done = new Map<Seat, number>(); s.each.push((n) => { for (const x of all) if (!done.has(x) && !s.open(x)) done.set(x, n); }); await s.run(150 - o.left);
  const c = s.node({ takes: o.takes }) as any, g = c.getProgramAccounts, name = (l[o.M - 1].keys.market).toBase58(); let hits = 0, short = 0; const from = s.t;
  c.getProgramAccounts = async (p: any, q: any) => { const r = await g(p, q); if (o.mode === "omit") { const rec = r.value.some((x: any) => x.account.data.length !== undefined && x.account.data.length >= 72 && new (l[0].keys.market.constructor)(x.account.data.subarray(40, 72)).toBase58() === name); if (rec && hits < o.omit) { hits++; short++; return { ...r, value: r.value.filter((x: any) => new (l[0].keys.market.constructor)(x.account.data.subarray(40, 72)).toBase58() !== name) }; } }
    if (o.mode === "dice" && s.t - from < o.sick) { short++; return { ...r, value: r.value.filter(() => s.dice() >= o.part) }; } return r; };
  const k = s.saver([c], { perMin: o.pm, as: Helper }), at = w.slot; await s.run(152 - (at - t0), () => done.size === all.length);
  const n = near.filter((x) => done.has(x)).length, f = far.filter((x) => done.has(x)).length; FN += n; FF += f; AN += near.length; AF += far.length; for (const x of near) if (done.has(x)) tn.push(done.get(x)! - at); for (const x of far) if (done.has(x)) tf.push(done.get(x)! - at);
  if (w.conserved() !== 0n) console.log("NOT CONSERVED"); if (process.env.V) console.log(`seed ${seed}: near ${n}/${near.length} far ${f}/${far.length} short ${short} asked ${k.asked} ${[...done.values()].map((x) => x - at)}`); for (const x of s.savers) x.stop.abort();
}
const m = (a: number[]) => (a.length ? `${Math.min(...a)}-${Math.max(...a)}` : "-"); console.log(`${process.argv[2]} near ${FN}/${AN} after ${m(tn)}; market with the missing record ${FF}/${AF} after ${m(tf)}`); process.exit(0);
