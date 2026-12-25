/** How long a warmed feed waits for its first post. The first test also runs on a tree without warm.ts, and fails there. */
import test from "node:test";
import assert from "node:assert/strict";
import type { FeedEvent } from "./user-policy.ts";
import { world } from "./wake-testkit.ts";

const warmMemo = (e: FeedEvent) => JSON.stringify({ ...e, op: "warm" });

/** warm note, `leadMs` later CreateFeed; both just after a poll, each seen a second after its block. Returns seconds from CreateFeed to the first post */
async function run(t: Parameters<typeof world>[0], o: { phaseMs: number; warm: boolean; leadMs?: number; note?: (e: FeedEvent) => FeedEvent }) {
  const w = await world(t, { phaseMs: o.phaseMs, warm: o.warm });
  await w.advance(30_100);
  const e = w.plan();
  w.note(warmMemo(o.note ? o.note(e) : e));
  await w.advance(1_000);
  w.socket()?.notify();
  await w.advance((o.leadMs ?? 15_000) - 1_000);
  assert.equal(w.postsOf(e.f).length, 0);
  const created = Date.now();
  w.create(e);
  await w.advance(1_000);
  w.socket()?.notify();
  await w.advance(50_000);
  const at = w.firstPost(e.f);
  assert.ok(at, "posted at all");
  const sec = (at - created) / 1000;
  t.diagnostic(`first post ${sec.toFixed(1)} s after CreateFeed`);
  assert.equal(w.stats.pollPeak, 1); assert.equal(w.stats.tickPeak, 1);
  assert.ok(w.postsOf(w.existing).length >= 3, "the feed served before goes on being posted");
  return { sec, w };
}

for (const phaseMs of [0, 6_667, 13_333]) {
  test(`warm 15 s before the feed: first post within 2.5 s of it (tick phase ${phaseMs} ms)`, async (t) => {
    const { sec } = await run(t, { phaseMs, warm: true });
    assert.ok(sec <= 2.5, `first post after ${sec} s`);
  });
  test(`without the switch: the present timing (tick phase ${phaseMs} ms)`, async (t) => {
    const { sec, w } = await run(t, { phaseMs, warm: false });
    assert.ok(sec >= 10.5 && sec <= 13, `first post after ${sec} s`);
    assert.equal(w.warmReads.length, 0);
  });
  test(`a note that differs from the feed: the present timing (tick phase ${phaseMs} ms)`, async (t) => {
    const { sec, w } = await run(t, { phaseMs, warm: true, note: (e) => ({ ...e, t: "standard" }) });
    assert.ok(sec >= 10.5 && sec <= 13, `first post after ${sec} s`);
    assert.ok(w.warmReads.length >= 3, "it was sampled");
    assert.ok(!w.logs.some((l) => l.startsWith("PFP WARM used=")));
  });
}

test("warm only 5 s before the feed: the rest of the gap is waited, not all of it", async (t) => {
  const { sec } = await run(t, { phaseMs: 0, warm: true, leadMs: 5_000 });
  assert.ok(sec > 4 && sec <= 9, `first post after ${sec} s`);
});

test("a feed after its warm-up ended (90 s): the present timing", async (t) => {
  const { sec } = await run(t, { phaseMs: 0, warm: true, leadMs: 100_000 });
  assert.ok(sec >= 10.5 && sec <= 13, `first post after ${sec} s`);
});
