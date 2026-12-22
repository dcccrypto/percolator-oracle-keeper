/**
 * keeper#571 round 5: the liquidator's reads carry minContextSlot (its own last landed transaction); a node behind it answers -32016.
 * Through the real failover wrapper (buildLeanRpc with two endpoints) that answer must reach the caller as an error with code -32016 and must NOT
 * mark the endpoint down or park it: the next call goes to the same pool and succeeds once a node has the slot.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { buildLeanRpc } from "./rpc.ts";

test("a -32016 answer reaches the caller with its code, the endpoint stays up, the retry that follows succeeds", async () => {
  const GEN = "LocalGenesisHash1111111111111111111111111111";
  const asked: { url: string; method: string; floor?: number }[] = [];
  let behind = 2, slot = 500;
  const base = async (input: any, init?: any) => {
    const body = JSON.parse(String(init?.body ?? "{}")), url = String(input), m = String(body.method);
    const cfg = Array.isArray(body.params) ? body.params.find((x: any) => x && typeof x === "object" && !Array.isArray(x)) : undefined;
    asked.push({ url, method: m, floor: cfg?.minContextSlot });
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
    if (m === "getGenesisHash") return ok(GEN);
    if (m === "getSlot") return ok(slot);
    if (m === "getEpochInfo") return ok({ absoluteSlot: slot, blockHeight: slot, epoch: 1, slotIndex: 1, slotsInEpoch: 432000 });
    if (m === "getLatestBlockhash") return ok({ context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: slot + 150 } });
    if (m === "getMultipleAccounts") {
      if (cfg?.minContextSlot !== undefined && behind-- > 0) return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: slot - 3 } } }), { status: 200, headers: { "content-type": "application/json" } });
      return ok({ context: { slot }, value: [null] });
    }
    return ok(null);
  };
  const rpc = await buildLeanRpc({ cluster: "local", primary: "http://127.0.0.1:18901", env: { LEAN_LOCAL_GENESIS: GEN, LEAN_RPC_FALLBACKS: "http://127.0.0.1:18902" }, base: base as any });
  assert.ok(rpc.failover, "two endpoints: the failover wrapper is on");
  const k = [PublicKey.default];
  for (let i = 0; i < 2; i++) await assert.rejects(() => rpc.conn.getMultipleAccountsInfoAndContext(k, { commitment: "confirmed", minContextSlot: 510 }), (e: any) => e?.code === -32016 || /minimum context slot/i.test(String(e?.message)));
  const r = await rpc.conn.getMultipleAccountsInfoAndContext(k, { commitment: "confirmed", minContextSlot: 510 });
  assert.equal(r.context.slot, 500);
  const reads = asked.filter((a) => a.method === "getMultipleAccounts");
  assert.equal(reads.length, 3, "one request per call: a -32016 is not failed over to the other endpoint as if it were down: " + JSON.stringify(reads));
  assert.ok(reads.every((a) => a.floor === 510), "the floor travels in the request");
  assert.equal(reads.every((a) => a.url === reads[0].url), true, "same endpoint every time (primary not parked)");
});
