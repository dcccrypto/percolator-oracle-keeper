/** ended.ts: when a pool counts as ended, which program closes its seats, and who goes together into one close */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { RC_CFG_SIZE } from "../rewrite/vendor/companions/risk.js";
import { ChainTime, RULE_MS, Rule, endOf, lastFor, together } from "./ended.js";
import { Nodes } from "./nodes.js";

function world() {
  let ms = 1_000_000, asked = 0, shows: Buffer | null | "none" | "silent" = "none"; const lines: string[] = [], timers: { at: number; f: () => void }[] = [];
  const node = { getMultipleAccountsInfoAndContext: async (_: unknown, o: { dataSlice: { length: number } }) => { asked++; if (shows === "none") throw new Error("no answer"); if (shows === "silent") return new Promise(() => undefined); return { context: { slot: 1 }, value: [shows && { data: shows.subarray(0, o.dataSlice.length) }] }; } }, nodes = new Nodes([node as any], { now: () => ms, sleep: (n) => new Promise<void>((f) => { timers.push({ at: ms + n, f }); }) }), z = new Rule(nodes, Keypair.generate().publicKey, (l) => lines.push(l));
  return { z, lines, now: () => ms, /** so many ms later (and time goes on while it gets no answer): does it count as live then, and how often has it asked */ at: async (more: number, s: typeof shows) => { ms += more; timers.length = 0; shows = s; asked = 0; let done = false; void z.learn().then(() => { done = true; }); for (;;) { await new Promise((r) => setImmediate(r)); if (done) return [z.on, asked]; timers.sort((x, y) => x.at - y.at); const x = timers.shift()!; ms = Math.max(ms, x.at); x.f(); } } };
}
/** the program data as a node shows them: a header of 45 bytes with the slot in which it was made live, then the file */ const data = (file: string, slot: bigint) => { const h = Buffer.alloc(45); h.writeBigUInt64LE(slot, 4); return Buffer.concat([h, fs.readFileSync(new URL(`../rewrite/e2e/programs/${file}`, import.meta.url)), Buffer.alloc(8)]); }, TODAY = data("risk_controller.so", 1n), NEXT = data("risk_controller_next.so", 2n), /** one byte of it is another one, far from its beginning */ OTHER = data("risk_controller_next.so", 3n); OTHER[100_000]! ^= 1;

