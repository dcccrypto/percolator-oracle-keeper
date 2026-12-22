/**
 * keeper#571 round 5: the liquidator's reads carry minContextSlot (its own last landed transaction); a node behind it answers -32016.
 * Through the real failover wrapper (buildLeanRpc, two endpoints): the next endpoint is asked within the same call (it may have the slot); a node
 * that is only behind is never parked, marked down or made the active endpoint; when every node is behind the caller gets the -32016 error itself
 * (and the failover does not report an outage).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { buildLeanRpc } from "./rpc.ts";

const GEN = "LocalGenesisHash1111111111111111111111111111";
const U0 = "http://127.0.0.1:18901", U1 = "http://127.0.0.1:18902";

function world(slots: Record<string, number>, httpFail: Record<string, number> = {}) {
  const asked: { url: string; method: string; floor?: number }[] = [];
  const base = async (input: any, init?: any) => {
    const body = JSON.parse(String(init?.body ?? "{}")), url = String(input), m = String(body.method);
    const slot = slots[url];
    const cfg = Array.isArray(body.params) ? body.params.find((x: any) => x && typeof x === "object" && !Array.isArray(x)) : undefined;
    asked.push({ url, method: m, floor: cfg?.minContextSlot });
    const reply = (o: object) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...o }), { status: 200, headers: { "content-type": "application/json" } });
    const ok = (result: unknown) => reply({ result });
    if (m === "getGenesisHash") return ok(GEN);
    if (m === "getSlot") return ok(slot);
    if (m === "getEpochInfo") return ok({ absoluteSlot: slot, blockHeight: slot, epoch: 1, slotIndex: 1, slotsInEpoch: 432000 });
    if (m === "getLatestBlockhash") return ok({ context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: slot + 150 } });
    if (m === "getMultipleAccounts") {
      if (httpFail[url]) return new Response(JSON.stringify({ error: "upstream" }), { status: httpFail[url], headers: { "content-type": "application/json" } });
      if (cfg?.minContextSlot !== undefined && slot < cfg.minContextSlot) return reply({ error: { code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: slot } } });
      return ok({ context: { slot }, value: [null] });
    }
    return ok(null);
  };
  return { asked, base };
}
const reads = (a: { method: string }[]) => a.filter((x) => x.method === "getMultipleAccounts") as { url: string; floor?: number; method: string }[];
const K = [PublicKey.default];

test("#0 is behind the floor, #1 has it: the same call is served by #1; nothing is parked, `active` stays #0, #0 serves again once it has the slot", async () => {
  const slots = { [U0]: 500, [U1]: 520 };
  const w = world(slots);
  const logs: string[] = [];
  const rpc = await buildLeanRpc({ cluster: "local", primary: U0, env: { LEAN_LOCAL_GENESIS: GEN, LEAN_RPC_FALLBACKS: U1 }, base: w.base as any, log: (l) => logs.push(l) });
  assert.ok(rpc.failover);
  const r = await rpc.conn.getMultipleAccountsInfoAndContext(K, { commitment: "confirmed", minContextSlot: 510 });
  assert.equal(r.context.slot, 520, "served by the node that has the slot");
  assert.deepEqual(reads(w.asked).map((x) => x.url), [U0, U1], "#0 asked first (behind), then #1 in the same call");
  assert.ok(reads(w.asked).every((x) => x.floor === 510), "the floor travels in every request");
  const s = rpc.failover!.snapshot();
  assert.equal(s.activeIndex, 0, "a node that is only behind does not move active");
  assert.equal(s.switches, 0);
  assert.ok(s.endpoints.every((e) => e.consecutiveFailures === 0), JSON.stringify(s.endpoints.map((e) => [e.state, e.consecutiveFailures])));
  assert.equal(s.endpoints[0].downForMs, 0, "#0 not parked");
  slots[U0] = 515; // #0 catches up
  w.asked.length = 0;
  const r2 = await rpc.conn.getMultipleAccountsInfoAndContext(K, { commitment: "confirmed", minContextSlot: 510 });
  assert.equal(r2.context.slot, 515);
  assert.deepEqual(reads(w.asked).map((x) => x.url), [U0], "#0 is first again and serves");
  assert.ok(!logs.some((l) => /ALL ENDPOINTS DOWN|ALERT/.test(l)), logs.join("\n"));
});

test("every node is behind the floor: the caller gets the -32016 error itself, no outage is reported, nothing is parked", async () => {
  const w = world({ [U0]: 500, [U1]: 503 });
  const logs: string[] = [];
  const rpc = await buildLeanRpc({ cluster: "local", primary: U0, env: { LEAN_LOCAL_GENESIS: GEN, LEAN_RPC_FALLBACKS: U1 }, base: w.base as any, log: (l) => logs.push(l) });
  for (let i = 0; i < 3; i++) await assert.rejects(() => rpc.conn.getMultipleAccountsInfoAndContext(K, { commitment: "confirmed", minContextSlot: 510 }), (e: any) => e?.code === -32016 || /minimum context slot/i.test(String(e?.message)));
  assert.deepEqual(reads(w.asked).map((x) => x.url), [U0, U1, U0, U1, U0, U1], "every endpoint is asked on every call");
  const s = rpc.failover!.snapshot();
  assert.equal(s.status, "ok");
  assert.ok(s.endpoints.every((e) => e.downForMs === 0 && e.consecutiveFailures === 0), JSON.stringify(s.endpoints));
  assert.ok(!logs.some((l) => /ALL ENDPOINTS DOWN|ALERT/.test(l)), logs.join("\n"));
  const r = await rpc.conn.getMultipleAccountsInfoAndContext(K, { commitment: "confirmed" });
  assert.equal(r.context.slot, 500, "a read without a floor is served as before");
});

for (const status of [429, 500]) test(`#0 is behind the floor and #1 answers HTTP ${status}: the caller gets the -32016 (a node that is only behind is not an outage), no outage is reported`, async () => {
  const w = world({ [U0]: 500, [U1]: 520 }, { [U1]: status });
  const logs: string[] = [];
  const rpc = await buildLeanRpc({ cluster: "local", primary: U0, env: { LEAN_LOCAL_GENESIS: GEN, LEAN_RPC_FALLBACKS: U1 }, base: w.base as any, log: (l) => logs.push(l) });
  await assert.rejects(() => rpc.conn.getMultipleAccountsInfoAndContext(K, { commitment: "confirmed", minContextSlot: 510 }), (e: any) => e?.code === -32016 || /minimum context slot/i.test(String(e?.message)), "the keeper must see -32016 (wait, then skip with the BEHIND alarm), not the fallback's HTTP error");
  assert.deepEqual(reads(w.asked).map((x) => x.url), [U0, U1]);
  assert.ok(!logs.some((l) => /ALL ENDPOINTS DOWN|ALERT/.test(l)), logs.join("\n"));
});
