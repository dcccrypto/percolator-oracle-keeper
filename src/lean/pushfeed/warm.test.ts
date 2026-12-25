/** Warm notes: who is believed, how many, for how long, and that a warm token is never a feed. */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { parseConfig } from "./config.ts";
import type { FeedEvent } from "./user-policy.ts";
import { world } from "./wake-testkit.ts";
import { WARM_MAX, WARM_MEMO_MAX_CHARS } from "./warm.ts";

const warmMemo = (e: FeedEvent) => JSON.stringify({ ...e, op: "warm" });
const poolOf = (e: FeedEvent) => e.p[0]![1];
async function ready(t: TestContext) {
  const w = await world(t, { warm: true });
  await w.advance(30_100);
  const send = async (ms: number) => { w.notify(); await w.advance(ms); };
  const sampled = (e: FeedEvent) => w.warmReads.filter((r) => r.includes(poolOf(e))).length;
  return { w, send, sampled };
}

test("wrong signer, malformed, oversized, too old: nothing is sampled", async (t) => {
  const { w, send } = await ready(t);
  w.note(warmMemo(w.plan()), { signer: Keypair.generate().publicKey });
  w.note(warmMemo(w.plan()), { ageSec: 91 });
  const e = w.plan();
  for (const bad of [
    "{", JSON.stringify({ ...e, op: "warm", extra: 1 }), JSON.stringify({ ...e, op: "warm", p: [] }), JSON.stringify({ ...e, op: "warm", d: 99 }),
    JSON.stringify({ ...e, op: "warm", p: [["xx", poolOf(e), "USDC"]] }), JSON.stringify({ pf: 1, op: "warm", f: e.f }),
    warmMemo(e) + " ".repeat(WARM_MEMO_MAX_CHARS),
  ]) w.note(bad);
  await send(30_000);
  assert.equal(w.warmReads.length, 0);
  assert.ok(!w.logs.some((l) => l.startsWith("PFP WARM") || l.startsWith("PFP FAIL stage=warm")), w.logs.join("\n"));
});

test(`at most ${WARM_MAX} tokens at once: the oldest are kept, new ones ignored; each ends after 90 s`, async (t) => {
  const { w, send, sampled } = await ready(t);
  const first = Array.from({ length: WARM_MAX }, () => w.plan());
  for (const e of first) { w.note(warmMemo(e)); await send(4_000); } // one at a time: signer checks are 3 per 10 s
  await w.advance(5_000);
  assert.ok(first.every((e) => sampled(e) >= 1));
  const late = w.plan();
  w.note(warmMemo(late));
  await send(20_000);
  assert.equal(sampled(late), 0);
  await w.advance(90_000);
  const at = w.warmReads.length;
  await w.advance(30_000);
  assert.equal(w.warmReads.length, at, "every one has ended");
  assert.equal(sampled(late), 0, "and the ignored one is not taken up later");
});

test("a note seen again extends nothing while the first runs, and starts anew after it ended", async (t) => {
  const { w, send, sampled } = await ready(t);
  const e = w.plan();
  w.note(warmMemo(e));
  await send(60_000);
  w.note(warmMemo(e));
  await send(40_000); // 100 s after the start
  const n = sampled(e);
  assert.ok(n >= 41 && n <= 46, `${n} reads: one every 2 s for 90 s`);
  await w.advance(20_000);
  assert.equal(sampled(e), n);
  w.note(warmMemo(e));
  await send(10_000);
  assert.ok(sampled(e) > n);
});

test("a warm token never posts and is never in the policies, the served list or the health file", async (t) => {
  const { w, send } = await ready(t);
  const e = w.plan();
  w.note(warmMemo(e));
  await send(100_000);
  assert.ok(w.warmReads.length > 0);
  assert.equal(w.postsOf(e.f).length, 0);
  assert.ok(!w.userFeeds.has(e.f));
  assert.ok(!w.userFeeds.active().some((l) => l.policy.feed === e.f));
  assert.ok(!Object.values(w.pusher.health.markets).some((m) => JSON.stringify(m).includes(e.f)));
  assert.ok(!w.logs.some((l) => (l.startsWith("PFP POLICIES") || l.startsWith("PFP FEED")) && l.includes(e.f)));
});

test("forged notes: at most 3 signer checks in 10 s", async (t) => {
  const { w, send } = await ready(t);
  let checks = 0;
  const real = w.userFeeds.signedByAdmin.bind(w.userFeeds);
  w.userFeeds.signedByAdmin = (s) => { checks++; return real(s); };
  for (let i = 0; i < 100; i++) w.note(warmMemo(w.plan()), { signer: Keypair.generate().publicKey });
  await send(9_000);
  assert.equal(checks, 3);
  assert.equal(w.warmReads.length, 0);
});

test("PFP_WARM: needs PFP_WS_WAKE=1; without it the config is as before", () => {
  const base = { PFP_RPC_URL: "https://r.invalid", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "d", PFP_USER_FEEDS: "1", PFP_ADAPTER_PROGRAM: "a", PFP_CORE_PROGRAM: "c" };
  const wake = { ...base, PFP_WS_WAKE: "1", PFP_WS_URL: "wss://w.invalid" };
  assert.deepEqual(parseConfig({ ...base, PFP_WARM: "1" }, []), parseConfig(base, []));
  assert.deepEqual(parseConfig({ ...wake, PFP_WARM: "0" }, []), parseConfig(wake, []));
  assert.deepEqual(parseConfig({ ...wake, PFP_WARM: "1" }, []), { ...parseConfig(wake, []), warm: true });
});
