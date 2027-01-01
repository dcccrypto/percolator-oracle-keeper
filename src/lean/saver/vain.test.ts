/** More is due than there are places for: what was tried in vain comes after everything else, and among itself in turns. With closes by op 22 of healthy seats a day after the end of their pool, the only thing that is ever marked so */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { Saver } from "./saver.js";

const program = Keypair.generate().publicKey, keys = Array.from({ length: 80 }, () => Keypair.generate().publicKey);
/** how many requests for seats the last look may make */ let reads = 0;
/** 40 seats that were asked for in vain, each worth a hundred times as much as the others, and so many others; 5 places in each look. `pools`: over so many. Gives back who was in each transaction of each look */
async function looks(others: number, n: number, { vain = true, pools = 1 } = {}): Promise<string[][][]> {
  let slot = 100, now: string[][] = []; const clock = { now: () => slot * 240, sleep: async () => undefined }, out: string[][][] = [], name = new Map<string, string>(), job = (id: string, i: number, worth: bigint, v: boolean) => { const k = keys[v ? i : 40 + i]; name.set(k.toBase58(), id); return { id, kind: "under", market: `T${i % pools}`, who: [], worth, stake: 0n, sure: false, text: id, seat: { seat: k, portfolio: k }, ...(v && vain ? { vain } : {}), ixs: () => [] }; };
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: {} as any, payer: Keypair.generate(), live: true, perMin: 240, dice: Math.random, log: () => undefined }), x = s as any;
  x.made = (l: any[]) => [new TransactionInstruction({ programId: program, keys: l.map((j) => ({ pubkey: j.seat.portfolio, isSigner: false, isWritable: true })), data: Buffer.alloc(1) })]; x.hand = async (ixs: TransactionInstruction[]) => { now.push(ixs.flatMap((i) => i.keys.map((k) => name.get(k.pubkey.toBase58())!))); return { ok: true, sig: "s" }; };
  x.wants = () => [...Array.from({ length: 40 }, (_, i) => job(`vain${i}`, i, 1_000_000n, true)), ...Array.from({ length: others }, (_, i) => job(`new${i}`, i, 10_000n, false))];
  for (let k = 0; k < n; k++, slot += 10) { s.slot = slot; for (let i = 0; i < pools; i++) s.pools.set(`T${i}`, { slot, pool: { m: { key: `T${i}`, lastOracleSlot: 1n, markPrice: 1n }, keys: {} } as any }); now = []; s.send(s.plan(), 5); await new Promise((r) => setImmediate(r)); out.push(now); reads = x.most; } return out;
}
const fresh = (l: readonly string[]) => l.filter((x) => x.startsWith("new")).length;
for (const pools of [1, 40]) {
  test(`VAIN_LAST who was not tried in vain goes first, whatever is worth more, and with none of those in one transaction: ${pools} pool(s)`, async () => {
    for (const l of await looks(7, 20, { pools })) { assert.equal(l.filter((x) => !fresh(x)).length, 1, "a quarter of the places, one at least"); assert.equal(fresh(l.flat()), 7); assert.ok(l.every((x) => fresh(x) === 0 || fresh(x) === x.length), "one transaction has both"); assert.equal(l.filter((x) => fresh(x)).length, pools > 1 ? 3 : 1, "as few as hold them"); }
    assert.equal(reads, 4, "who was tried in vain and waits takes no reads from the looks at others"); assert.ok((await looks(7, 20, { pools, vain: false })).some((l) => fresh(l.flat()) < 7), "without that mark some would have to wait");
  });
  test(`VAIN_TURNS and those who were have a place in turns: ${pools} pool(s)`, async () => {
    const l = (await looks(7, 40, { pools })).map((x) => x.flat().filter((y) => y.startsWith("vain"))), last = new Map<string, number>(); let most = 0; l.forEach((x, i) => { for (const y of x) { most = Math.max(most, i - (last.get(y) ?? -1)); last.set(y, i); } }); assert.equal(last.size, 40); for (const i of last.values()) most = Math.max(most, l.length - i);
    const each = Math.min(...l.map((x) => x.length)); assert.ok(most <= Math.ceil(40 / each) + 1, `one waited for ${most} looks, with ${each} places in each`);
  });
}
