/** J12 r3: a hung round read is bounded, so it cannot hold sweepInflight (and every liquidation-watch check) for long. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withReadTimeout } from "./loop.ts";

describe("J12 r3: withReadTimeout", () => {
  it("a read that never answers rejects after the bound", async () => {
    const t0 = Date.now();
    await assert.rejects(withReadTimeout(new Promise(() => {}), "positioned read", 30), /positioned read timed out after 30 ms/);
    assert.ok(Date.now() - t0 < 1_000);
  });
  it("a read that answers in time passes its value through", async () => {
    assert.equal(await withReadTimeout(Promise.resolve(7), "market read", 1_000), 7);
  });
  it("a read error passes through unchanged", async () => {
    await assert.rejects(withReadTimeout(Promise.reject(new Error("429")), "market read", 1_000), /429/);
  });
});
