/** The price that an owner can be filled at is there only now and then. Nobody attacks, 4 markets, 12 owners, good node. risk2-window.ts <perMin> <limit|resume|control> <up slots> <down slots> <seed> [slot ms]
 *  limit: all are long and ask for all with a worst price 0.8 % under 1.00; the price is 0.985 for <down> slots and 1.00 for <up> slots in turns. control: the same without a worst price.
 *  resume: at any price; the pushers stand still, they come back <up> slots after he asked and stay */
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
/* SOON=1: only the pause is changed: 4 s while any wish stands, also one that nobody can fill now (to show the cause) */ if (process.env.SOON) { const p = Helper.prototype as any, o = p.order; p.order = function (x: any) { const r = o.call(this, x); return { ...r, soon: r.soon || r.l.length > 0 }; }; }
const [pm, how, up_, down_, seed, ms = "240"] = process.argv.slice(2), up = Number(up_), down = Number(down_), s = new Sim(Number(seed)), { w } = s; s.slotMs = [Number(ms), Number(ms)];
const l = []; for (let i = 0; i < 4; i++) l.push(await s.market(`T${i}`, 50_000)); const all = Array.from({ length: 12 }, (_, i) => s.sit(l[i % 4]!, 100, true, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin: Number(pm), as: Helper }); await s.run(200 + Number(seed) % 17);
const res: (number | string)[] = []; const asked = k.asked, t0 = s.t;
if (how === "resume") for (const x of all) { const f = x.pool.l.feed as PushFeed; f.live = false; await s.run(75 + Math.floor(s.dice() * 40)); const ok = w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]).ok; const a = w.slot; await s.run(up); f.live = true; await s.run(152 - up, () => !s.open(x)); res.push(!ok ? "NO" : s.open(x) ? "OVER" : w.slot - a); await s.run(30); }
else { let n = 0, hi = false; s.each.push(() => { if (n-- > 0) return; hi = !hi; n = (hi ? up : down) - 1; for (const p of l) s.price(p, hi ? 1 : 0.985); }); await s.run(100);
  for (const x of all) { await s.run(Math.floor(s.dice() * (up + down))); const ok = w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL, ...(how === "limit" ? { worst: 992_000n } : {}) })], [x.kp]).ok; const a = w.slot; await s.run(152, () => !s.open(x)); res.push(!ok ? "NO" : s.open(x) ? "OVER" : w.slot - a); await s.run(10); } }
console.log(`[${process.argv.slice(2).join(" ")}] filled ${res.filter((x) => typeof x === "number").length} of 12 after ${res.join(" ")}; ${Math.round(((k.asked - asked) * 60_000) / (s.t - t0))} requests a minute; conserved ${w.conserved()}; ${JSON.stringify(k.sends)}`); process.exit(0);
