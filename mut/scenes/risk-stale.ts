/** Several markets, nobody attacks. In STALE of 8 markets the pushers stand still (feed.live=false) for 80 slots already; the owners there (N seats) ask to close; LATE slots later VICT owners of the healthy markets ask, one after the other.
 *  risk-stale.ts <perMin> <N waiting> <late> <stale|fresh|none> [usd of stale seats] [usd victims] */
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
const [perMin, N, late, how, uS = "100", uV = "60", gap = "20", seed = "22"] = process.argv.slice(2), s = new Sim(Number(seed)), { w } = s; s.slotMs = [240, 240];
const l = []; for (let i = 0; i < 8; i++) l.push(await s.market(`T${i}`, 50_000));
const A = Array.from({ length: Number(N) }, (_, i) => s.sit(l[i % 2]!, Number(uS), i % 4 < 2, 9_000)), V = Array.from({ length: 12 }, (_, i) => s.sit(l[2 + (i % 6)]!, Number(uV), i % 12 < 6, 9_000));
const ask = (x: any) => w.send([...(w.get(x.seat)!.data[6] === 1 ? [ord.dropClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey })] : []), ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok;
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin: Number(perMin), as: Helper }); await s.run(150);
if (how === "stale") for (const p of l.slice(0, 2)) (p.l.feed as PushFeed).live = false; await s.run(80);
let bad = 0; if (how !== "none") for (const x of A) if (!ask(x)) bad++; await s.run(Number(late));
const at = new Map<any, number>(), took = new Map<any, number>(); s.each.push((n) => { for (const [x, a] of at) if (!took.has(x) && !s.open(x)) took.set(x, n - a); });
for (const x of V) { if (!ask(x)) bad++; at.set(x, w.slot); await s.run(Number(gap)); } await s.run(160);
console.log(`${process.argv.slice(2).join(" ")}: victims ${took.size} of 12 filled after ${[...at.keys()].map((x) => took.get(x) ?? "OVER").join(" ")}; stale market's own closed ${A.filter((x) => !s.open(x)).length}/${A.length}; asks refused ${bad}; closes ${JSON.stringify((k.facts() as any).closes)}`); process.exit(0);
