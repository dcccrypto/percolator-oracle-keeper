/** The question to the other nodes, by itself: is one of them further on? (standing-node.test.ts has the whole robot, in made-up time) */
import test from "node:test";
import assert from "node:assert/strict";
import { EndpointRing, FAR_SLOTS, type PusherConn } from "./endpoints.ts";
import { clockAccount } from "./testkit.ts";

interface Other { slot: number; /** the slot in its clock account, when that is another one; -1: it does not have that account */ clock?: number; hangs?: boolean; away?: boolean; genesis?: "other" | "hangs" }
function ring(nodes: Other[], compareMs?: number) {
  const r = { t: 0, asked: nodes.map(() => 0) }, never = () => new Promise<never>(() => {}), of = (u: string) => nodes[Number(u)]!;
  const conn = (u: string) => ({ getMultipleAccountsInfoAndContext: async () => { r.asked[Number(u)]!++; const n = of(u); if (n.away) throw new Error("503"); return n.hangs ? never() : { context: { slot: n.slot }, value: [n.clock === -1 ? null : clockAccount(1_700_000_000, n.clock ?? n.slot)] }; } }) as unknown as PusherConn;
  return Object.assign(r, { ring: new EndpointRing(nodes.map((_, i) => String(i)), "g", async (u) => (of(u).genesis === "hangs" ? never() : of(u).genesis ? "another" : "g"), conn, () => {}, async () => {}, compareMs, () => r.t, 60) });
}
const soon = (p: Promise<void>) => Promise.race([p.then(() => true), new Promise<boolean>((r) => { setTimeout(() => r(false), 1_000); })]);
test("a second node that never answers does not keep the robot from the third", async () => {
  for (const second of [{ slot: 0, hangs: true }, { slot: 900, genesis: "hangs" as const }, { slot: 900, genesis: "other" as const }]) { const r = ring([{ slot: 100 }, second, { slot: 160 }]); assert.ok(await soon(r.ring.behind(100)), "it still waits"); assert.equal(r.ring.index, 2); }
  const none = ring([{ slot: 100 }, { slot: 0, hangs: true }]); assert.ok(await soon(none.ring.behind(100)), "it still waits"); assert.equal(none.ring.index, 0);
  const mute = ring([{ slot: 100, away: true }, { slot: 160, genesis: "hangs" }]), read = () => mute.ring.getMultipleAccountsInfoAndContext([]).then(() => {}, () => {}); await read(); assert.ok(await soon(read()), "the read waits for the other node's genesis"); assert.equal(mute.ring.index, 0);
});
test("a node is as far on as its clock account says, not as it says itself", async () => {
  const old = ring([{ slot: 100 }, { slot: 999_999, clock: 50 }]); await old.ring.behind(100); assert.equal(old.ring.index, 0); const good = ring([{ slot: 100 }, { slot: 999_999, clock: 50 }, { slot: 140 }]); await good.ring.behind(100); assert.equal(good.ring.index, 2);
  const none = ring([{ slot: 100 }, { slot: 999_999, clock: -1 }]); await none.ring.behind(100); assert.equal(none.ring.index, 0, "without that account nothing is known of it");
});
test("a node that stops right after a look at the others is left as soon as another can be far enough ahead", async () => {
  const at = [{ slot: 100 }, { slot: 105 }], r = ring(at); await r.ring.behind(100); assert.ok(r.ring.index < 1);
  let left = 0; for (let s = 1; s <= 30 && !left; s++) { r.t = 1_000 * s; at[1]!.slot = 105 + Math.floor(2.5 * s); await r.ring.behind(100); if (r.ring.index > 0) left = s; } assert.ok(left > 0 && left <= 13, `left after ${left} s`);
  const near = [{ slot: 100 }, { slot: 122 }], q = ring(near); await q.ring.behind(100); q.t = 4_000; near[1]!.slot = 132; await q.ring.behind(100); assert.equal(q.ring.index, 1, "it was 22 slots behind already");
});
test("a clock of ours that is wrong, or a chain that stands, costs the others few calls", async () => {
  const well = [{ slot: 100 }, { slot: 101 }], a = ring(well); for (let s = 0; s < 300; s++) { a.t = 1_000 * s; well[0]!.slot = 100 + Math.floor(2.5 * s); well[1]!.slot = well[0]!.slot + 1; await a.ring.behind(well[0]!.slot); } assert.ok(a.asked[1]! <= 11, `${a.asked[1]} calls in 300 s`);
  const b = ring([{ slot: 100 }, { slot: 100 }]); for (let s = 0; s < 300; s++) { b.t = 1_000 * s; await b.ring.behind(100); } assert.ok(b.asked[1]! <= 26, `${b.asked[1]} calls in 300 s`); assert.equal(b.ring.index, 0); assert.equal(FAR_SLOTS, 30);
});
