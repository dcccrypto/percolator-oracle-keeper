import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fanoutSignedPush,
  pushSendFanoutStats,
  setPushSendFanoutProvider,
} from "./push-send-fanout.ts";

const reset = () => {
  pushSendFanoutStats.attempted = 0;
  pushSendFanoutStats.accepted = 0;
  pushSendFanoutStats.failed = 0;
};
const tick = () => new Promise((r) => setTimeout(r, 40));

test("flag off: no extra send", async () => {
  reset();
  process.env.KEEPER_PUSH_SEND_FANOUT = "off";
  setPushSendFanoutProvider(() => [{ url: "https://b.example", ok: true }]);
  let calls = 0;
  fanoutSignedPush(new Uint8Array([1, 2, 3]), (async () => {
    calls++;
    return new Response(JSON.stringify({ result: "sig" }));
  }) as typeof fetch);
  await tick();
  assert.equal(calls, 0);
});

test("flag on: same signed bytes re-sent only to vetted extra endpoints", async () => {
  reset();
  process.env.KEEPER_PUSH_SEND_FANOUT = "on";
  setPushSendFanoutProvider(() => [
    { url: "https://b.example", ok: true },
    { url: "https://c.example", ok: false },
  ]);
  const seen: Array<{ url: string; body: { method: string; params: [string, { skipPreflight: boolean; maxRetries: number }] } }> = [];
  fanoutSignedPush(new Uint8Array([9, 8, 7]), (async (u: string, init: RequestInit) => {
    seen.push({ url: String(u), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ result: "sig" }));
  }) as unknown as typeof fetch);
  await tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://b.example");
  assert.equal(seen[0].body.method, "sendTransaction");
  assert.equal(seen[0].body.params[0], Buffer.from([9, 8, 7]).toString("base64"));
  assert.equal(seen[0].body.params[1].maxRetries, 0);
  assert.equal(seen[0].body.params[1].skipPreflight, true);
  assert.equal(pushSendFanoutStats.accepted, 1);
});

test("a failing extra endpoint is swallowed and counted", async () => {
  reset();
  process.env.KEEPER_PUSH_SEND_FANOUT = "on";
  setPushSendFanoutProvider(() => [{ url: "https://b.example", ok: true }]);
  fanoutSignedPush(new Uint8Array([1]), (async () => {
    throw new Error("ECONNRESET");
  }) as typeof fetch);
  await tick();
  assert.equal(pushSendFanoutStats.failed, 1);
  process.env.KEEPER_PUSH_SEND_FANOUT = "off";
  setPushSendFanoutProvider(null);
});

test("dry-run: no extra send even with the flag on", async () => {
  reset();
  process.env.KEEPER_PUSH_SEND_FANOUT = "on";
  process.env.DRY_RUN = "true";
  setPushSendFanoutProvider(() => [{ url: "https://b.example", ok: true }]);
  let calls = 0;
  fanoutSignedPush(new Uint8Array([1]), (async () => {
    calls++;
    return new Response(JSON.stringify({ result: "sig" }));
  }) as typeof fetch);
  await tick();
  assert.equal(calls, 0);
  delete process.env.DRY_RUN;
  process.env.KEEPER_PUSH_SEND_FANOUT = "off";
  setPushSendFanoutProvider(null);
});
