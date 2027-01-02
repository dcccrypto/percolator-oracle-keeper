/** The watch on made clocks: no process, no waiting for a real second. */
import test from "node:test";
import assert from "node:assert/strict";
import { watchClock } from "./clock-watch.ts";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms)), START = 1_800_000_000_000;
/** a watch that looks each 5 ms at two clocks that a row moves by hand */
function made({ held = 0 } = {}) {
  const c = { day: START, run: 5_000, held, said: [] as string[] }, seen = watchClock((s) => c.said.push(s), { day: () => c.day, run: () => { const t = c.run; c.run += c.held; return t; }, every: 5 });
  /** both go on, and the time of day `jump` ms beside that */ const pass = async (jump = 0) => { c.day += 1_000 + jump; c.run += 1_000; await sleep(30); };
  return { c, seen, pass };
}
test("a move of the time of day is said once, with its size, in both directions", async () => {
  const { c, seen, pass } = made(); await pass(); await pass(); assert.deepEqual(c.said, []); assert.deepEqual({ ...seen }, { count: 0, lastMs: 0, lastAt: null });
  await pass(-300); await pass(); await pass(); assert.equal(c.said.length, 1, `${c.said}`); assert.match(c.said[0]!, /time of day moved by -300 ms/); assert.deepEqual({ ...seen }, { count: 1, lastMs: -300, lastAt: new Date(START + 3 * 1_000 - 300).toISOString() });
  await pass(60_000); await pass(); assert.equal(c.said.length, 2); assert.match(c.said[1]!, /by 60000 ms/); assert.equal(seen.count, 2); assert.equal(seen.lastMs, 60_000);
});
test("50 ms or less is not said, and many small moves do not add up to one", async () => {
  const { c, pass } = made(); for (let i = 0; i < 6; i++) await pass(50); for (let i = 0; i < 6; i++) await pass(-50); assert.deepEqual(c.said, []); await pass(51); assert.equal(c.said.length, 1);
});
test("two readings with a hold-up between them are left out, and the next good one is compared with the last good one", async () => {
  const { c, pass } = made(), right = (off: number) => { c.day = START + c.run - 5_000 + off; };
  await pass(); c.held = 400; c.day += 1_000; await sleep(30); assert.deepEqual(c.said, [], "a held-up reading was taken for a move");
  c.held = 0; right(0); await pass(); assert.deepEqual(c.said, []);
  c.held = 400; await pass(-300); c.held = 0; right(-300); await sleep(30); assert.equal(c.said.length, 1, `${c.said}`);
});
test("a watch that begins held up takes the first good reading as its start", async () => {
  const { c, pass } = made({ held: 400 }); await sleep(30); c.held = 0; await sleep(30); assert.deepEqual(c.said, []); await pass(-300); assert.equal(c.said.length, 1);
});
test("by itself it reads the machine's two clocks, and says a move of Date.now", async () => {
  const day = Date.now, said: string[] = [], seen = watchClock((s) => said.push(s), { every: 20 });
  try { await sleep(100); assert.deepEqual(said, []); Date.now = () => day() - 300; await sleep(100); assert.equal(said.length, 1, `${said}`); assert.ok(Math.abs(seen.lastMs + 300) <= 10, `${seen.lastMs}`); } finally { Date.now = day; }
});
