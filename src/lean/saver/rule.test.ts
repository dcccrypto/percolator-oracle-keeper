/** reader.ts asks which program is live: has it the rule of a pool's last day? */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { AGAIN_MS, RULE_MS, Reader } from "./reader.js";

function world() {
  let ms = 1_000_000, asked = 0, shows: Buffer | null | "none" = "none"; const lines: string[] = [], r = new Reader({ nodes: new Nodes([{} as any], { now: () => ms, sleep: async () => undefined }), pins: { riskController: Keypair.generate().publicKey } as any, log: (l) => lines.push(l) }), z = r as any;
  z.get = async (keys: any[]) => { asked++; if (shows === "none") throw new Error("no answer"); return { slot: 1, unix: 0n, of: new Map([[keys[0].toBase58(), shows && { data: shows, owner: keys[0] }]]) }; };
  return { lines, /** so many ms later: what it goes by then, and how often it has asked */ at: async (more: number, s: typeof shows) => { ms += more; shows = s; asked = 0; await z.learnRule(); return [z.rule, asked]; } };
}
/** the program data as a node shows them: a header of 45 bytes, then the file */ const data = (file: string) => Buffer.concat([Buffer.alloc(45), fs.readFileSync(new URL(`../rewrite/e2e/programs/${file}`, import.meta.url))]).subarray(0, 1_024), TODAY = data("risk_controller.so"), NEXT = data("risk_controller_next.so");
test("RULE_NONE without an answer it goes by the rule, and asks again after AGAIN_MS; once it has one, a missing or short one changes nothing", async () => {
  const w = world(); assert.deepEqual(await w.at(0, "none"), [true, 1]); assert.deepEqual(await w.at(AGAIN_MS - 1, "none"), [true, 0]); assert.deepEqual(await w.at(1, null), [true, 1]); assert.deepEqual(await w.at(AGAIN_MS, Buffer.alloc(45)), [true, 1]); assert.deepEqual(w.lines, []);
  assert.deepEqual(await w.at(AGAIN_MS, NEXT), [true, 1]); assert.deepEqual(await w.at(RULE_MS - 1, "none"), [true, 0]); assert.deepEqual(await w.at(1, "none"), [true, 1]);
});
test("RULE_BACK it asks once in RULE_MS for good: a program that is put back is seen, and one that is updated again", async () => {
  const w = world();
  assert.deepEqual(await w.at(0, NEXT), [true, 1]); assert.deepEqual(await w.at(RULE_MS, TODAY), [false, 1]); assert.deepEqual(await w.at(RULE_MS, "none"), [false, 1], "as it was"); assert.deepEqual(await w.at(RULE_MS, NEXT), [true, 1]); assert.equal(w.lines.length, 3);
});
