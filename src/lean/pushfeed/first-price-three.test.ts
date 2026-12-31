/** The first price of a feed with three robots, in made time (first-price-model.ts), beside the pusher as it was before #698. */
import test from "node:test";
import assert from "node:assert/strict";
import { share, wait } from "./first-price-model.ts";
import { PushFeedPusher as Before } from "./pusher-before.ts";
import { PushFeedPusher } from "./pusher.ts";

const now = (o: ConstructorParameters<typeof PushFeedPusher>[0]) => new PushFeedPusher(o), before = (o: ConstructorParameters<typeof Before>[0]) => new Before(o) as unknown as PushFeedPusher, none = () => ({});
test("three robots: the first price is agreed sooner than before", async () => {
  const a = await wait(before, none, 3), b = await wait(now, none, 3); console.log(`three robots, first agreed price: before p50 ${a.p50} s, longest ${a.max} s; now p50 ${b.p50} s, longest ${b.max} s`); assert.ok(b.p50 < a.p50);
});
for (const sec of [0, 2, 4, 6, 8, 10]) test(`three robots: readings of ${sec} s that differ from the rest: the first price is no further off than before`, async () => {
  const a = await share(before, none, 3, sec), b = await share(now, none, 3, sec); console.log(`three robots, ${sec} s: before ${a} %, now ${b} %`); assert.ok(b <= a, `${b} %, before ${a} %`);
});
