/** The first price of a feed with three robots, in made time (first-price-model.ts). `BEFORE`: the same numbers of the pusher of 8a281ec0, before #698 (CI run 53059951268). */
import test from "node:test";
import assert from "node:assert/strict";
import { ONCE, share, wait } from "./first-price-model.ts";

const BEFORE: Record<string, number> = { "0 s": 0, "2 s": 12, "4 s": 51, "6 s": 88, "8 s": 99, "10 s": 100 };
test("three robots: the first price is agreed sooner than before", async () => {
  const x = await wait(3); console.log(`three robots, first agreed price: p50 ${x.p50} s, longest ${x.max} s`); assert.ok(x.p50 < 8.273);
});
for (const [what, other] of Object.entries(ONCE)) test(`three robots, ${what} of readings that differ from the rest: the first price is no further off than before`, async () => {
  const x = await share(3, other); console.log(`three robots, ${what}: ${x} %`); assert.ok(x <= BEFORE[what]!, `${x} %, before ${BEFORE[what]} %`);
});
