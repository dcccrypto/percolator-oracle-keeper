/**
 * A market that ended is closed (Core CloseMarket) and launched again at the SAME address with a new relay and creator
 * (keeper#628 round 4 finding 4, attacker4-again.ts). Both Launcher records remain on chain: Helper, Saver, and Outsider
 * must all follow the newest record (`marketId`, then `launchSlot`) without a restart and after a restart in either getProgramAccounts order.
 */
import assert from "node:assert/strict";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import { U, core, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Nodes } from "../nodes.js";
import { Outsider } from "../outsider.js";
import { Sim, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 };

async function setupAgain(o: { perMin: number; seed: number; again: boolean; restart: boolean; gpaOrder?: "old-first" | "new-first"; withOutsider?: boolean }) {
  const s = new Sim(o.seed), { w } = s;
  s.slotMs = [240, 240];
  const made: Keypair[] = [], origGen = Keypair.generate;
  Keypair.generate = () => { const k = origGen(); made.push(k); return k; };
  const T0 = await s.market("T0", 50_000);
  const W = await (async () => {
    const origBuf = w.buffer;
    (w as any).buffer = () => undefined;
    try { return await s.market("W", 20_000, 0); } finally { (w as any).buffer = origBuf; }
  })();
  Keypair.generate = origGen;
  const key = made.find((y) => y.publicKey.equals(W.l.market))!;
  const beside = Array.from({ length: 6 }, (_, i) => s.sit(T0, 100, i % 2 === 0, 9_000));

  const saver = s.saver([s.node()], { perMin: 240 });
  let helper = s.saver([s.node()], { perMin: o.perMin, as: Helper });
  const outsiderStop = new AbortController();
  const outsider = o.withOutsider ? new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }) : null;
  if (outsider) void outsider.run(outsiderStop.signal);
  await s.run(100);

  // Wind down, resolve, and close W (0 buffer, so CloseMarket reclaims it)
  (W.l.feed as PushFeed).live = false;
  for (let i = 0; i < 200 && w.M(W.l.market).statusName === "Active"; i++) {
    w.pass(60_000);
    w.send([core.startWindDown(w.ids.percolator, { market: W.l.market })]);
  }
  await s.run(6_000, () => w.M(W.l.market).statusName === "Resolved");
  await s.run(400);
  w.must([core.closeMarket(w.ids.percolator, { market: W.l.market, rentTo: W.l.creator.publicKey })]);
  assert.equal(w.get(W.l.market), null, "first life must be closed");

  w.post(T0.l.feed as PushFeed, 1n * U);
  await s.run(100);

  // Relaunch W2 at the same market address (or fresh for control) with a new relay and creator
  const f = w.pushFeed("W2", U);
  let first = o.again;
  const g2 = Keypair.generate;
  Keypair.generate = () => { if (first) { first = false; return key; } return g2(); };
  const origMust = w.must.bind(w);
  if (o.again) {
    (w as any).must = (ixs: any[], ...rest: any[]) =>
      origMust(ixs.length === 3 && ixs[2].programId.equals(w.ids.insurance_module) ? ixs.slice(0, 2) : ixs, ...rest);
  }
  let l2: ReturnType<typeof w.launchUser>;
  try {
    l2 = w.launchUser(f);
  } finally {
    Keypair.generate = g2;
    (w as any).must = origMust;
  }
  if (o.again) assert.ok(l2.market.equals(W.l.market), "relaunch must reuse the closed market address");

  const orderHabit: Habit = o.gpaOrder ? {
    also: (m, a) => {
      if (m !== "getProgramAccounts" || !(a[0] as PublicKey).equals(w.ids.launcher)) return undefined;
      return (w.conn as any).getProgramAccounts(a[0], a[1]).then((r: any) => {
        const idOf = (x: any) => Number(Buffer.from(x.account.data).readBigUInt64LE(104));
        return { ...r, value: [...r.value].sort((x: any, y: any) => (o.gpaOrder === "old-first" ? idOf(x) - idOf(y) : idOf(y) - idOf(x))) };
      });
    },
  } : {};

  if (o.restart) {
    s.kill(helper);
    await s.run(5);
    helper = s.saver([s.node(orderHabit)], { perMin: o.perMin, as: Helper });
  }

  const priceSlots = await s.run(300, () => w.M(l2.market).markPrice > 0n);
  const priced = w.M(l2.market).markPrice > 0n;
  return { s, w, T0, l2, f, beside, saver, helper, outsider, outsiderStop, priced, priceSlots };
}

