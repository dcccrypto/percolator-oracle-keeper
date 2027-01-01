/** reader.ts asks which program is live: only once this worker's node has shown the one that has the rule of a pool's last day does anything here go by that rule */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { AGAIN_MS, RULE_MS, Reader, SHOWN_MS } from "./reader.js";

function world() {
  let ms = 1_000_000, asked = 0, shows: Buffer | null | "none" = "none"; const lines: string[] = [], r = new Reader({ nodes: new Nodes([{} as any], { now: () => ms, sleep: async () => undefined }), pins: { riskController: Keypair.generate().publicKey } as any, log: (l) => lines.push(l) }), z = r as any;
  z.get = async (keys: any[]) => { asked++; if (shows === "none") throw new Error("no answer"); return { slot: 1, unix: 0n, of: new Map([[keys[0].toBase58(), shows && { data: shows, owner: keys[0] }]]) }; };
  return { lines, /** so many ms later: has it that rule then, and how often has it asked */ at: async (more: number, s: typeof shows) => { ms += more; shows = s; asked = 0; await z.learnRule(); return [z.ruled, asked]; } };
}
/** the program data as a node shows them: a header of 45 bytes, then the file */ const data = (file: string) => Buffer.concat([Buffer.alloc(45), fs.readFileSync(new URL(`../rewrite/e2e/programs/${file}`, import.meta.url))]).subarray(0, 1_024), TODAY = data("risk_controller.so"), NEXT = data("risk_controller_next.so"), OTHER = Buffer.from(NEXT).fill(1, 1_000, 1_001);
test("RULE_NONE without an answer, with a short one, and with a program that it does not know it goes on as if no pool ever ended; it asks again after AGAIN_MS when nothing was shown", async () => {
  const w = world(); assert.deepEqual(await w.at(0, "none"), [false, 1]); assert.deepEqual(await w.at(AGAIN_MS - 1, "none"), [false, 0]); assert.deepEqual(await w.at(1, null), [false, 1]); assert.deepEqual(await w.at(AGAIN_MS, Buffer.alloc(45)), [false, 1]); assert.deepEqual(await w.at(AGAIN_MS, TODAY), [false, 1]); assert.deepEqual(await w.at(RULE_MS - 1, NEXT), [false, 0]); assert.deepEqual(w.lines, []);
  assert.deepEqual(await w.at(1, NEXT), [true, 1]); assert.equal(w.lines.length, 1); assert.deepEqual(await w.at(RULE_MS - 1, OTHER), [true, 0]); assert.deepEqual(await w.at(1, OTHER), [false, 1], "another program, of which nobody has said that it has the rule");
});
test("RULE_BACK a program that is put back is seen within RULE_MS, and one that is updated again; what a node showed counts for SHOWN_MS when it shows nothing any more", async () => {
  const w = world(); assert.deepEqual(await w.at(0, NEXT), [true, 1]); assert.deepEqual(await w.at(RULE_MS, TODAY), [false, 1]); assert.deepEqual(await w.at(RULE_MS, "none"), [false, 1]); assert.deepEqual(await w.at(AGAIN_MS, NEXT), [true, 1]); assert.equal(w.lines.length, 3);
  let t = 0, last: unknown[] = []; for (let step = RULE_MS; t + step < SHOWN_MS; step = AGAIN_MS) { t += step; last = await w.at(step, "none"); assert.deepEqual(last, [true, 1]); } assert.deepEqual(await w.at(SHOWN_MS - t, "none"), [false, 1]);
});
