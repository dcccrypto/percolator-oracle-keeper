/** The first price of a feed with two robots, in made time (first-price-model.ts). `BEFORE`: the same numbers of the pusher of 8a281ec0, before #698 (CI run 53059951268). */
import test from "node:test";
import assert from "node:assert/strict";
import { AGAIN, share } from "./first-price-model.ts";

const BEFORE: Record<string, number> = { "1 of 5 s, else none": 100, "2 of 3 s": 48, "3 of 4 s": 97, "3 of 6 s": 93, "4 of 6 s": 87 };
for (const [what, other] of Object.entries(AGAIN)) test(`two robots, ${what} of readings that differ from the rest: the first price is no further off than before`, async () => {
  const x = await share(2, other); console.log(`two robots, ${what}: ${x} %`); assert.ok(x <= BEFORE[what]!, `${x} %, before ${BEFORE[what]} %`);
});