test("HELP_AGAIN_LIVE a market closed and relaunched at the same address gets its first price and all 6 on-chain closes without restarting helper, saver, or outsider", T, async (c) => {
  const x = await setupAgain({ perMin: 120, seed: 601, again: true, restart: false, withOutsider: true });
  const { s, w, l2, beside, helper, outsider, outsiderStop } = x;
  assert.equal(x.priced, true, "second life must be priced by helper");
  w.buffer(l2.market, 5_000n * U);
  const N = w.pool(l2, 50_000n * U);
  const us = Array.from({ length: 6 }, (_, i) => s.sit(N, 100, i % 2 === 0, 9_000));
  await s.run(5);

  const at = new Map<any, number>(), done = new Map<any, number>();
  s.each.push((n) => { for (const q of at.keys()) if (!done.has(q) && !s.open(q)) done.set(q, n - at.get(q)!); });
  for (const q of [...us, ...beside]) {
    w.must([ord.askClose(q.pool.keys, { seat: q.seat, signer: q.kp.publicKey, qty: ord.ALL })], [q.kp]);
    at.set(q, w.slot);
    await s.run(4);
  }
  await s.run(155, () => done.size === 12);
  outsiderStop.abort();

  c.diagnostic(`priced ${x.priceSlots}sl; there ${us.map((q) => done.get(q) ?? "-").join(" ")}; beside ${beside.map((q) => done.get(q) ?? "-").join(" ")}; sends ${JSON.stringify(helper.sends)}`);
  assert.equal(us.filter((q) => done.has(q)).length, 6);
  assert.equal(beside.filter((q) => done.has(q)).length, 6);
  assert.equal(helper.sends.refused, 0);
  assert.equal(w.conserved(), 0n);
  assert.equal(outsider!.verdict().code, 0, JSON.stringify(outsider!.verdict()));
});

for (const gpaOrder of ["old-first", "new-first"] as const) {
  test(`HELP_AGAIN_RESTART_${gpaOrder} after a restart with getProgramAccounts returning ${gpaOrder}, the second life gets its first price and all 6 closes`, T, async (c) => {
    const x = await setupAgain({ perMin: 60, seed: 601, again: true, restart: true, gpaOrder });
    const { s, w, l2, beside, helper } = x;
    assert.equal(x.priced, true, "second life must be priced after restart");
    w.buffer(l2.market, 5_000n * U);
    const N = w.pool(l2, 50_000n * U);
    const us = Array.from({ length: 6 }, (_, i) => s.sit(N, 100, i % 2 === 0, 9_000));
    await s.run(5);

    const done = new Set<any>();
    s.each.push(() => { for (const q of [...us, ...beside]) if (!s.open(q)) done.add(q); });
    for (const q of [...us, ...beside]) {
      w.must([ord.askClose(q.pool.keys, { seat: q.seat, signer: q.kp.publicKey, qty: ord.ALL })], [q.kp]);
      await s.run(4);
    }
    await s.run(155, () => done.size === 12);

    c.diagnostic(`order=${gpaOrder} priced ${x.priceSlots}sl; us=${us.filter((q) => done.has(q)).length}/6 beside=${beside.filter((q) => done.has(q)).length}/6 sends=${JSON.stringify(helper.sends)}`);
    assert.equal(us.filter((q) => done.has(q)).length, 6);
    assert.equal(beside.filter((q) => done.has(q)).length, 6);
    assert.equal(helper.sends.refused, 0);
    assert.equal(w.conserved(), 0n);
  });
}

test("SAVER_AGAIN_LIVE a running saver without restart detects the newer life of a relaunched market and closes under-margin positions there", T, async (c) => {
  const x = await setupAgain({ perMin: 120, seed: 602, again: true, restart: false });
  const { s, w, l2, saver, helper } = x;
  assert.equal(x.priced, true);
  s.kill(helper); // prove Saver itself switches from Life 1's stale place to Life 2 without a restart
  w.buffer(l2.market, 5_000n * U);
  const N = w.pool(l2, 50_000n * U);
  const longs = Array.from({ length: 3 }, () => s.sit(N, 1_000, true, 2_200));
  await s.run(40);
  // Crash price 30%: at 22% margin the longs fall below maintenance and must be closed by Saver
  s.price(N, 0.7);
  const closedIn = await s.run(600, () => longs.every((q) => !s.open(q)));
  c.diagnostic(`saver closed ${longs.filter((q) => !s.open(q)).length}/3 longs in ${closedIn} slots; saver sends=${JSON.stringify(saver.sends)}`);
  assert.ok(longs.every((q) => !s.open(q)), "saver failed to close under-margin positions on the second life");
  assert.equal(saver.sends.refused, 0);
  assert.equal(w.conserved(), 0n);
});
