/**
 * J12 (858f582): recovery-cranker discoveryRetryMs — LP discovery back-off 20 s x 2^misses, capped at 10 min.
 * Negative control: if the cap were removed, discoveryRetryMs(6) would be 1_280_000, not 600_000; if the base were not
 * doubled, (1) would be 20_000.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { discoveryRetryMs } from "./recovery-cranker.ts";

describe("discoveryRetryMs", () => {
  it("0 misses -> 20 s, 1 -> 40 s, 2 -> 80 s, 3 -> 160 s, 4 -> 320 s", () => {
    assert.deepEqual([0, 1, 2, 3, 4].map(discoveryRetryMs), [20_000, 40_000, 80_000, 160_000, 320_000]);
  });
  it("grows monotonically until the cap, then stays at 600000", () => {
    let prev = 0;
    for (let n = 0; n <= 5; n++) {
      const v = discoveryRetryMs(n);
      assert.ok(v > prev, `n=${n}`);
      prev = v;
    }
    assert.equal(discoveryRetryMs(5), 600_000, "20 s x 32 = 640 s -> capped");
    for (const n of [6, 7, 10, 11, 50, 1_000_000]) assert.equal(discoveryRetryMs(n), 600_000, String(n));
  });
  it("a negative count behaves like 0", () => {
    assert.equal(discoveryRetryMs(-3), 20_000);
  });
});
