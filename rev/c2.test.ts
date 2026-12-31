/** table 2: which worker sends what, when the first list becomes whole while it is being asked for */
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, type Habit } from "./sim.js";
const T = { skip: missingPush, timeout: 280_000 };
for (const seed of [23, 24, 25]) for (const takes of [-1]) test(`row ${seed} ${takes}`, T, async () => {
  const s = new Sim(seed), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000), seats = Array.from({ length: 8 }, () => s.sit(p, 200, true, 9_000)); s.saver([s.node()]);
  const hidden = w.launchUser(feed), honest = s.node() as any; let whole = false, held = 0; const box: { h?: any } = {}, gone = async () => { const x = box.h?.is[0]; if (takes >= 0) return s.clock.sleep(takes); if (!x?.onward || box.h.at === 1) return s.clock.sleep(100); held++; for (let i = 0; i < 140 && box.h.at === 0; i++) await s.clock.sleep(100); };
  const omits: Habit = { also: (method, a) => (method === "getProgramAccounts" && a[0].equals(s.pins.launcher) ? gone().then(() => honest.getProgramAccounts(a[0], a[1])).then((r: any) => ({ ...r, value: whole || box.h?.at === 1 ? r.value : r.value.filter((x: any) => !Buffer.from(x.account.data).subarray(40, 72).equals(hidden.market.toBuffer())) })) : undefined) };
  let late = 0; const kinds: string[] = [];
  class Seen extends Helper { end?: AbortSignal; override run(stop: AbortSignal) { this.end = stop; return super.run(stop); } }
  (Seen.prototype as any).hand = function (this: any, ...a: any[]) { if (this.end?.aborted) { late++; kinds.push(a[0].map((i: any) => `${i.programId.toBase58().slice(0, 4)}:${i.data[0]}`).join("+")); } return (Helper.prototype as any).hand.apply(this, a); };
  const h = s.saver([omits, {}].map((x) => s.node(x)), { perMin: 60, as: Seen }); box.h = h; s.each.push(() => { if (h.at === 1) whole = true; });
  await s.run(400, () => held > 0); const t9 = w.slot; for (const x of seats) w.send([ord.askClose(p.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); await s.run(500);
  const says = (re: RegExp) => s.lines.filter((l) => re.test(l) && Number(l.split(" ")[0]) >= t9).length; console.log(`T2 wishes sent ${says(/SENT wish/)} refused ${says(/REFUSED/)} held ${held} seed ${seed} list takes ${takes}: at ${h.at}, sent by the one that was left ${late}: ${kinds.slice(0, 6).join(" | ")}; open ${seats.filter((x) => s.open(x)).length} of 8, conserved ${w.conserved()}, failed on chain ${w.landed.filter((x) => !x.ok).length}`);
});
