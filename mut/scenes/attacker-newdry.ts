/** Council seat "attacker", round 2, local simulator only. In one market the pushers have no young price and N owners there ask again and again (nobody can fill them). Somebody NEW opens a position in a healthy market and asks for its close in the next slot: no list has shown his portfolio yet, so he stands in the last group, together with those N. Is he filled?
 *  attacker-newdry.ts <seats in the dry market(s)> <dry markets> <rpm> <mode: dry|silent> [seed] ; silent (control): the price stopped there too, but nobody asks */
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";

const [a, b, c, mode, sd] = process.argv.slice(2), n = Number(a), D = Number(b), perMin = Number(c);
const s = new Sim(Number(sd ?? 81)), { w } = s; s.slotMs = [240, 240];
const l: any[] = []; for (let i = 0; i < D + 2; i++) l.push(await s.market(`T${i}`, 50_000));
const dry = l.slice(0, D), well = l.slice(D), there = Array.from({ length: n }, (_, i) => s.sit(dry[i % D], 101, i % (2 * D) < D, 9_000));
for (let i = 0; i < 20; i++) s.sit(well[i % 2], 60, i % 4 < 2, 9_000);
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(150); for (const x of dry) (x.l.feed as PushFeed).live = false; await s.run(80);

const at = new Map<any, number>(); let asks = 0;
if (mode === "dry") s.each.push((slot) => {
  if (slot % 5) return;
  for (const x of there) {
    if (slot - (at.get(x) ?? -1e9) <= 151) continue; const st = w.get(x.seat)!.data[6], id = { seat: x.seat, signer: x.kp.publicKey };
    if (w.send([...(st === 1 ? [ord.dropClose(x.pool.keys, id)] : []), ord.askClose(x.pool.keys, { ...id, qty: ord.ALL })], [x.kp]).ok) { at.set(x, slot); asks++; }
  }
});
await s.run(50); const took: number[] = [], from = k.asked, t0 = s.t;
for (let i = 0; i < 10; i++) {
  await s.run(17 + (i * 37) % 60); const x = s.sit(well[i % 2], 80, true, 9_000); await s.run(1);
  w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const q = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : q);
}
process.stdout.write(`${mode}: ${n} seats in ${D} market(s) without a price, helper ${perMin}: new owners elsewhere ${took.filter((x) => x < 152).length} of 10 filled (${took.join(" ")}); ${asks} asks there; ${(((k.asked - from) * 60_000) / (s.t - t0)).toFixed(0)} req/min; ${JSON.stringify(k.sends)} ${JSON.stringify(k.facts().closes)}\n`);
process.exit(0);
