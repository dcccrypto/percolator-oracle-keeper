/** reader.ts asks which program is live: only once this worker's node has shown the one that has the rule of a pool's last day does anything here go by that rule */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { AGAIN_MS, ASK_MS, RULE_MS, Reader, SHOWN_MS } from "./reader.js";

function world() {
  let ms = 1_000_000, asked = 0, shows: Buffer | null | "none" | "silent" = "none", late: () => void = () => undefined; const lines: string[] = [];
  const node = { getMultipleAccountsInfoAndContext: async (_: unknown, o: { dataSlice: { length: number } }) => { asked++; if (shows === "none") throw new Error("no answer"); if (shows === "silent") return new Promise(() => undefined); return { context: { slot: 1 }, value: [shows && { data: shows.subarray(0, o.dataSlice.length) }] }; } }, nodes = new Nodes([node as any], { now: () => ms, sleep: (n) => (n < 4_000 ? Promise.resolve() : new Promise<void>((r) => { late = r; })) });
  const z = new Reader({ nodes, pins: { riskController: Keypair.generate().publicKey } as any, log: (l) => lines.push(l) }) as any;
  return { lines, /** requests that the looks are paced by */ paced: () => nodes.asked, /** so many ms later: has it that rule then, and how often has it asked */ at: async (more: number, s: typeof shows) => { ms += more; shows = s; asked = 0; const q = z.learnRule(); if (s === "silent") for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); late(); } await q; return [z.ruled, asked]; } };
}
/** the program data as a node shows them: a header of 45 bytes with the slot in which it was made live, then the file */ const data = (file: string, slot: bigint) => { const h = Buffer.alloc(45); h.writeBigUInt64LE(slot, 4); return Buffer.concat([h, fs.readFileSync(new URL(`../rewrite/e2e/programs/${file}`, import.meta.url)), Buffer.alloc(8)]); }, TODAY = data("risk_controller.so", 1n), NEXT = data("risk_controller_next.so", 2n), /** one byte of it is another one, far from its beginning */ OTHER = data("risk_controller_next.so", 3n); OTHER[100_000] ^= 1;
test("RULE_NONE without an answer, with a short one, and with a program that it does not know it goes on as if no pool ever ended; it asks once in ASK_MS then", async () => {
  const w = world(); assert.deepEqual(await w.at(0, "none"), [false, 3]); assert.deepEqual(await w.at(ASK_MS - 1, "none"), [false, 0]); assert.deepEqual(await w.at(1, null), [false, 3]); assert.deepEqual(await w.at(ASK_MS, Buffer.alloc(44)), [false, 3]); assert.deepEqual(await w.at(ASK_MS, TODAY), [false, 2], "the header, and the file"); assert.deepEqual(await w.at(ASK_MS, TODAY), [false, 1], "read once"); assert.deepEqual(await w.at(ASK_MS - 1, NEXT), [false, 0]); assert.deepEqual(await w.at(1, "silent"), [false, 3]); assert.deepEqual(await w.at(ASK_MS - 1, NEXT), [false, 0]); assert.deepEqual(w.lines, []); assert.equal(w.paced(), 0, "none of them takes a request from the looks");
  assert.deepEqual(await w.at(1, NEXT), [true, 2]); assert.equal(w.lines.length, 1); assert.deepEqual(await w.at(RULE_MS - 1, OTHER), [true, 0]); assert.equal(w.paced(), 0); assert.deepEqual(await w.at(1, OTHER), [false, 2], "another program, of which nobody has said that it has the rule"); assert.equal(w.paced(), 2, "from then on they are counted");
});
test("RULE_BACK a program that is put back is seen within RULE_MS, and one that is updated again; what a node showed counts for SHOWN_MS when it shows nothing any more", async () => {
  const w = world(); assert.deepEqual(await w.at(0, NEXT), [true, 2]); assert.deepEqual(await w.at(RULE_MS, NEXT), [true, 1]); assert.deepEqual(await w.at(RULE_MS, TODAY), [false, 2]); assert.deepEqual(await w.at(ASK_MS, "none"), [false, 3]); assert.deepEqual(await w.at(ASK_MS, NEXT), [true, 2]); assert.equal(w.lines.length, 3);
  let t = 0, last: unknown[] = []; for (let step = RULE_MS; t + step < SHOWN_MS; step = AGAIN_MS) { t += step; last = await w.at(step, "none"); assert.deepEqual(last, [true, 3]); } assert.deepEqual(await w.at(SHOWN_MS - t, "none"), [false, 3]);
});
