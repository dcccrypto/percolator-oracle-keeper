/** A market that the outsider has only just heard of is not one that nobody sees: it is looked at in the same round. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Nodes } from "./nodes.js";
import { Outsider } from "./outsider.js";

test("a market learned in a round is in the outsider's sight from the end of its look, not before", async () => {
  const x = new Outsider({ nodes: new Nodes([{} as never], { now: () => 0, sleep: async () => undefined }), pins: {} as never, log: () => undefined }) as any, during: boolean[] = [];
  x.learn = async () => (x.places.set("new", {}), 1); x.relays = async () => undefined; x.see = async () => { during.push(x.sight().has("new")); };
  await x.round(); assert.deepEqual(during, [false]); assert.equal(x.sight().get("new"), -Infinity, "looked at and not read: said");
  // and when the look fails, it is said all the same
  x.learntMs = -Infinity; x.learn = async () => (x.places.set("other", {}), 1); x.see = async () => { throw new Error("no"); };
  await assert.rejects(x.round()); assert.equal(x.sight().get("other"), -Infinity);
});
