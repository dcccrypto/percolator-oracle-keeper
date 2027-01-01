/** The first price of a feed with two robots, in made time (first-price-model.ts). `BEFORE`: the same numbers of the pusher of 8a281ec0, before #698 (CI run 53059951268). */
import test from "node:test";
import assert from "node:assert/strict";
import { ONCE, share, wait } from "./first-price-model.ts";

const BEFORE: Record<string, number> = { "0 s": 0, "2 s": 33, "4 s": 61, "6 s": 80, "8 s": 92, "10 s": 98 };
test("two robots: the first price is agreed sooner than before", async () => {
  const x = await wait(2); console.log(`two robots, first agreed price: p50 ${x.p50} s, longest ${x.max} s`); assert.ok(x.p50 < 10.657);
});
for (const [what, other] of Object.entries(ONCE)) test(`two robots, ${what} of readings that differ from the rest: the first price is no further off than before`, async () => {
  const x = await share(2, other); console.log(`two robots, ${what}: ${x} %`); assert.ok(x <= BEFORE[what]!, `${x} %, before ${BEFORE[what]} %`);
});