test("RULE_NONE without an answer, with a short one, and with a program that is not known, no pool counts as ended", async () => {
  const w = world(), none = await w.at(0, "none"); assert.equal(none[0], false); assert.ok(Number(none[1]) >= 1); assert.equal(w.z.known, false); assert.deepEqual(await w.at(RULE_MS - 1, NEXT), [false, 0], "not asked again so soon"); assert.equal((await w.at(1, null))[0], false); assert.equal((await w.at(RULE_MS, Buffer.alloc(44)))[0], false); assert.equal((await w.at(RULE_MS, "silent"))[0], false); assert.equal(w.z.known, false);
  assert.deepEqual(await w.at(RULE_MS, TODAY), [false, 2], "the header, and the file"); assert.equal(w.z.known, true); assert.deepEqual(await w.at(RULE_MS - 1, NEXT), [false, 0]); assert.deepEqual(await w.at(1, TODAY), [false, 1], "the file is read once"); assert.deepEqual(w.lines, []); assert.deepEqual(await w.at(RULE_MS, NEXT), [true, 2]); assert.equal(w.lines.length, 1); assert.deepEqual(await w.at(RULE_MS, OTHER), [false, 2], "one byte is another one");
});
test("RULE_BACK a program that is put back is seen within RULE_MS, and one that is updated again; what a node showed counts for a minute when it gives no answer any more, and no longer when it answers and shows no program", async () => {
  const w = world(); assert.deepEqual(await w.at(0, NEXT), [true, 2]); assert.deepEqual(await w.at(RULE_MS, NEXT), [true, 1]); assert.deepEqual(await w.at(RULE_MS, TODAY), [false, 2]); assert.deepEqual(await w.at(RULE_MS, NEXT), [true, 2]); assert.equal(w.lines.length, 3);
  const from = w.now(); for (let step = RULE_MS, age = 0; age < 60_000; step = RULE_MS) { const [on] = await w.at(step, "none"); age = w.now() - from; assert.equal(on, age < 60_000, `${age} ms`); } assert.equal(w.z.known, false);
  assert.deepEqual((await w.at(RULE_MS, NEXT))[0], true); assert.deepEqual(await w.at(RULE_MS, null), [false, 1]); assert.equal(w.z.known, true, "what it showed a moment ago is no alarm yet"); assert.deepEqual(await w.at(RULE_MS, NEXT), [true, 1]);
  for (const no of [null, "none", "silent", Buffer.alloc(44)] as const) { const from = w.now(); let asked = 0; while (w.now() < from + 120_000) asked += Number((await w.at(1_000, no))[1]); assert.ok(asked <= 8, `asked ${asked} times in two minutes`); }
});
test("RULE_CLOCK the chain's clock is that of the newest answer: one more than an hour ahead of this machine is none, one more than an hour behind the last counts the second time; when all are ahead for a minute it says so", () => {
  let now = 0; const wall = 1_000_000_000, z = new ChainTime({ now: () => now, sleep: async () => undefined, wall: () => wall * 1_000 }), at = (by: number) => { z.take(BigInt(wall + by)); return Number(z.s) - wall; };
  assert.equal(at(-30), -30); assert.equal(at(3_600), 3_600, "an hour is not too much"); assert.equal(at(-20), 3_600); assert.equal(at(-19), -19); assert.equal(at(3_601), -19); assert.equal(at(30 * 86_400), -19); assert.equal(at(-25), -25, "nothing is kept");
  assert.equal(at(-86_400), -25); assert.equal(at(-24), -24); assert.equal(at(-86_400), -24); assert.equal(at(-86_399), -86_399); at(7_200); now = 59_999; at(7_200); assert.equal(z.off, false); now = 60_000; assert.equal(z.off, true); at(0); assert.equal(z.off, false);
});
test("RULE_END the end stands in the pool's config, a day before its seats can be closed; no lock, no notice and a config of another size have none", () => {
  const cfg = Buffer.alloc(RC_CFG_SIZE); cfg[6] = 0x80; cfg.writeBigUInt64LE(0x31765f4b434f4c50n, 216); cfg.writeBigUInt64LE(0xd3a97c1e5b60f284n, 224); const end = (x: bigint) => { const d = Buffer.from(cfg); d.writeBigUInt64LE(x, 200); return d; }, but = (f: (d: Buffer) => void) => { const d = end(1_000n); f(d); return d; };
  assert.equal(endOf(end(1_000n)), 1_000n); assert.equal(endOf(end(0xffff_ffff_ffff_ffffn)), null, "no notice"); for (const d of [but((x) => { x[6] = 0; }), but((x) => { x[216]! ^= 1; }), but((x) => { x[224]! ^= 1; }), end(1_000n).subarray(1), Buffer.alloc(0)]) assert.equal(endOf(d), null);
  assert.equal(lastFor(end(1_000n), 1_000n + 86_399n), undefined); assert.equal(lastFor(end(1_000n), 1_000n + 86_400n), 0); assert.equal(lastFor(end(1_000n), 1_000n + 86_460n), 60); assert.equal(lastFor(end(0xffff_ffff_ffff_ffffn), 1n << 62n), undefined);
});
test("RULE_TOGETHER next comes the side that brings the pool nearer to holding nothing, the largest first; when it holds nothing the side that the price favours", () => {
  const l = [["a", 5n], ["b", 9n], ["c", -7n], ["d", -2n], ["e", 1n]].map(([key, size]) => ({ key: key as string, size: size as bigint })), go = (held: bigint, up: boolean, most: number) => { const r = together(l, held, up, most); return [r.group.map((x) => x.key).join(""), r.held]; };
  assert.deepEqual(go(0n, true, 7), ["bcdae", 6n], "all of them, and what they add up to"); assert.deepEqual(go(0n, true, 1), ["b", 9n]); assert.deepEqual(go(0n, false, 1), ["c", -7n]); assert.deepEqual(go(0n, true, 2), ["bc", 2n]); assert.deepEqual(go(20n, false, 2), ["cd", 11n]); assert.deepEqual(go(-20n, false, 3), ["bae", -5n]); assert.deepEqual(go(20n, true, 3), ["cdb", 20n], "the other side when this one is out"); assert.deepEqual(together([], 3n, true, 7), { group: [], held: 3n });
});
