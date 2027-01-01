/** throwaway (measure branch only): the kit on a pool whose creator's lock ended more than a day ago */
import assert from "node:assert/strict";
import { Keypair, SystemProgram, TransactionInstruction, type Connection } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { LAST, test } from "../../rewrite/e2e/world.js";
import { keep } from "../../kit/kit.js";
import { endOf } from "../ended.js";
import { Sim, U, crankOf, seeded } from "./sim.js";

const T = { skip: missingPush, timeout: 900_000 }, DAY = 86_400_000;
for (const n of [12, 100]) test(`ZZ_ENDED the kit, a pool ended with ${n} seats: they are closed, and it keeps running`, T, async (c) => {
  const s = new Sim(5, LAST); s.slotMs = [240, 240]; const { w } = s, f = w.pushFeed("T0", U), l = w.launchUser(f), who = l.creator.publicKey; w.set(who, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);
  for (let i = 0; i < 40 && w.M(l.market).markPrice === 0n; i++) { await s.run(5); w.send([crankOf(w, l)]); }
  w.buffer(l.market, 5_000n * U); const p = w.pool(l, 100_000n * U, { riskAuth: who, lpAuth: who }), seats = Array.from({ length: n }, (_, i) => s.sit(p, 20 + (i % 9) * 10, i % 3 !== 2, 5_000));
  const key = Keypair.generate(), stop = new AbortController(), said: string[] = [], nd = s.node({ perSec: 2 }) as any; w.set(key.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000); let why: string | null | undefined;
  const left = () => w.get(key.publicKey)?.lamports ?? 0, conn = Object.assign(nd, { getGenesisHash: () => nd.getSlot().then(() => "here"), getBalanceAndContext: () => nd.getSlot().then((slot: number) => ({ context: { slot }, value: left() })) }) as Connection;
  void keep({ conn, key, chain: { genesis: "here", pins: s.pins }, clock: s.clock, say: (x) => said.push(x), stop, dice: seeded(36) }).then((x) => { why = x; });
  w.must([new TransactionInstruction({ programId: w.ids.risk_controller, data: Buffer.from([24]), keys: [{ pubkey: p.cfg, isSigner: false, isWritable: true }, { pubkey: who, isSigner: true, isWritable: false }] })], [l.creator]); assert.ok(endOf(w.get(p.cfg)!.data));
  await s.run(60); w.ms += 8.02 * DAY; await s.run(1); for (const x of w.feeds) if (x.live) w.post(x, x.price);
  const open = () => seats.filter((x) => s.open(x)).length, slots = await s.run(3_000, () => !open()); c.diagnostic(`ENDED ${n} seats: ${n - open()} closed after ${slots} slots; paid ${(1 - left() / 1e9).toFixed(6)} SOL; ${said.at(-1)}`); assert.equal(open(), 0); assert.equal(why, undefined); stop.abort(); await s.run(5);
});
