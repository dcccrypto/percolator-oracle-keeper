import assert from "node:assert/strict";
import { test } from "node:test";
import { FEE_FIRST, FEE_MOST, Fees } from "./fees.js";
import { UNDONE_MS, Undone } from "./undone.js";

test("the priority fee: four times as much after a loss, one step for all that were sent at the same fee, up to the cap; only for the market that loses; one step down after each calm minute", () => {
  let t = 0; const f = new Fees(() => t); assert.equal(f.tip(["a"]), FEE_FIRST); f.miss("a", 100); assert.equal(f.tip(["a"]), 20_000); assert.equal(f.tip(["b"]), FEE_FIRST); assert.equal(f.tip(["b", undefined, "a"]), 20_000, "a transaction for two markets offers what the dearer one needs");
  f.miss("a", 101); f.miss("a", 107); assert.equal(f.tip(["a"]), 20_000, "lost at the same fee"); f.miss("a", 108); assert.equal(f.tip(["a"]), 80_000); for (let i = 1; i < 6; i++) f.miss("a", 108 + 8 * i); assert.equal(f.tip(["a"]), FEE_MOST); assert.equal(f.lost, 9); assert.deepEqual(f.raised().map((x) => [x.market, x.fee]), [["a", FEE_MOST]]);
  t = 59_999; assert.equal(f.tip(["a"]), FEE_MOST); t = 60_000; assert.equal(f.tip(["a"]), 250_000); t = 180_000; assert.equal(f.tip(["a"]), 15_625); t = 600_000; assert.equal(f.tip(["a"]), FEE_FIRST); assert.deepEqual(f.raised(), []); f.miss("a", 5_000); assert.equal(f.tip(["a"]), 20_000);
});
test("the cap is the highest fee, also when it is below the first one", () => { const f = new Fees(() => 0, 1_000); assert.equal(f.tip(["a"]), 1_000); f.miss("a", 1); assert.equal(f.tip(["a"]), 1_000); const g = new Fees(() => 0, 30_000); g.miss("a", 1); g.miss("a", 10); assert.equal(g.tip(["a"]), 30_000); assert.equal(new Fees(() => 0, 0).tip(["a"]), 0); });

test("what is due keeps its clock until the chain shows that it is done, whatever happens in between; a mark that moves starts again", () => {
  const u = new Undone(), due = (what: string, at?: bigint) => ({ what, market: "m", ...(at !== undefined ? { at } : {}) }), late = (ms: number, slot = 0) => u.late(ms, slot).map((x) => `${x.what} ${x.slots}`); u.note([due("under/a"), due("mark/m", 5n)], 0, 10); assert.deepEqual(late(UNDONE_MS - 1, 40), []); assert.deepEqual(late(UNDONE_MS, 40), ["under/a 30", "mark/m 30"]);
  u.note([due("mark/m", 5n), due("under/a")], 4_000, 20); u.note([due("mark/m", 6n), due("under/a"), due("under/b")], 5_000, 22); assert.deepEqual(late(UNDONE_MS, 40), ["under/a 30"]); assert.deepEqual(late(UNDONE_MS + 4_000, 50), ["under/a 40", "mark/m 30", "under/b 30"], "the longest first; the clock starts with the read before the one that shows it"); u.note([due("under/b")], 6_000, 24); assert.deepEqual(late(20_000, 60), ["under/b 40"]); u.note([], 21_000, 62); u.note([due("under/b")], 40_000, 109); assert.deepEqual(late(46_999, 126), []); assert.deepEqual(late(47_000, 127), ["under/b 30"], "reads failed for a while: 5 s before at most"); u.note([], 41_000, 111); u.note([due("under/b")], 42_000, 114); assert.deepEqual(late(47_000, 127), [], "done, and due again: a new clock");
  u.note([{ ...due("under/b"), small: true }], 43_000, 116); assert.deepEqual(u.late(60_000, 159).map((x) => x.small), [true]); u.note([due("under/b")], 44_000, 119); assert.equal(u.late(60_000, 159)[0].small, undefined, "it is told as what it is now");
  u.note([due("under/abcdefgh"), due("under/b"), due("pool/m")], 44_000, 119); assert.deepEqual(Undone.say(u.late(60_000, 159), (m) => `<${m}>`), ["NOT DONE for 19 s: 2 below the line of their pool and still open (first <m> b…)", "NOT DONE for 16 s: 1 there are positions, and the pool is not known (first <m> m…)"]);
});
test("one that counted as lost landed after all, after a calm minute: the fee goes back to what it was after that minute, not to the first one", () => {
  let t = 0; const f = new Fees(() => t); for (const s of [10, 20, 30]) f.miss("a", s); assert.equal(f.tip(["a"]), 320_000); t += 61_000; assert.equal(f.tip(["a"]), 80_000); f.undo("a"); assert.equal(f.tip(["a"]), 80_000); f.miss("a", 100); assert.equal(f.tip(["a"]), 320_000); f.undo("a"); assert.equal(f.tip(["a"]), 80_000);
  const g = new Fees(() => t); g.miss("a", 10); g.undo("a"); assert.equal(g.tip(["a"]), FEE_FIRST);
});
