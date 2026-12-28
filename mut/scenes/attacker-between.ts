/** Council seat "attacker", local simulator only. A stranger's wishes for all of his position at a worst price BETWEEN the mark and the price:
 *  the helper's order says "holds" (it looks at the price alone), its plan says no (it looks at the worse of both). Do they take the places of others?
 *  attacker-between.ts <his seats a market> <markets> <usd each> <rpm> <mode: poison|silent|far> <gap bps> [owner usd] [seed] */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, U } from "./sim.js";

const [a, b, c, d, mode, g, v, sd] = process.argv.slice(2);
const n = Number(a), M = Number(b), usd = Number(c), perMin = Number(d), gap = Number(g), own = Number(v ?? 100), OWNERS = 10;
const s = new Sim(Number(sd ?? 41)), { w } = s; s.slotMs = [240, 240];
const l: any[] = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000));
const his = l.flatMap((p) => Array.from({ length: n }, (_, i) => s.sit(p, usd, i % 2 === 0, 9_000)));
const us = Array.from({ length: OWNERS }, (_, i) => s.sit(l[i % M], own, i % 2 === 0, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(100);
for (const p of l) s.price(p, 1 + gap / 1e4); await s.run(100);

const mark = (p: any): bigint => w.M(p.l.market).markPrice, px = BigInt(Math.round((1 + gap / 1e4) * 1e6)), at = new Map<any, number>(); let asks = 0;
if (mode !== "silent") s.each.push((slot) => {
  if (slot % 5) return;
  for (const x of his) {
    if (!s.open(x)) continue;
    const L = Number(w.P(x.pfl).legs[0]!.side) === 1, m = mark(x.pool), st = w.get(x.seat)!.data[6], id = { seat: x.seat, signer: x.kp.publicKey };
    if (st !== 0 && slot - (at.get(x) ?? -1e9) <= 151) continue;
    if (m === px || (L ? m > px : m < px)) continue;
    const worst = mode === "far" ? (L ? 50n * U : 1n) : px;
    if (w.send([...(st === 1 ? [ord.dropClose(x.pool.keys, id)] : []), ord.askClose(x.pool.keys, { ...id, qty: ord.ALL, worst })], [x.kp]).ok) { at.set(x, slot); asks++; }
  }
});
await s.run(200); const took: number[] = [], from = w.slot;
for (const x of us) {
  await s.run(7); w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]);
  const q = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : q);
}
process.stdout.write(`${mode}: his ${n} seats of $${usd} in each of ${M} markets, helper ${perMin} a minute, price ${px}, marks ${l.map((p) => mark(p)).join(" ")}, owners of $${own}: ${took.filter((x) => x < 152).length} of ${OWNERS} filled, ${took.filter((x) => x === 152).length} ran out (${took.join(" ")}); he asked ${asks} times in ${w.slot - from + 200} slots and has ${his.filter((x) => s.open(x)).length} of ${his.length} positions; ${JSON.stringify(k.facts().closes)}\n`);
process.exit(0);
