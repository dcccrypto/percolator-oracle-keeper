/** How long a new feed waits for its first post, and that ticks never overlap. These also run on a tree without wake.ts, and fail there. */
import test from "node:test";
import assert from "node:assert/strict";
import { PushFeedPusher } from "./pusher.ts";
import { Keypair } from "@solana/web3.js";
import { PROG, SET } from "./testkit.ts";
import { world } from "./wake-testkit.ts";

// created just after a poll (polls at 10, 20, 30 s), at each of the three keys' tick phases
for (const phaseMs of [0, 6_667, 13_333]) {
  test(`a feed created just after a poll gets its first post within 13 s (tick phase ${phaseMs} ms)`, async (t) => {
    const w = await world(t, { phaseMs });
    await w.advance(30_100);
    const created = Date.now(), feed = w.create();
    await w.advance(1_000); // the notification is here a second after the block
    w.socket()?.notify();
    await w.advance(50_000);
    const at = w.firstPost(feed);
    assert.ok(at, "posted at all");
    const sec = (at - created) / 1000;
    t.diagnostic(`first post ${sec.toFixed(1)} s after CreateFeed`);
    assert.ok(sec >= 10.5 && sec <= 13, `first post after ${sec} s`);
    assert.ok(w.postsOf(w.existing).length >= 3, "the feed served before goes on being posted");
    assert.equal(w.stats.pollPeak, 1); assert.equal(w.stats.tickPeak, 1);
    assert.ok(!w.logs.some((l) => l.startsWith("PFP SKIP") && l.includes("stale")), "no skip for stale quotes");
  });
}

test("ticks never overlap: a tick asked for during another starts after it, and its `before` runs right then", async () => {
  const kp = Keypair.generate(), order: string[] = [];
  let reads = 0, peak = 0, open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const conn = { async getMultipleAccountsInfoAndContext() { peak = Math.max(peak, ++reads); order.push("read"); await gate; reads--; throw new Error("down"); } };
  const pusher = new PushFeedPusher({ conn: conn as never, programId: PROG, set: SET, payer: kp, policies: [], hub: { fetch: async () => ({ obs: new Map(), kinds: new Map() }) }, live: false, log: () => {} });
  const all = [pusher.tick(), pusher.tick(() => order.push("before2")), pusher.tick(() => order.push("before3"))];
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["read"]);
  open();
  await Promise.all(all);
  assert.equal(peak, 1);
  assert.deepEqual(order, ["read", "before2", "read", "before3", "read"]);
  assert.equal(pusher.health.ticks, 3);
});
