/** The first price of a feed with three robots, in made time (first-price-model.ts), beside the pusher as it was before #698. */
import test from "node:test";
import assert from "node:assert/strict";
import { ONCE, share, wait, type Make } from "./first-price-model.ts";
import { PushFeedPusher as Before } from "./pusher-before.ts";
import { PushFeedPusher } from "./pusher.ts";

const now: Make = (o) => new PushFeedPusher(o), before = ((o: ConstructorParameters<typeof Before>[0]) => new Before(o)) as unknown as Make;
test("three robots: the first price is agreed sooner than before", async () => {
  const a = await wait(before, 3), b = await wait(now, 3); console.log(`three robots, first agreed price: before p50 ${a.p50} s, longest ${a.max} s; now p50 ${b.p50} s, longest ${b.max} s`); assert.ok(b.p50 < a.p50); assert.ok(b.p50 < 8.4);
});
for (const [what, other] of Object.entries(ONCE)) test(`three robots, ${what} of readings that differ from the rest: the first price is no further off than before`, async () => {
  const a = await share(before, 3, other), b = await share(now, 3, other); console.log(`three robots, ${what}: before ${a} %, now ${b} %`); assert.ok(b <= a, `${b} %, before ${a} %`);
});
