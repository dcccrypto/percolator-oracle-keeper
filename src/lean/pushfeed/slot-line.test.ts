/** What slot the chain is at, from the words of nodes that may be wrong (sources/slot-line.ts). */
import test from "node:test";
import assert from "node:assert/strict";
import { Agreed, DISPUTE_MS, SlotLine, VOICE_MS } from "./sources/slot-line.ts";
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

/** what the feed hears: `who` tells slot S + n of the chain at the time that n began, late by `late` slots */
const two = () => { const a = new Agreed(() => 180, 4), t = (n: number) => 1_000_000 + n * MS; return { a, t, say: (who: string, n: number, off = 0) => a.hear(S + n + off, t(n), who), run: (from: number, to: number, ...who: [string, number][]) => { for (let n = from; n < to; n++) for (const [w, off] of who) a.hear(S + n + off, t(n) + 1, w); return a.top?.slot === undefined ? undefined : a.top.slot - S - (to - 1); } }; };
test("three wrong words in one message are one: a line is given up only for words that ran on for a second", () => {
  const l = new SlotLine(() => MS, 4); for (let n = 0; n < 20; n++) l.hear(S + n, n * MS); for (let i = 0; i < 50; i++) assert.equal(l.hear(S + 5_000 + i, 20 * MS + i), false); assert.equal(l.top!.slot, S + 19); assert.ok(l.hear(S + 21, 21 * MS));
  const f = new SlotLine(() => MS, 4); for (let i = 0; i < 3; i++) f.hear(S + 5_000 + i, i); assert.equal(f.sure, false); for (let n = 1; n < 8; n++) f.hear(S + n, n * MS); assert.equal(f.top!.slot, S + 7, "three wrong ones are the first words");
});
test("several nodes: nothing is known until two say the same, and then what one of them says alone moves nothing", () => {
  const x = two(); assert.equal(x.say("1", 0), undefined); assert.equal(x.a.top, undefined); assert.ok(x.say("2", 1)); assert.equal(x.a.top!.slot, S + 1); assert.equal(x.run(2, 100, ["1", 0], ["2", -1]), 0);
  for (let n = 100; n < 400; n++) { assert.ok(x.say("1", n)); x.say("2", n, 5_000); assert.equal(x.a.top!.slot, S + n, `${n}`); assert.equal(x.a.disputed(x.t(n)), false, "it left its own line: nobody listens"); } assert.equal(x.run(400, 420, ["1", 0], ["2", -1]), 0, "it is well again");
});
test("nobody agrees after the start: for three seconds nothing is known, then it is the one that is ahead, whoever spoke first; with a third one the two that agree, at once", () => {
  for (const order of [[["1", 0], ["2", -20]], [["2", -20], ["1", 0]]] as [string, number][][]) { const x = two(), n = Math.floor(DISPUTE_MS / MS); assert.equal(x.run(0, n, ...order), undefined); assert.equal(x.run(n, n + 4, ...order), 0); assert.ok(x.say("2", n + 5, -20), "a late one is late, not wrong"); assert.equal(x.run(n + 4, 300, ...order), 0); }
  const y = two(); assert.equal(y.run(0, 3, ["1", 5_000], ["2", 0], ["3", -1]), 0); assert.equal(y.run(3, 300, ["1", 5_000], ["2", 0], ["3", -1]), 0); const one = two(); assert.equal(one.run(0, 13, ["2", 0]), undefined); assert.equal(one.run(13, 20, ["2", 0]), 0, "the other one is away");
});
test("the first word is far ahead: the others are believed as soon as it is clear, within four seconds", () => {
  for (const who of ["1", "2"]) { const x = two(); x.say(who, 0, 5_000); const n = Math.ceil(4_000 / MS); assert.equal(x.run(1, n, ["1", 0], ["2", -1]), 0, who); const y = two(); y.say(who, 0, 5_000); assert.equal(y.run(1, n, ["2", 0]), 0, `${who}, and only one goes on`); }
});
test("one that comes back finds the other one late: nothing is known for three seconds, then it is right; one that is late never pulls the line back", () => {
  const x = two(); x.run(0, 100, ["1", 0], ["2", 0]); x.run(130, 400, ["2", -30]); assert.equal(x.a.top!.slot, S + 369); let held = 0; for (let n = 400; n < 440; n++) { x.say("2", n, -30); x.say("1", n); if (x.a.disputed(x.t(n))) held++; } assert.ok(held * MS > DISPUTE_MS - 3 * MS && held * MS < DISPUTE_MS + 3 * MS, `${held}`); assert.equal(x.a.top!.slot, S + 439);
  x.run(440, 700, ["2", -30]); assert.ok(x.a.top!.slot >= S + 439); const z = two(); z.run(0, 100, ["1", 0], ["2", 0]); assert.equal(z.run(100, 101 + Math.floor(VOICE_MS / MS), ["1", -8], ["2", -8])! < 0, true); assert.ok(z.a.top!.slot >= S + 99);
});
test("the other node is late by about as much as two may differ: the better one is believed all the same, and one that runs too fast is stopped by two others", () => {
  for (const by of [3, 4, 5, 6, 8, 12]) { const x = two(), end = 400; x.run(0, 20, ["1", 0], ["2", -by]); for (let n = 20; n < end; n++) { x.say("2", n, -by); assert.notEqual(x.say("1", n), false, `${by} late, ${n}`); } assert.equal(x.a.top!.slot, S + end - 1); }
  const y = two(); y.run(0, 20, ["1", 0], ["2", -1], ["3", 0]); for (let n = 20; n < 600; n++) { y.say("1", n); y.say("3", n, -1); y.say("2", n, Math.floor((n - 20) * 0.15)); } assert.ok(y.a.top!.slot - S - 599 <= 20, `${y.a.top!.slot - S - 599}`);
});
test("forty words in one message, each a little further than the one before, are not a way forward", () => {
  const l = new SlotLine(() => MS, 4), x = two(); for (let n = 0; n < 30; n++) { l.hear(S + n, n * MS); x.say("1", n); x.say("2", n); } for (let i = 1; i <= 40; i++) { l.hear(S + 29 + 4 * i, 29 * MS + 1); x.a.hear(S + 29 + 4 * i, x.t(29) + 1, "2"); } assert.ok(l.top!.slot <= S + 34, `${l.top!.slot - S}`); assert.ok(x.a.top!.slot <= S + 34); for (let n = 30; n < 60; n++) { assert.ok(l.hear(S + n, n * MS)); x.say("1", n); } assert.equal(l.top!.slot, S + 59); assert.equal(x.a.top!.slot, S + 59);
});
