import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPacer, limiterKey, parseHostScale } from "./rpc-pacer.ts";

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
    const h = harness({ retries429: 0 }, (m) => { if (m === "getAccountInfo" && first) { first = false; return new Response("{}", { status: 429, headers: { "retry-after": "5" } }); } return new Response("{}", { status: 200 }); });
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

it("a transient 429 is retried below the failover (jittered backoff) and the caller sees the 200; a spent quota and an exhausted retry budget are handed up", async () => {
  let n = 0;
  const h = harness({ random: () => 0.5 }, () => (++n <= 2 ? new Response("{\"error\":{\"code\": 429, \"message\":\"Connection rate limits exceeded\"}}", { status: 429, headers: { "retry-after": "10" } }) : new Response("{}", { status: 200 })));
  const t0 = h.clock();
  const r = await h.call("getAccountInfo");
  assert.equal(r.status, 200);
  assert.equal(h.sent.length, 3);
  assert.equal(h.p.stats.retried, 2);
  assert.ok(h.clock() - t0 >= 700 + 1400 - 1 && h.clock() - t0 < 5_000, `backoff 0.7 s then 1.4 s, got ${h.clock() - t0} ms`);
  const q = harness({}, () => new Response("{\"error\":{\"code\": 429, \"message\":\"max usage reached\"}}", { status: 429 }));
  assert.equal((await q.call("getSlot")).status, 429);
  assert.equal(q.sent.length, 1, "a spent quota is not hammered");
  const x = harness({ retries429: 3 }, () => new Response("{}", { status: 429, headers: { "retry-after": "10" } }));
  assert.equal((await x.call("getSlot")).status, 429);
  assert.equal(x.sent.length, 4, "1 + 3 retries");
  const t1 = x.clock();
  await x.call("getSlot");
  assert.ok(x.clock() - t1 >= 1_000, "after the budget is spent the method is held for the Retry-After");
});

describe("rpc pacer: keyed host scale", () => {
  it("hostScale raises the caps of one keyed host only; parseHostScale ignores junk", async () => {
    assert.deepEqual(parseHostScale("devnet.helius-rpc.com=4, x=0, y=99, =3, z=abc, w"), { "devnet.helius-rpc.com": 4 });
    assert.deepEqual(parseHostScale(undefined), {});
    const h = harness({ hostScale: { "keyed.example": 4 } });
    const t0 = h.clock();
    for (let i = 0; i < 24; i++) await h.call("getSignatureStatuses", "https://keyed.example/?k=1"); // 10 x 0.6 = 6, x4 = 24 in one window
    assert.equal(h.clock() - t0, 0);
    const t1 = h.clock();
    for (let i = 0; i < 7; i++) await h.call("getSignatureStatuses", "https://api.devnet.solana.com"); // free host stays at 6 per window: the 7th waits
    assert.ok(h.clock() - t1 > 0);
  });
});

it("connRateBackoff (opt-in): a 'Connection rate limits exceeded' 429 is handed up un-retried and holds EVERY method of the limiter for Retry-After (+ jitter); off = the old in-pacer retries", async () => {
  const body = '{"error":{"code": 429, "message":"Connection rate limits exceeded"}}';
  let n = 0;
  const h = harness({ connRateBackoff: true, random: () => 0.5 }, () => (++n === 1 ? new Response(body, { status: 429, headers: { "retry-after": "10" } }) : new Response("{}", { status: 200 })));
  assert.equal((await h.call("getAccountInfo")).status, 429);
  assert.equal(h.sent.length, 1, "no retry: a retry is one more new connection");
  assert.equal(h.p.stats.connRateHolds, 1); assert.equal(h.p.stats.retried, 0);
  const t0 = h.clock();
  assert.equal((await h.call("getLatestBlockhash")).status, 200); // another method, same limiter
  assert.ok(h.clock() - t0 >= 12_500 - 1_100 && h.clock() - t0 <= 12_500 + 1_100, `held 10 s x 1.25, waited ${h.clock() - t0}`);
  assert.equal((await h.call("getBalance", "https://other.example")).status, 200); // another limiter: unaffected
  // a spent quota is still not a connection-rate case, and without the option the retry path is unchanged
  let m = 0;
  const off = harness({ random: () => 0.5 }, () => (++m <= 1 ? new Response(body, { status: 429 }) : new Response("{}", { status: 200 })));
  assert.equal((await off.call("getSlot")).status, 200); assert.equal(off.p.stats.retried, 1);
});
