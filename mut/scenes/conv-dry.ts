/** Nobody attacks: the pushers of some markets have no young price, N owners there ask for a close of all, and again when it is over; ten owners in two good markets ask one after the other.
 *  conv-dry.ts <N> <usd of each of N> <perMin> <dry 0|1> <dead markets>   (dry 0 = control: the same with young prices everywhere) */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Seat } from "../../rewrite/e2e/seatworld.js";
import { Helper } from "../helper.js";
import { Sim, seeded } from "./sim.js";

const [N, usd, perMin, dry, dead] = process.argv.slice(2).map(Number) as [number, number, number, number, number];
const s = new Sim(41); s.slotMs = [240, 240];
const good = [await s.market("G0", 50_000), await s.market("G1", 50_000)], bad: typeof good = [];
for (let i = 0; i < dead; i++) bad.push(await s.market(`D${i}`, 50_000));
const his = Array.from({ length: N }, (_, i) => s.sit(bad[i % dead]!, usd, i % (2 * dead) < dead, 9_000));
const us = Array.from({ length: 10 }, (_, i) => s.sit(good[i % 2]!, 60, i % 4 < 2, 9_000));
s.saver([s.node()], { perMin: 240 });
const k = s.saver([s.node()], { perMin, as: Helper });
await s.run(200);
if (dry) for (const b of bad) (b.l.feed as PushFeed).live = false;
await s.run(100);
const ask = (x: Seat) => s.w.send([...(s.w.get(x.seat)!.data[6] === 1 ? [ord.dropClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey })] : []), ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok;
const at = new Map<Seat, number>(); let asks = 0, no = 0;
s.each.push((slot) => { if (slot % 5 === 0) for (const x of his) if (s.open(x) && slot - (at.get(x) ?? -1e9) > 151) { if (ask(x)) { at.set(x, slot); asks++; } else no++; } });
await s.run(30);
const dice = seeded(9), took: number[] = [];
for (const x of us) { await s.run(5 + Math.floor(dice() * 40)); if (!ask(x)) { took.push(-1); continue; } const n = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : n); }
console.log(`N=${N} usd=${usd} ${perMin}/min dry=${dry} dead=${dead}: filled after ${took.sort((a, b) => a - b).join(" ")}; ${took.filter((x) => x === 152).length} of 10 ran out; asks ${asks} (not taken ${no}), still open of the N ${his.filter((x) => s.open(x)).length}; ${JSON.stringify((k.facts() as any).closes)}`);
process.exit(0);
