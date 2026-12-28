/**
 * Twelve owners ask, one after the other, for a close of all that they have (op 15), at any price. Beside their market there are others that were launched and that nobody trades. How many of the twelve does the helper fill before the wish ends?
 *   launched-markets.ts <other markets> <requests a minute of the helper>
 */
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, U, seeded } from "./sim.js";

const n = Number(process.argv[2]), perMin = Number(process.argv[3]), OWNERS = 12;
const s = new Sim(33), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), owners = Array.from({ length: OWNERS }, (_, i) => s.sit(p, 300, i % 2 === 0, 9_000));
const feeds = [1, 2, 3].map((i) => w.pushFeed(`F${i}`, U)); for (let i = 0; i < n; i++) w.launchUser(feeds[i % 3]!);
s.saver([s.node()], { perMin: 240 }); s.saver([s.node()], { perMin, as: Helper });
// (the prices of the other markets go up and down by 0.4 % every 60 slots, 14 s)
let px = 1; s.each.push((slot) => { if (slot % 60) return; px *= slot % 120 ? 1.004 : 1 / 1.004; for (const f of feeds) w.post(f as PushFeed, BigInt(Math.round(px * 1e6))); });
await s.run(1_500); const looks = () => (s.savers[1]!.is.is[0] as any).stats.looks as number;

const took: number[] = [], dice = seeded(3), from = w.slot, before = looks(); let ended = 0;
for (const x of owners) { await s.run(10 + Math.floor(dice() * 80)); w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const k = await s.run(152, () => !s.open(x)); if (s.open(x)) ended++; else took.push(k); }
const slots = w.slot - from, seen = looks() - before, l = w.launchUser(feeds[0]!), first = await s.run(1_500, () => w.M(l.market).markPrice > 0n);
process.stdout.write(`${n} other markets, helper ${perMin} a minute: ${took.length} of ${OWNERS} owners filled (after ${took.sort((a, b) => a - b).join(" ")} slots), ${ended} ended unfilled; a look every ${Math.round(slots / Math.max(1, seen))} slots; a new market has its first price after ${first} slots\n`);
process.exit(0);
