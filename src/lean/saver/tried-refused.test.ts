/** The count of how long a mark was tried, when the usual way is refused and the other way moves it (work.ts takes the other one from 40 slots on, every other time). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { Saver } from "./saver.js";

const program = Keypair.generate().publicKey;
test("a mark that moves although ours was refused a moment ago is counted on; one that moves with nothing refused for a whole turn is not", async (c) => {
  let slot = 0, price = 1_000n, refuse = true; const told: number[] = [], clock = { now: () => slot * 240, sleep: async () => undefined };
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: {} as any, payer: Keypair.generate(), live: true, perMin: 240, log: () => undefined }), x = s as any;
  x.hand = async () => (refuse ? { ok: false, refused: true, index: 0, code: 1, why: "no", logs: [] } : { ok: true, sig: "s" });
  x.wants = (late: (id: string) => number) => { told.push(late("mark:T0")); return [{ id: "mark:T0", kind: "mark", market: "T0", who: [], worth: 1n, stake: 0n, sure: true, text: "T0", ixs: () => [new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(10) })] }]; };
  const look = async (n: number) => { slot = s.slot = n; s.pools.set("T0", { slot, pool: { m: { key: "T0", lastOracleSlot: price, markPrice: price }, keys: {} } as any }); s.send(s.plan(), 100); await new Promise((r) => setImmediate(r)); };
  for (let n = 100; n <= 140; n += 10) await look(n); assert.equal(told.at(-1), 40);
  refuse = false; for (let n = 150; n <= 180; n += 10) { price++; await look(n); } assert.equal(told.at(-1), 80, "counted on");
  for (let n = 190; n <= 240; n += 10) { price++; await look(n); } c.diagnostic(`tried for ${told.join(", ")} slots`); assert.ok(told.at(-1)! <= 10, "begun anew");
});
