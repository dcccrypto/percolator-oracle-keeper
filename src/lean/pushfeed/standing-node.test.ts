/** The robot's first endpoint stops following the chain but answers every call. A healthy second one is configured. */
import test from "node:test";
import assert from "node:assert/strict";
import { robot, type Scene } from "./whole.ts";

const run = async (name: string, o: Scene) => { const r = await robot(o); console.log(`${name}: ${r.taken} posts taken, longest time without one ${r.gap} s, endpoint #${r.endpoint} in use at the end`); return r; };
test("control: both are well", { timeout: 60_000 }, async () => { const r = await run("both well", {}); assert.ok(r.gap <= 30); assert.equal(r.endpoint, 0); });
test("control: the first one refuses", { timeout: 60_000 }, async () => { const r = await run("the first refuses", { first: "refuses" }); assert.ok(r.gap <= 45); assert.equal(r.endpoint, 1); });
test("the first one stands still: the robot goes to the second", { timeout: 60_000 }, async () => { const r = await run("the first stands still", { first: "stands" }); assert.equal(r.endpoint, 1); assert.ok(r.gap <= 60, `${r.gap} s without a post`); });
test("the chain stands, or our own clock is wrong by a minute: no node is left for that", { timeout: 60_000 }, async () => {
  assert.equal((await run("the chain stands", { chain: "stands" })).switches, 0); const r = await run("our clock is a minute ahead", { now: (w) => () => w() + 60_000 }); assert.equal(r.switches, 0); assert.ok(r.gap <= 30);
});
test("nor does it wait until our clock shows it: a chain whose clock is a minute ahead of ours", { timeout: 60_000 }, async () => {
  const r = await run("the first stands still, our clock is a minute behind the chain's", { first: "stands", now: (w) => () => w() - 60_000 }); assert.equal(r.endpoint, 1); assert.ok(r.gap <= 45, `${r.gap} s without a post`);
});
test("with one endpoint, or a chain that stands, the health file says so", { timeout: 60_000 }, async () => {
  const well = await run("one endpoint, well", { alone: true }), old = await run("one endpoint, it stands still", { alone: true, first: "stands" }), chain = await run("the chain stands", { chain: "stands" });
  assert.equal(well.health.markets.A!.servable, true); assert.ok(well.health.slotStillSec === 0); assert.ok(!well.log.some((l) => l.includes("chain_stands")));
  for (const r of [old, chain]) { assert.equal(r.health.markets.A!.servable, false); assert.ok(r.health.slotStillSec! > 500, `${r.health.slotStillSec}`); assert.ok(r.log.some((l) => l.includes("kind=chain_stands"))); }
});
test("a node that falls behind slowly is left too, though its slot grows", { timeout: 60_000 }, async () => { assert.equal((await run("the first falls behind", { first: "late" })).endpoint, 1); });
test("while no read succeeds the seconds without a new slot go on", { timeout: 60_000 }, async () => { const r = await run("one endpoint, it refuses", { alone: true, first: "refuses" }); assert.ok(r.health.slotStillSec > 500, `${r.health.slotStillSec}`); assert.equal(r.health.markets.A!.servable, false); });
test("the first one says new slots, but what it keeps has stopped: it is left too", { timeout: 60_000 }, async () => { const r = await run("the first one's state stands", { first: "says" }); assert.equal(r.endpoint, 1); assert.ok(r.gap <= 60, `${r.gap} s without a post`); });
