/** The first node of the helper leaves one market out of the launcher's list, from its start on: the helper never knew it, and the list is not empty. It goes to another node only if that one shows the whole list. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
for (const nodes of ["the second is good", "there is no other", "both do it", "the second gives no list", "the second gives no accounts", "the third is good", "the second gives no list of seats", "the second gives no list of records"] as const) test(`SHORT_PART a list with one market left out; ${nodes}`, T, async (c) => {
  const s = new Sim(23), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000), seats = Array.from({ length: 3 }, () => s.sit(p, 500, true, 9_000)); s.saver([s.node()]);
  const hidden = w.launchUser(feed), honest = s.node() as any;
  const omits: Habit = { also: (method, a) => (method === "getProgramAccounts" && a[0].equals(s.pins.launcher) ? honest.getProgramAccounts(a[0], a[1]).then((r: any) => ({ ...r, value: r.value.filter((x: any) => !Buffer.from(x.account.data).subarray(40, 72).equals(hidden.market.toBuffer())) })) : undefined) };
  const refuses: Habit = { also: (method, a) => { if (method === "getProgramAccounts" && a[0].equals(s.pins.launcher)) throw new Error("403 this method is not allowed"); return undefined; } };
  const mute: Habit = { also: (method) => { if (method === "getMultipleAccounts") throw new Error("503 Service Unavailable"); return undefined; } };
  const seatless: Habit = { also: (method, a) => { if (method === "getProgramAccounts" && a[0].equals(s.pins.percolator)) throw new Error("403 excluded from account secondary indexes"); return undefined; } };
  const recordless: Habit = { also: (method, a) => { if (method === "getProgramAccounts" && a[0].equals(s.pins.riskController)) throw new Error("403 this method is not allowed"); return undefined; } };
  const rest: Habit[] = nodes === "there is no other" ? [] : nodes === "the third is good" ? [refuses, {}] : [nodes === "both do it" ? omits : nodes === "the second gives no list" ? refuses : nodes === "the second gives no accounts" ? mute : nodes === "the second gives no list of seats" ? seatless : nodes === "the second gives no list of records" ? recordless : {}];
  const h = s.saver([omits, ...rest].map((x) => s.node(x)), { perMin: 60, as: Helper });
  await s.run(600); assert.ok(s.lines.some((x) => /LIST short/.test(x)));
  const took: string[] = []; for (const x of seats) { w.must([ord.askClose(p.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const n = await s.run(160, () => !s.open(x)); took.push(s.open(x) ? "not filled" : String(n)); }
  const priced = w.M(hidden.market).markPrice > 0n, anew = s.lines.filter((x) => /begun anew/.test(x)).length; c.diagnostic(`closes filled after: ${took.join(", ")} slots; the market left out has ${priced ? "a price" : "no price"}; begun anew: ${anew}`);
  assert.ok(!took.includes("not filled")); const leaves = nodes === "the second is good" || nodes === "the third is good"; assert.equal(priced, leaves);
  assert.equal(h.at, leaves ? rest.length : 0); assert.equal(anew, leaves ? 1 : 0); // (straight to the one that showed the whole list)
});

for (const how of ["its round is still running", "closes are queued", "its last list comes late, and whole"] as const) test(`SHORT_LEFT the helper that is left for a short list starts no further transaction, also when ${how}`, T, async (c) => {
  const slow = how === "its round is still running", lately = how === "its last list comes late, and whole", s = new Sim(23), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000), seats = Array.from({ length: slow ? 1 : 16 }, () => s.sit(p, slow ? 500 : 200, true, 9_000)); s.saver([s.node()]);
  const hidden = w.launchUser(feed), honest = s.node() as any;
  let whole = false;
  const omits: Habit = { also: (method, a) => (!whole && method === "getProgramAccounts" && a[0].equals(s.pins.launcher) ? honest.getProgramAccounts(a[0], a[1]).then((r: any) => ({ ...r, value: r.value.filter((x: any) => !Buffer.from(x.account.data).subarray(40, 72).equals(hidden.market.toBuffer())) })) : undefined) };
  let late = 0, held = 0;
  const ask = () => { for (const x of seats) w.must([ord.askClose(p.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); };
  class Seen extends Helper { private end?: AbortSignal; override run(stop: AbortSignal) { this.end = stop; return super.run(stop); }
    override async see(near: Parameters<Helper["see"]>[0]) { await super.see(near); if (slow && this.onward) { held++; await s.clock.sleep(30_000); } } }
  // (every transaction goes through `hand`)
  (Seen.prototype as any).hand = function (this: any, ...a: unknown[]) { if (this.end?.aborted) late++; return (Helper.prototype as any).hand.apply(this, a); };
  // the list that the helper asks for while it is short comes only when the worker has been left, and then it is whole
  if (lately) (Seen.prototype as any).launched = async function (this: any) { if (this.onward && !held) { held++; while (!this.end.aborted) await s.clock.sleep(1_000); whole = true; ask(); } return (Helper.prototype as any).launched.apply(this); };
  const h = s.saver([omits, {}].map((x) => s.node(x)), { perMin: 60, as: Seen });
  await s.run(slow || lately ? 600 : 152); if (!slow) { if (!lately) ask(); await s.run(300, () => seats.every((x) => !s.open(x))); }
  c.diagnostic(`held ${held} rounds, ${seats.filter((x) => s.open(x)).length} of ${seats.length} open, transactions after being left: ${late}`); assert.equal(h.at, 1); assert.ok(!(slow || lately) || held >= 1); assert.ok(slow || seats.every((x) => !s.open(x))); assert.equal(late, 0);
});
test("SHORT_SEATS a node with a whole list of markets whose list of seats leaves out one that holds a position is not gone to", T, async (c) => {
  const s = new Sim(23), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000), seats = Array.from({ length: 3 }, () => s.sit(p, 500, true, 9_000)); s.saver([s.node()]);
  const hidden = w.launchUser(feed), honest = s.node() as any;
  const omits: Habit = { also: (method, a) => (method === "getProgramAccounts" && a[0].equals(s.pins.launcher) ? honest.getProgramAccounts(a[0], a[1]).then((r: any) => ({ ...r, value: r.value.filter((x: any) => !Buffer.from(x.account.data).subarray(40, 72).equals(hidden.market.toBuffer())) })) : undefined) };
  const one: Habit = { also: (method, a) => (method === "getProgramAccounts" && a[0].equals(s.pins.percolator) ? honest.getProgramAccounts(a[0], a[1]).then((r: any) => ({ ...r, value: r.value.filter((x: any) => x.pubkey.toBase58() !== seats[0].pfl.toBase58()) })) : undefined) };
  const h = s.saver([omits, one].map((x) => s.node(x)), { perMin: 60, as: Helper });
  await s.run(600); c.diagnostic(`at node ${h.at + 1}`); assert.ok(s.lines.some((x) => /LIST short/.test(x))); assert.equal(h.at, 0); assert.ok(seats.every((x) => s.open(x)));
});
