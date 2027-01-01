/** The first price of a feed with three robots, in made time (first-price-model.ts). `BEFORE`: the same numbers of the pusher of 8a281ec0, before #698 (CI run 53059951268). */
import test from "node:test";
import assert from "node:assert/strict";
import { AGAIN, share } from "./first-price-model.ts";

const BEFORE: Record<string, number> = { "1 of 5 s, else none": 100, "2 of 3 s": 77, "3 of 4 s": 91, "3 of 6 s": 83, "4 of 6 s": 99 };
for (const [what, other] of Object.entries(AGAIN)) test(`three robots, ${what} of readings that differ from the rest: the first price is no further off than before`, async () => {
  const x = await share(3, other); console.log(`three robots, ${what}: ${x} %`); assert.ok(x <= BEFORE[what]!, `${x} %, before ${BEFORE[what]} %`);
});
