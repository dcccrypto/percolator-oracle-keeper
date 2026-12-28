/** Nobody attacks: the pushers of some markets have no young price, N owners there ask for a close of all, and again when it is over; their wishes spread over 150 slots; ten owners in two good markets ask 4 slots apart.
 *  conv-dry2.ts <N> <usd of each of N> <perMin> <dry 0|1> <dead markets> <again 0|1>   (dry 0 = control: the same with young prices everywhere) */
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
const more = Number(process.argv[7] ?? 1), at = new Map<Seat, number>(); let asks = 0; const zero = s.w.slot;
s.each.push((slot) => { his.forEach((x, i) => { const last = at.get(x); if (!s.open(x) || (last === undefined ? slot - zero < (i * 150) / N : !more || slot - last <= 151)) return; if (ask(x)) { at.set(x, slot); asks++; } }); });
await s.run(155);
const done = new Map<Seat, number>(), from = new Map<Seat, number>(); s.each.push((slot) => { for (const [x, f] of from) if (!done.has(x) && !s.open(x)) done.set(x, slot - f); });
for (const x of us) { if (ask(x)) from.set(x, s.w.slot); await s.run(4); }
await s.run(152, () => done.size === us.length);
const took = us.map((x) => done.get(x) ?? 999).sort((a, b) => a - b);
console.log(`N=${N} usd=${usd} ${perMin}/min dry=${dry} dead=${dead} again=${more}: ten owners in the good markets filled after ${took.join(" ").replaceAll("999", "never")}; asks of the N ${asks}, still open ${his.filter((x) => s.open(x)).length}; ${JSON.stringify((k.facts() as any).closes)}`);
process.exit(0);
