/**
 * Ten owners ask, one after the other, for a close of all that they have (op 15), at any price. Meanwhile a stranger asks with each of his seats for a close of ONE unit, and again as soon as that is done. How many of the ten does the helper fill before the wish ends?
 *   one-unit-wishes.ts <seats of the stranger> <his position in each, USD> <requests a minute of the helper> [silent]      silent: he has the seats and asks for nothing
 */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";

const n = Number(process.argv[2]), usd = Number(process.argv[3]), perMin = Number(process.argv[4]), silent = process.argv[5] === "silent", OWNERS = 10, OWN_USD = 100;
const s = new Sim(31), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000);
const his = Array.from({ length: n }, (_, i) => s.sit(p, usd, i % 2 === 0, 9_000)), owners = Array.from({ length: OWNERS }, (_, i) => s.sit(p, OWN_USD, i % 2 === 0, 9_000));
s.saver([s.node()], { perMin: 240 }); s.saver([s.node()], { perMin, as: Helper }); await s.run(100);

let wishes = 0, dropped = 0;
if (!silent) s.each.push((slot) => {
  if (slot % 5) return;
  for (const x of his) {
    const d = w.get(x.seat)!.data, own = { seat: x.seat, signer: x.kp.publicKey }; if (!s.open(x)) continue;
    if (d[6] === 0) { if (w.send([ord.askClose(x.pool.keys, { ...own, qty: 1n })], [x.kp]).ok) wishes++; }
    else if (d[6] === 1 && slot - Number(d.readBigUInt64LE(128)) > 151 && w.send([ord.dropClose(x.pool.keys, own)], [x.kp]).ok) dropped++;
  }
});
await s.run(200); const took: number[] = [], from = w.slot, had = wishes, gone = dropped; let ended = 0;
for (const x of owners) { w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const k = await s.run(152, () => !s.open(x)); if (s.open(x)) ended++; else took.push(k); }
const min = ((w.slot - from) * 0.24) / 60, sol = ((wishes - had + dropped - gone) * 5_000) / 1e9;
process.stdout.write(`stranger with ${n} seats of $${usd} ${silent ? "is silent" : "asks"}, helper ${perMin} a minute: ${took.length} of ${OWNERS} owners filled (after ${took.sort((a, b) => a - b).join(" ")} slots), ${ended} ended unfilled${silent ? "" : `; he made ${wishes - had} wishes in ${min.toFixed(1)} minutes for ${sol.toFixed(4)} SOL of fees, and still has ${his.filter((x) => s.open(x)).length} of ${n} positions`}\n`);
process.exit(0);
