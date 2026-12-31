/** The first node of the helper leaves one market out of the launcher's list, from its start on: the helper never knew it, and the list is not empty. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
for (const nodes of ["the second is good", "there is no other", "both do it"] as const) test(`SHORT_PART a list with one market left out; ${nodes}`, T, async (c) => {
  const s = new Sim(23), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000), seats = Array.from({ length: 3 }, () => s.sit(p, 500, true, 9_000)); s.saver([s.node()]);
  const hidden = w.launchUser(feed), honest = s.node() as any;
  const omits: Habit = { also: (method, a) => (method === "getProgramAccounts" && a[0].equals(s.pins.launcher) ? honest.getProgramAccounts(a[0], a[1]).then((r: any) => ({ ...r, value: r.value.filter((x: any) => !Buffer.from(x.account.data).subarray(40, 72).equals(hidden.market.toBuffer())) })) : undefined) };
  const h = s.saver(nodes === "there is no other" ? [s.node(omits)] : [s.node(omits), s.node(nodes === "both do it" ? omits : {})], { perMin: 60, as: Helper });
  await s.run(30); assert.ok(s.lines.some((x) => /LIST short/.test(x)), "told at the first list"); await s.run(570);
  const took: string[] = []; for (const x of seats) { w.must([ord.askClose(p.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const n = await s.run(160, () => !s.open(x)); took.push(s.open(x) ? "not filled" : String(n)); }
  const priced = w.M(hidden.market).markPrice > 0n, anew = s.lines.filter((x) => /begun anew/.test(x)).length; c.diagnostic(`closes filled after: ${took.join(", ")} slots; the market left out has ${priced ? "a price" : "no price"}; begun anew: ${anew}`);
  assert.ok(!took.includes("not filled")); assert.equal(priced, nodes === "the second is good");
  if (nodes === "the second is good") { assert.equal(h.at, 1); assert.equal(anew, 1); } else if (nodes === "there is no other") assert.equal(anew, 0); else assert.ok(anew >= 2, `${anew}`);
});
