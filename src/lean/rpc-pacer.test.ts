import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPacer, limiterKey } from "./rpc-pacer.ts";

function harness(opts: Parameters<typeof createPacer>[1] = {}, reply: (m: string) => Response = () => new Response("{}", { status: 200 })) {
  let t = 1_000_000;
  const sent: { t: number; m: string; url: string }[] = [];
  const base = async (input: any, init?: RequestInit) => { const m = init?.body ? JSON.parse(String(init.body)).method : "none"; sent.push({ t, m, url: String(input) }); return reply(m); };
  const p = createPacer(base as any, { now: () => t, sleep: async (ms) => { t += ms; }, ...opts });
  const call = (m: string, url = "https://api.devnet.solana.com") => p.fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: [] }) });
  return { p, call, sent, clock: () => t, advance: (ms: number) => { t += ms; } };
}

describe("rpc pacer", () => {
  it("never exceeds share x limit per method in any 10 s window (getSignatureStatuses limit 10 -> 6)", async () => {
    const h = harness();
    for (let i = 0; i < 60; i++) await h.call("getSignatureStatuses");
    for (const s of h.sent) assert.ok(h.sent.filter((x) => x.t > s.t - 10_000 && x.t <= s.t).length <= 6);
    assert.ok(h.p.stats.delayed > 0);
    assert.equal(h.p.stats.calls.getSignatureStatuses, 60);
  });
  it("different methods do not delay each other", async () => {
    const h = harness();
    const t0 = h.clock();
    for (let i = 0; i < 5; i++) { await h.call("getSignatureStatuses"); await h.call("getSlot"); await h.call("getLatestBlockhash"); }
    assert.equal(h.clock() - t0, 0);
    assert.equal(h.p.stats.delayed, 0);
  });
  it("api.devnet.solana.com and devnet.rpcpool.com share one limiter (verified on the endpoints), another host does not", async () => {
    assert.equal(limiterKey("https://devnet.rpcpool.com"), limiterKey("https://api.devnet.solana.com"));
    assert.notEqual(limiterKey("https://solana-devnet.api.onfinality.io/public"), limiterKey("https://api.devnet.solana.com"));
    const h = harness();
    for (let i = 0; i < 6; i++) await h.call("getSignatureStatuses");
    const t0 = h.clock();
    await h.call("getSignatureStatuses", "https://devnet.rpcpool.com"); // 7th on the shared limiter: must wait
    assert.ok(h.clock() - t0 > 0);
    const t1 = h.clock();
    await h.call("getSignatureStatuses", "https://solana-devnet.api.onfinality.io/public"); // own limiter: no wait
    assert.equal(h.clock() - t1, 0);
  });
  it("a 429 with Retry-After holds that method (not the others)", async () => {
    let first = true;
    const h = harness({}, (m) => { if (m === "getAccountInfo" && first) { first = false; return new Response("{}", { status: 429, headers: { "retry-after": "5" } }); } return new Response("{}", { status: 200 }); });
    await h.call("getAccountInfo");
    const t0 = h.clock();
    await h.call("getSlot"); assert.equal(h.clock() - t0, 0);
    await h.call("getAccountInfo"); assert.ok(h.clock() - t0 >= 4_900);
    assert.equal(h.p.stats.http429, 1);
  });
  it("whole-IP cap, and a call that would wait longer than maxWaitMs goes through (the failover handles the 429)", async () => {
    const h = harness({ totalPerWindow: 10, share: 1, maxWaitMs: 3_000 });
    for (let i = 0; i < 10; i++) await h.call("getSlot");
    const t0 = h.clock();
    await h.call("getSlot");
    assert.ok(h.clock() - t0 <= 3_000);
    assert.equal(h.p.stats.overrun, 1);
  });
  it("batches count per method, non-string bodies pass through", async () => {
    const h = harness();
    await h.p.fetch("https://api.devnet.solana.com", { method: "POST", body: JSON.stringify([{ method: "getSlot" }, { method: "getSlot" }]) });
    assert.equal(h.p.stats.calls.getSlot, 2);
    await h.p.fetch("https://api.devnet.solana.com", { method: "POST" });
    assert.equal(h.sent.length, 2);
  });
});
