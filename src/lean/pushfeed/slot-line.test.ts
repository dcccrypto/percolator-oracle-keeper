/** What slot the chain is at, from the words of nodes that may be wrong (sources/slot-line.ts). */
import test from "node:test";
import assert from "node:assert/strict";
import { SlotLine } from "./sources/slot-line.ts";
const MS = 216, line = (ahead = 30) => new SlotLine(() => MS, ahead), S = 400_000_000, now = (sec: number) => S + Math.floor((sec * 1_000) / MS);

test("one word far ahead is not believed, now or later, and the line goes on", () => {
  const l = line(); for (let t = 0; t <= 60; t += 10) assert.ok(l.hear(now(t), t * 1_000));
  assert.equal(l.hear(now(70) + 5_000, 70_000), false); assert.equal(l.top!.slot, now(60)); assert.ok(l.hear(now(80), 80_000)); assert.equal(l.top!.slot, now(80));
});
test("a node that goes on naming slots far ahead while another one names the right ones is never believed", () => {
  const l = line(); for (let t = 0; t <= 600; t += 10) { assert.ok(l.hear(now(t), t * 1_000), `${t}`); if (t > 30) assert.equal(l.hear(now(t) + 5_000, t * 1_000 + 500), false, `${t}`); }
});
test("the first word was the wrong one: three that run on from each other take its place", () => {
  const l = line(); l.hear(now(0) + 5_000, 0); const said = [10, 20, 30, 40].map((t) => l.hear(now(t), t * 1_000)); assert.deepEqual(said, [false, false, true, true]); assert.equal(l.top!.slot, now(40));
});
test("words that stand still take nobody's place, and a line that is sure is not taken back for a node that is late", () => {
  const l = line(); l.hear(now(0), 0); for (let t = 10; t <= 200; t += 10) assert.equal(l.hear(now(0) + 5_000, t * 1_000), false);
  const k = line(); for (let t = 0; t <= 60; t += 10) k.hear(now(t), t * 1_000); for (let t = 70; t <= 200; t += 10) k.hear(now(t) - 1_000, t * 1_000); assert.equal(k.top!.slot, now(60));
});
test("where the chain is, only from a line that is sure and near in time, forwards and backwards", () => {
  const l = line(); l.hear(now(0), 0); assert.equal(l.at(1_000, 60_000), undefined); l.hear(now(10), 10_000); l.hear(now(20), 20_000);
  assert.ok(Math.abs(l.at(30_000, 60_000)! - now(30)) <= 1.01 && Math.abs(l.at(10_000, 60_000)! - now(10)) <= 1.01); assert.equal(l.at(90_000, 60_000), undefined);
});
