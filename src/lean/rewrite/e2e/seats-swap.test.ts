/** Two of the three price seats move off the first home, and back, on the real push_feed.so: three keys are live after every transaction and no single home or seat lost stops the price. */
import assert from "node:assert/strict";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { planAdd, planCancel, planSwap, setView } from "../../pushfeed/seats.ts";
import * as PF from "../vendor/companions/pushfeed.js";
import { PushWorld, missingPush, type PushFeed } from "./pushworld.js";
import { OLD, U, test } from "./world.js";

const skip = missingPush;
test("the set change: three live keys after every transaction, a quorum of any two, the dead home included, and the way back", { skip }, () => {
  const w = new PushWorld(OLD), f = w.pushFeed("NOPYTH", U) as PushFeed, [p0, p1, p2] = w.pushers as [Keypair, Keypair, Keypair], a = Keypair.generate(), b = Keypair.generate();
  const ids = { program: w.pf, set: w.pushSet.publicKey, admin: w.pfAdmin.publicKey }, raw = () => w.get(w.pushSet.publicKey)!.data, view = () => setView(raw());
  const live = () => view().keys.filter((k) => k.live).map((k) => `${k.idx}:${k.key.toBase58().slice(0, 6)}`).join(" ");
  const want = (...ks: [number, Keypair][]) => ks.sort((x, y) => x[0] - y[0]).map(([i, k]) => `${i}:${k.publicKey.toBase58().slice(0, 6)}`).join(" ");
  const run = (ixs: ReturnType<typeof planAdd>) => { const r = w.must(ixs, [w.pfAdmin]); assert.equal(view().nLive, 3); return r; };
  const later = (slots: number) => { const c = (w as any).svm.getClock(); (w as any).clock(c.slot + BigInt(slots)); };
  /** `who` post `price`; did the feed take it? */
  const quorum = (price: bigint, who: Keypair[]) => {
    later(100); // the posts before are too old to count (maxAgeSlots 75)
    for (const k of who) {
      const idx = view().keys.find((x) => x.live && x.key.equals(k.publicKey))?.idx; assert.ok(idx !== undefined, "not a live key");
      w.must([PF.post(w.pf, { pusher: k.publicKey, set: w.pushSet.publicKey, keyIdx: idx, entries: [{ feed: f.key, price, conf: 0n, pubTime: w.unix, policyTag: PF.policyTagOf(w.policy) }] })], [k]);
    }
    return w.feedOf(f).price === price;
  };
  for (const k of [a, b]) w.set(k.publicKey, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);

  // 1. the first new key is proposed; the three old ones go on
  assert.throws(() => planAdd(ids, raw(), { idx: 2, key: a.publicKey }), /not free/);
  run(planAdd(ids, raw(), { idx: 3, key: a.publicKey }));
  assert.equal(live(), want([0, p0], [1, p1], [2, p2]));
  assert.ok(quorum(U + 1n, [p1, p2]));
  assert.throws(() => planAdd(ids, raw(), { idx: 4, key: b.publicKey }), /pending already/);
  // too early: refused by the tool, and by the program without taking anybody out
  assert.throws(() => planSwap(ids, raw(), BigInt(w.slot), { out: 2, expect: a.publicKey }), /due at slot/);
  const early = w.send(planSwap(ids, raw(), view().pending!.effectiveSlot, { out: 2, expect: a.publicKey }), [w.pfAdmin]);
  assert.equal(early.ok, false); assert.equal(live(), want([0, p0], [1, p1], [2, p2]));

  // 2. due: the first swap, and the second new key is proposed in the same transaction
  later(216_000);
  assert.throws(() => planSwap(ids, raw(), BigInt(w.slot), { out: 2, expect: b.publicKey }), /pending key is/);
  run(planSwap(ids, raw(), BigInt(w.slot), { out: 2, expect: a.publicKey, next: { idx: 2, key: b.publicKey } }));
  assert.equal(live(), want([0, p0], [1, p1], [3, a]));
  assert.ok(quorum(U + 2n, [p0, a]), "the first home has lost one seat: still a quorum");
  assert.ok(quorum(U + 3n, [p0, p1]), "and the second home can be lost as before");

  // 3. the second swap
  later(216_000);
  run(planSwap(ids, raw(), BigInt(w.slot), { out: 1, expect: b.publicKey }));
  assert.equal(live(), want([0, p0], [2, b], [3, a]));
  assert.ok(quorum(U + 4n, [a, b]), "the first home is dead");
  assert.ok(quorum(U + 5n, [p0, a]), "seat b is dead");
  assert.ok(quorum(U + 6n, [p0, b]), "seat a is dead");
  assert.ok(!quorum(U + 7n, [a]), "one alone writes nothing");

  // 4. the way back, the same shape: nothing is ever taken out before its successor is due
  run(planAdd(ids, raw(), { idx: 1, key: p1.publicKey }));
  run(planCancel(ids, raw())); assert.equal(view().pending, undefined);
  run(planAdd(ids, raw(), { idx: 1, key: p1.publicKey }));
  later(216_000);
  run(planSwap(ids, raw(), BigInt(w.slot), { out: 3, expect: p1.publicKey }));
  assert.equal(live(), want([0, p0], [1, p1], [2, b]));
  assert.ok(quorum(U + 8n, [p0, p1]));
});
