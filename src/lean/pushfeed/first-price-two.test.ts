/** The first price of a feed with two robots, in made time (first-price-model.ts), beside the pusher as it was before #698. */
import test from "node:test";
import assert from "node:assert/strict";
import { share, wait } from "./first-price-model.ts";
import { PushFeedPusher as Before } from "./pusher-before.ts";
import { PushFeedPusher } from "./pusher.ts";

const now = (o: ConstructorParameters<typeof PushFeedPusher>[0]) => new PushFeedPusher(o), before = (o: ConstructorParameters<typeof Before>[0]) => new Before(o) as unknown as PushFeedPusher, none = () => ({});
test("two robots: the first price is agreed sooner than before", async () => {
  const a = await wait(before, none, 2), b = await wait(now, none, 2); console.log(`two robots, first agreed price: before p50 ${a.p50} s, longest ${a.max} s; now p50 ${b.p50} s, longest ${b.max} s`); assert.ok(b.p50 < a.p50);
});
for (const sec of [0, 2, 4, 6, 8, 10]) test(`two robots: readings of ${sec} s that differ from the rest: the first price is no further off than before`, async () => {
  const a = await share(before, none, 2, sec), b = await share(now, none, 2, sec); console.log(`two robots, ${sec} s: before ${a} %, now ${b} %`); assert.ok(b <= a, `${b} %, before ${a} %`);
});
