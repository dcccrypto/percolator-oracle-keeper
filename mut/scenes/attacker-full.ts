/** Council seat "attacker", round 2, local simulator only. ONE market is lopsided: longs fill the pool up to its limit, so it may not be able to take over the shorts' part, and op 16 for a short is refused. The shorts there ask for a close of all. Ten owners in ANOTHER, balanced market ask one after the other. Are they filled?
 *  attacker-full.ts <shorts in the full market> <usd each> <rpm> <mode: full|room|silent> <owner usd> [seed] [again: 1]
 *  room (control): the same shorts and wishes, but the longs there leave room; silent: full, nobody asks there. again 1: the shorts ask again whenever a wish is over */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";

const [a, b, c, mode, d, sd, ag] = process.argv.slice(2), n = Number(a), usd = Number(b), perMin = Number(c), own = Number(d), again = ag !== "0";
const s = new Sim(Number(sd ?? 51)), { w } = s; s.slotMs = [240, 240];
const full = await s.market("T0", 50_000), well = await s.market("T1", 50_000);
const there = Array.from({ length: n }, () => s.sit(full, usd, false, 9_000)); let longs = 0;
if (mode !== "room") for (let part = 40_000; part > 5; ) {
  const x = w.sit(full, BigInt(Math.round(part * 1e6))), r = w.fill(x, true, BigInt(Math.round(part * 1e6)));
  if (!r.ok) part = Math.floor(part * 0.6); else longs += part;
} else for (let i = 0; i < n; i++) { s.sit(full, usd, true, 9_000); longs += usd; }
const us = Array.from({ length: 10 }, (_, i) => s.sit(well, own, i % 2 === 0, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(300);

const at = new Map<any, number>(); let asks = 0;
if (mode !== "silent") s.each.push((slot) => {
  if (slot % 5) return;
  for (const x of there) {
    if (!s.open(x) || (at.has(x) && !again)) continue;
    const st = w.get(x.seat)!.data[6], id = { seat: x.seat, signer: x.kp.publicKey }; if (st !== 0 && slot - (at.get(x) ?? -1e9) <= 151) continue;
    if (w.send([...(st === 1 ? [ord.dropClose(x.pool.keys, id)] : []), ord.askClose(x.pool.keys, { ...id, qty: ord.ALL })], [x.kp]).ok) { at.set(x, slot); asks++; }
  }
});
await s.run(20); const took: number[] = [], from = k.asked, t0 = s.t;
for (const x of us) {
  await s.run(7); w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]);
  const q = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : q);
}
process.stdout.write(`${mode}: ${n} shorts of $${usd} beside $${longs} long, helper ${perMin}: owners of $${own} elsewhere: ${took.filter((x) => x < 152).length} of 10 filled (${took.join(" ")}); ${asks} asks, ${there.filter((x) => s.open(x)).length} of ${n} still open there; ${(((k.asked - from) * 60_000) / (s.t - t0)).toFixed(0)} req/min; ${JSON.stringify(k.sends)} ${JSON.stringify(k.facts().closes)} ${s.lines.filter((x) => /REFUSED/.test(x)).slice(-1)}\n`);
process.exit(0);
