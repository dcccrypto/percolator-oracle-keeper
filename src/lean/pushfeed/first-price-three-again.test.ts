/** The first price of a feed with three robots, in made time (first-price-model.ts), beside the pusher as it was before #698. */
import test from "node:test";
import assert from "node:assert/strict";
import { AGAIN, share, type Make } from "./first-price-model.ts";
import { PushFeedPusher as Before } from "./pusher-before.ts";
import { PushFeedPusher } from "./pusher.ts";

const now: Make = (o) => new PushFeedPusher(o), before = ((o: ConstructorParameters<typeof Before>[0]) => new Before(o)) as unknown as Make;
for (const [what, other] of Object.entries(AGAIN)) test(`three robots, ${what} of readings that differ from the rest: the first price is no further off than before`, async () => {
  const a = await share(before, 3, other), b = await share(now, 3, other); console.log(`three robots, ${what}: before ${a} %, now ${b} %`); assert.ok(b <= a, `${b} %, before ${a} %`);
});
