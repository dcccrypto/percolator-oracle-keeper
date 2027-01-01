/** A node refuses every mark transaction that has the close of a winner in it, so only the other way lands. The mark has to follow its price about as before #641's new count (council, round 1: 31 % behind at most then, 39 % with a count that our own landing begins anew). */
import assert from "node:assert/strict";
import { Transaction } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { prime } from "./machine.js";
import { Sim, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 }, U = 1_000_000n;
for (const cranks of [false, true]) test(`MARK_OTHER the usual way of a mark is refused${cranks ? ", and somebody else cranks every 39 slots" : ""}`, T, async (c) => {
  const s = new Sim(3), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), him = s.sit(p, 9_000, true, 20_000), his = s.sit(p, 9_000, false, 20_000);
  const leg = () => w.P(p.lp).legs.find((x) => x.rawBasis > 0n), mark = () => Number(w.M(p.l.market).markPrice) / 1e6, relay = s.pins.feedRelay!, rc = s.pins.riskController!;
  let start = Infinity, other = 0;
  const h: Habit = { also: (m, a) => { if (m !== "sendTransaction" || w.slot <= start) return undefined; const ix = Transaction.from(a[0]).instructions; if (!ix.some((i) => i.programId.equals(relay))) return undefined; if (ix.some((i) => i.programId.equals(rc) && i.data[0] === 16)) throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 4: custom program error: 0x3d8"), { logs: [] }); other++; return undefined; } };
  s.saver([s.node(h)], { perMin: 240 }); await s.run(60); for (let i = 0, l = leg(); i < 6 && l; i++, l = leg()) w.fill(l.side === 1 ? his : him, l.side !== 1, l.rawBasis, true); prime(s, p, 0.25); await s.run(20);
  let px = mark(), gap = 0; start = w.slot;
  s.each.push((slot) => { if (slot % 15 === 1) s.price(p, (px *= 1 + 15 / 1_500)); if (cranks && (slot - start) % 39 === 0) w.send([crankOf(w, p.l)]); gap = Math.max(gap, px / mark() - 1); });
  await s.run(700); c.diagnostic(`${(100 * gap).toFixed(1)} % behind at most; the other way was sent ${other} times`); assert.ok(other > 0); assert.ok(gap <= (cranks ? 0.22 : 0.34), `${gap}`);
});
