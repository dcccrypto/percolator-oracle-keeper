/**
 * A market that ended is closed (Core CloseMarket) and launched again at the SAME address with a new relay and creator
 * (keeper#628 round 4 finding 4, attacker4-again.ts). Both Launcher records remain on chain. Run here, on the programs:
 *   without a restart      the helper prices it and closes for those who ask, the outsider reads the new life, the saver closes under margin
 *   after a restart        of the helper, the saver and a new outsider, with the records in either getProgramAccounts order
 *   the full keeper        follows it, and still serves it after a restart
 * What else an address can hold after a close (lamports, a market of another dex, the same creator again) is in ../reuse.test.ts, on a fake node.
 */
import assert from "node:assert/strict";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { PushWorld, USER_TERMS, missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import { FR, OLD, U, core, test } from "../../rewrite/e2e/world.js";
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
  const watch = (habit: Habit = {}) => { const x = new Outsider({ nodes: new Nodes([s.node(habit)], s.clock), pins: s.pins, log: () => undefined }); void x.run(outsiderStop.signal); return x; };
  let outsider = o.withOutsider && !o.restart ? watch() : null;
  let running = saver;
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

  const relaunched = w.slot;
  if (o.restart) {
    s.kill(helper); s.kill(saver);
    await s.run(5);
    helper = s.saver([s.node(orderHabit)], { perMin: o.perMin, as: Helper });
    running = s.saver([s.node(orderHabit)], { perMin: 240 });
    if (o.withOutsider) outsider = watch(orderHabit);
  }

  const priceSlots = await s.run(300, () => w.M(l2.market).markPrice > 0n);
  const priced = w.M(l2.market).markPrice > 0n;
  return { s, w, T0, l2, f, beside, saver: running, helper, outsider, outsiderStop, priced, priceSlots, relaunched };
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
  sawSecondLife(x);
});

/** the outsider has the newer record of the address, and has read the market since it was launched again */
function sawSecondLife({ w, l2, outsider, relaunched }: Awaited<ReturnType<typeof setupAgain>>): void {
  const k = l2.market.toBase58(), place = outsider!.places.get(k), read = outsider!.read.get(k);
  assert.equal(place?.marketId, w.M(l2.market).marketId);
  assert.ok(read && read.slot > relaunched, `read in slot ${read?.slot}, launched again in ${relaunched}`);
}

for (const gpaOrder of ["old-first", "new-first"] as const) {
  test(`HELP_AGAIN_RESTART_${gpaOrder} after a restart with getProgramAccounts returning ${gpaOrder}, the second life gets its first price and all 6 closes`, T, async (c) => {
    const x = await setupAgain({ perMin: 60, seed: 601, again: true, restart: true, gpaOrder, withOutsider: true });
    const { s, w, l2, beside, helper, outsiderStop } = x;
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
    outsiderStop.abort();
    sawSecondLife(x);

    c.diagnostic(`order=${gpaOrder} priced ${x.priceSlots}sl; us=${us.filter((q) => done.has(q)).length}/6 beside=${beside.filter((q) => done.has(q)).length}/6 sends=${JSON.stringify(helper.sends)}`);
    assert.equal(us.filter((q) => done.has(q)).length, 6);
    assert.equal(beside.filter((q) => done.has(q)).length, 6);
    assert.equal(helper.sends.refused, 0);
    assert.equal(w.conserved(), 0n);
  });
}

for (const [name, restart, gpaOrder] of [["LIVE", false, undefined], ["RESTART_old-first", true, "old-first"], ["RESTART_new-first", true, "new-first"]] as const)
  test(`SAVER_AGAIN_${name} a ${restart ? "restarted" : "running"} saver finds the newer life of a relaunched market and closes under-margin positions there`, T, async (c) => {
    const x = await setupAgain({ perMin: 120, seed: 602, again: true, restart, gpaOrder });
    const { s, w, l2, saver, helper } = x;
    assert.equal(x.priced, true);
    s.kill(helper); // what closes from here on is the saver's own work (nobody held a position in the first life, so no old place of it is tested here: reuse.test.ts does that)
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

test("KEEPER_AGAIN_LIVE the full keeper follows a market that is launched again at the same address, and after a restart closes under-margin positions there", T, async (c) => {
  const w = new PushWorld(OLD), taker = w.taker(100_000n * U), made: Keypair[] = [], gen = Keypair.generate;
  const start = () => w.keeper({ userTakers: [taker.pfl], env: { LEAN_USER_SHARE: "90" } });
  const launch = (feed: PushFeed, make: () => Keypair) => { Keypair.generate = make; try { return w.launchIxs(feed, { terms: USER_TERMS, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); } finally { Keypair.generate = gen; } };
  let k = start(); await w.run(k, 5_000);

  const f = w.pushFeed("ONE", U), x1 = launch(f, () => { const y = gen(); made.push(y); return y; });
  w.must(x1.first, x1.signers); w.must(x1.second.slice(0, 2), x1.second_);
  const id = x1.l.market, key = made.find((y) => y.publicKey.equals(id))!;
  await w.run(k, 60_000, () => w.M(id).markPrice > 0n); assert.ok(w.M(id).markPrice > 0n, "first life priced");

  f.live = false; for (let i = 0; i < 300 && w.M(id).statusName === "Active"; i++) { w.pass(60_000); w.send([core.startWindDown(w.ids.percolator, { market: id })]); }
  await w.run(k, 60_000, () => w.M(id).statusName === "Resolved"); if (w.M(id).statusName !== "Resolved") w.must([core.resolveMarket(w.ids.percolator, { market: id })]);
  w.must([core.closeMarket(w.ids.percolator, { market: id, rentTo: x1.l.creator.publicKey })]); await w.run(k, 20_000);

  const g = w.pushFeed("TWO", 2n * U); let first = true;
  const x2 = launch(g, () => { if (first) { first = false; return key; } return gen(); }), l2 = x2.l; assert.ok(l2.market.equals(id), "the same address");
  w.must(x2.first, x2.signers); w.must(x2.second.slice(0, 2), x2.second_); w.launched.push(l2);
  const ms = await w.run(k, 120_000, () => w.M(id).markPrice > 0n); assert.equal(w.M(id).markPrice, 2n * U, "second life priced, without a restart");

  w.buffer(id, 5_000n * U); const rc = w.controller(l2, 50_000n * U, { lLaunch: 200n, lev: [300n, 400n, 500n] }); await w.run(k, 10_000);
  const longs = [0, 1].map(() => w.trader(110n * U)); for (const t of longs) { const r = w.order(l2, rc, t, true, 100n * U); assert.ok(r.ok, `${r.code} ${r.logs.slice(-3).join(" | ")}`); }
  k = start(); await w.run(k, 20_000); assert.ok(k.served.get(id.toBase58())?.cfg.equals(l2.relay), "after a restart the newer record");
  w.post(g, (2n * U * 45n) / 100n);
  const open = () => longs.filter((t) => w.P(t).legs.some((y) => y.market.equals(id) && y.rawBasis > 0n)).length;
  const closedMs = await w.run(k, 1_200_000, () => open() === 0);
  c.diagnostic(`second launch priced in ${ms} ms; after a fall of 55 %: ${2 - open()} of 2 longs closed in ${closedMs} ms`);
  assert.equal(open(), 0); assert.equal(w.conserved(), 0n);
});
