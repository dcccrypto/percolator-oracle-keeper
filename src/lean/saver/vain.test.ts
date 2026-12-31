/** More is due than there are places for: what was tried in vain comes after everything else, and among itself in turns. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { Saver } from "./saver.js";

const program = Keypair.generate().publicKey;
/** 40 things that were tried in vain, each worth a hundred times as much as the others, and so many others; 5 places in each look. Gives back what was sent in each */
async function looks(others: number, n: number, vain = true): Promise<string[][]> {
  let slot = 100; const clock = { now: () => slot * 240, sleep: async () => undefined }, out: string[][] = [], job = (id: string, worth: bigint, v: boolean) => ({ id, kind: "two", market: "T", who: [], worth, stake: 0n, sure: true, text: id, vain: v, ixs: () => [new TransactionInstruction({ programId: program, keys: [], data: Buffer.from(id) })] });
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: {} as any, payer: Keypair.generate(), live: true, perMin: 240, dice: Math.random, log: () => undefined }), x = s as any; x.hand = async (ixs: TransactionInstruction[]) => { out.at(-1)!.push(...ixs.map((i) => i.data.toString())); return { ok: true, sig: "s" }; };
  x.wants = () => [...Array.from({ length: 40 }, (_, i) => job(`vain${i}`, 1_000_000n, vain)), ...Array.from({ length: others }, (_, i) => job(`new${i}`, 10_000n, false))];
  for (let k = 0; k < n; k++, slot += 10) { s.slot = slot; s.pools.set("T", { slot, pool: { m: { key: "T", lastOracleSlot: 1n, markPrice: 1n }, keys: {} } as any }); out.push([]); s.send(s.plan(), 5); await new Promise((r) => setImmediate(r)); } return out;
}
test("VAIN_LAST who was not tried in vain goes first, whatever is worth more", async () => {
  for (const l of await looks(3, 20)) { assert.equal(l.length, 5); assert.equal(l.filter((x) => x.startsWith("new")).length, 3); }
  assert.ok((await looks(3, 20, false)).flat().filter((x) => x.startsWith("new")).length < 10, "without that mark they would seldom have a place");
});
test("VAIN_TURNS and those who were have a place in turns", async () => { const l = (await looks(1, 40)).flat().filter((x) => x.startsWith("vain")), n = new Map<string, number>(); for (const x of l) n.set(x, (n.get(x) ?? 0) + 1); assert.equal(l.length, 160); assert.deepEqual([...n.values()], Array(40).fill(4)); });
