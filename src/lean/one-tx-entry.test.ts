import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { legsOf, signServer } from "../lean-one-tx.ts";
import { deriveRelayPda } from "./vendor/companions/feedrelay.js";
const pk = () => Keypair.generate().publicKey.toBase58();
test("the config names a market; its source and signer addresses are worked out, not typed", () => {
  const m = { name: "BTC", relay: pk(), cfg: pk(), market: pk(), percolator: pk(), feedId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" }, u = { ...m, name: "MEME", feedId: undefined, set: pk(), push: { program: pk(), feed: pk(), policyTag: 1 } }, [a, b] = legsOf({ genesisHash: "x", markets: [m, u] });
  assert.equal(a!.source.toBase58(), "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo"); assert.ok(a!.relayPda.equals(deriveRelayPda(a!.relay, a!.cfg)[0])); assert.equal(b!.source.toBase58(), u.push.feed); assert.throws(() => legsOf({ genesisHash: "x", markets: [{ ...m, feedId: undefined }] }), /32 bytes/);
});
test("the co-signer's door: token, path, size, and a refusal is a refusal", async () => {
  const T = "t".repeat(32), notes: string[] = []; assert.throws(() => signServer({ answer: () => ({}) as any }, "short", () => {}), /too short/); const s = signServer({ answer: (q: any) => { if (q.bad) throw new Error("co-signer refuses: slot"); return { legs: [], sig: "s" }; } }, T, (l) => notes.push(l)); await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r())); const u = `http://127.0.0.1:${(s.address() as any).port}`;
  const go = (path: string, h: any, body: string, method = "POST") => fetch(u + path, { method, headers: { ...h, connection: "close" }, ...(method === "POST" ? { body } : {}) }).then(async (r) => [r.status, await r.json()] as const), auth = { authorization: `Bearer ${T}` };
  assert.equal((await go("/sign", {}, "{}"))[0], 401); assert.equal((await go("/sign", { authorization: `Bearer ${"x".repeat(32)}` }, "{}"))[0], 401); assert.equal((await go("/other", auth, "{}"))[0], 404); assert.equal((await go("/sign", auth, "", "GET"))[0], 404); assert.deepEqual(await go("/sign", auth, "{}"), [200, { legs: [], sig: "s" }]); assert.equal((await go("/sign", auth, "not json"))[0], 409); assert.deepEqual(await go("/sign", auth, '{"bad":1}'), [409, { error: "co-signer refuses: slot" }]); assert.equal(notes.length, 2); s.close();
});
