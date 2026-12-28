/** Council seat "attacker", local simulator only. In ONE market the pushers have no young price. Seats there ask for a close of all (nobody can fill that now). Ten owners in ANOTHER market, whose price is young, ask one after the other. Are they filled?
 *  attacker-dry.ts <seats in the dry market> <usd each> <rpm> <mode: dry|live|silent|end> <owner usd> [seed]
 *  dry: its price stopped; live: the same wishes, its price is young; silent: its price stopped, nobody asks there */
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";

const [a, b, c, mode, d, sd] = process.argv.slice(2), n = Number(a), usd = Number(b), perMin = Number(c), own = Number(d), OWNERS = 10;
const s = new Sim(Number(sd ?? 51)), { w } = s; s.slotMs = [240, 240];
const dry = await s.market("T0", 50_000), well = await s.market("T1", 50_000);
const there = Array.from({ length: n }, (_, i) => s.sit(dry, usd, i % 2 === 0, 9_000)), us = Array.from({ length: OWNERS }, (_, i) => s.sit(well, own, i % 2 === 0, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(200);
if (mode !== "live") (dry.l.feed as PushFeed).live = false; await s.run(100);

const at = new Map<any, number>(); let asks = 0;
if (mode !== "silent") s.each.push((slot) => {
  if (slot % 5) return;
  for (const x of there) {
    if (!s.open(x)) continue; const st = w.get(x.seat)!.data[6], id = { seat: x.seat, signer: x.kp.publicKey }; if (st !== 0 && slot - (at.get(x) ?? -1e9) <= 151) continue;
    if (w.send([...(st === 1 ? [ord.dropClose(x.pool.keys, id)] : []), ord.askClose(x.pool.keys, { ...id, qty: ord.ALL })], [x.kp]).ok) { at.set(x, slot); asks++; }
  }
});
await s.run(100); const took: number[] = [], from = w.slot;
for (const x of us) {
  await s.run(7); w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]);
  const q = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : q);
}
process.stdout.write(`${mode}: ${n} seats of $${usd} in the first market, helper ${perMin} a minute; owners of $${own} in the second, price young: ${took.filter((x) => x < 152).length} of ${OWNERS} filled, ${took.filter((x) => x === 152).length} ran out (${took.join(" ")}); ${asks} asks in the first within ${w.slot - from + 100} slots, ${there.filter((x) => s.open(x)).length} of ${n} positions still open there; health ${JSON.stringify(k.facts().closes)}\n`);
process.exit(0);
