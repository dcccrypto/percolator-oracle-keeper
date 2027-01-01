/** More is due than there are places for: closes by op 22 of healthy seats a day after the end of their pool come after everything else, and go among themselves in turns. Nothing else is ever marked so */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { Saver } from "./saver.js";

const program = Keypair.generate().publicKey, keys = Array.from({ length: 80 }, () => Keypair.generate().publicKey);
/** how many requests for seats the last look may make */ let reads = 0;
/** 40 such seats, each worth a hundred times as much as the others, and so many others; 5 places in each look. `pools`: over so many. Gives back who was in each transaction of each look */
async function looks(others: number, n: number, { after = true, pools = 1, rest = {} as { every?: number; pause?: number } } = {}): Promise<string[][][]> {
  let slot = 100, now: string[][] = []; const clock = { now: () => slot * 240, sleep: async () => undefined }, out: string[][][] = [], name = new Map<string, string>(), job = (id: string, i: number, worth: bigint, v: boolean) => { const k = keys[v ? i : 40 + i]; name.set(k.toBase58(), id); return { id, kind: "under", market: `T${i % pools}`, who: [], worth, stake: 0n, sure: false, text: id, seat: { seat: k, portfolio: k }, ...(v ? (after ? { after } : {}) : rest), ixs: () => [] }; };
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: {} as any, payer: Keypair.generate(), live: true, perMin: 240, dice: Math.random, log: () => undefined }), x = s as any;
  x.made = (l: any[]) => [new TransactionInstruction({ programId: program, keys: l.map((j) => ({ pubkey: j.seat.portfolio, isSigner: false, isWritable: true })), data: Buffer.alloc(1) })]; x.hand = async (ixs: TransactionInstruction[]) => { now.push(ixs.flatMap((i) => i.keys.map((k) => name.get(k.pubkey.toBase58())!))); return { ok: true, sig: "s" }; };
  x.wants = () => [...Array.from({ length: 40 }, (_, i) => job(`well${i}`, i, 1_000_000n, true)), ...Array.from({ length: others }, (_, i) => job(`new${i}`, i, 10_000n, false))];
  for (let k = 0; k < n; k++, slot += 10) { s.slot = slot; for (let i = 0; i < pools; i++) s.pools.set(`T${i}`, { slot, pool: { m: { key: `T${i}`, lastOracleSlot: 1n, markPrice: 1n }, keys: {} } as any }); now = []; s.send(s.plan(), 5); await new Promise((r) => setImmediate(r)); out.push(now); reads = x.most; x.stats.looks++; } return out;
}
const fresh = (l: readonly string[]) => l.filter((x) => x.startsWith("new")).length;
for (const pools of [1, 40]) {
  test(`AFTER_ALL all other work goes first, whatever is worth more, and with none of those in one transaction: ${pools} pool(s)`, async () => {
    for (const [i, l] of (await looks(7, 20, { pools })).entries()) { assert.equal(l.filter((x) => !fresh(x)).length, i % 4 ? 0 : 1, "a quarter of the places, one at least, in every fourth look"); assert.equal(fresh(l.flat()), 7); assert.ok(l.every((x) => fresh(x) === 0 || fresh(x) === x.length), "one transaction has both"); assert.equal(l.filter((x) => fresh(x)).length, pools > 1 ? 3 : 1, "as few as hold them"); }
    assert.equal(reads, 4, "who is well and waits takes no reads from the looks at others"); assert.ok((await looks(7, 20, { pools, after: false })).some((l) => fresh(l.flat()) < 7), "without that mark some would have to wait");
  });
  test(`AFTER_TURNS and those who are well have a place in turns: ${pools} pool(s)`, async () => {
    const l = (await looks(7, 160, { pools })).filter((_, i) => i % 4 === 0).map((x) => x.flat().filter((y) => y.startsWith("well"))), last = new Map<string, number>(); let most = 0; l.forEach((x, i) => { for (const y of x) { most = Math.max(most, i - (last.get(y) ?? -1)); last.set(y, i); } }); assert.equal(last.size, 40); for (const i of last.values()) most = Math.max(most, l.length - i);
    const each = Math.min(...l.map((x) => x.length)); assert.ok(most <= Math.ceil(40 / each) + 1, `one waited for ${most} looks, with ${each} places in each`);
  });
  for (const [name, n, rest] of <const>[["nothing else is due", 0, {}], ["what else there is has time: it is asked for now and then", 7, { every: 5 }], ["what else there is may rest", 7, { pause: 5 }]]) test(`AFTER_ALONE they have a place in every look when ${name}: ${pools} pool(s)`, async () => {
    for (const l of await looks(n, 20, { pools, rest })) assert.equal(l.filter((x) => x.some((y) => y.startsWith("well"))).length, 1);
  });
}
