/** What a second copy of a close does to an owner's own request on the chain (the controller is the one on devnet). A measurement: it prints, and asserts only conservation. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { ALL, askClose, closeWinner, fresh, settleClose } from "../../rewrite/vendor/companions/orders.js";
import { prime } from "./machine.js";
import { Sim } from "./sim.js";

const T = { skip: missingPush, timeout: 120_000 };
const state = (s: Sim, x: Seat) => s.w.get(x.seat)!.data[6], left = (s: Sim, x: Seat) => s.w.P(x).legs.reduce((n, l) => n + l.rawBasis, 0n);
const NAME = ["ended", "his request stands", "the pool is closing him"];

/** a pool past its stop with one winner (long) and one loser; the winner then asks on the chain with a lowest price of `worst`, and the price is `now` */
async function stage(seed: number, worst: bigint, now: number) {
  const s = new Sim(seed), { w } = s;
  s.slotMs = [240, 240];
  const p: Pool = await s.market("T0", 50_000), him = s.sit(p, 9_000, true, 20_000), other = s.sit(p, 8_000, false, 20_000);
  prime(s, p, 0.25);
  const asked = w.send([askClose(p.keys, { seat: him.seat, signer: him.kp.publicKey, qty: ALL, worst })], [him.kp]);
  assert.ok(asked.ok, `ask ${asked.code}`);
  for (let i = 0; i < 18; i++) w.pass(240);
  s.price(p, now);
  return { s, w, p, him, other };
}
const poolPart = (p: Pool, x: Seat, only = true) => [fresh(p.keys, p.keys.lpPortfolio), fresh(p.keys, x.pfl), settleClose(p.keys, { seat: x.seat, portfolio: x.pfl, relayCfg: p.l.relay, price: p.l.feed.key, poolPart: only })];

// the two ways a saver sends this close: its own job (work.ts "fill"), and in front of a price crank (work.ts `ahead`). Both were built before the first landed.
for (const [name, worst] of [["a limit that is not met", 1_400_000n], ["the page's limit", 900_000n]] as const)
  for (const [first, second] of [["fill", "fill"], ["fill", "ahead"], ["ahead", "fill"], ["ahead", "ahead"]] as const)
    test(`DUP_POOL ${first} then ${second}, ${name}`, T, async (c) => {
      const { s, w, p, him, other } = await stage(3, worst, 1.05);
      assert.ok(w.send([closeWinner(p.keys, { seat: him.seat, portfolio: him.pfl })]).ok);
      w.send([fresh(p.keys, other.pfl)]);
      const tx = { fill: poolPart(p, him), ahead: [closeWinner(p.keys, { seat: him.seat, portfolio: him.pfl }), fresh(p.keys, him.pfl), poolPart(p, him)[2]] };
      const at = [state(s, him)], size = [left(s, him)], res: string[] = [];
      for (const how of [first, second]) { const r = w.send(tx[how]); res.push(r.ok ? "landed" : `refused ${r.code}`); at.push(state(s, him)); size.push(left(s, him)); w.pass(240); }
      c.diagnostic(`${res.join(", ")}; ${at.map((x) => NAME[x]).join(" -> ")}; contracts ${size.join(" -> ")}`);
      assert.equal(w.conserved(), 0n);
    });

test("ONE_PAST a single close that lands after the price passed the limit (no second keeper)", T, async (c) => {
  const { s, w, p, him } = await stage(4, 1_000_000n, 0.98);
  const r = w.send(poolPart(p, him, false));
  c.diagnostic(`ok=${r.ok} ${r.code ?? ""}; seat: ${NAME[state(s, him)]}; contracts left ${left(s, him)}`);
  assert.equal(w.conserved(), 0n);
});

