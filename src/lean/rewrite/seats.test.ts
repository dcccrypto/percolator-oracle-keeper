/** Which portfolio sits in which seat, and the instruction for the pool's program. */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Seats, closeUnder } from "./seats.js";
import { whichKeeper } from "./main.js";
import { TX_MAX, txSize } from "./core.js";
import { SEAT_SIZE } from "./vendor/companions/orders.js";
import { deriveRcPda, deriveTakerRec } from "./vendor/companions/risk.js";

const key = () => Keypair.generate().publicKey, rc = key(), cfg = key();
const seat = (portfolio: PublicKey, owner = rc) => { const data = Buffer.alloc(SEAT_SIZE); data.writeUInt32LE(0x54534c50, 0); data[5] = 1; cfg.toBuffer().copy(data, 48); portfolio.toBuffer().copy(data, 80); return { data, owner, lamports: 1, slot: 1 }; };

test("the owner of a portfolio is asked once: a seat of this program that names this portfolio, or none for a minute", () => {
  let t = 0; const s = new Seats(rc, () => t), p = Array.from({ length: 6 }, () => ({ key: key().toBase58(), owner: key() })), [good, wallet, foreign, wrong, gone, lost] = p;
  assert.equal(s.wants(p, 2).length, 2); assert.deepEqual(s.wants(p, 100), p.map((x) => x.owner));
  s.use(new Map([[good.owner.toBase58(), seat(new PublicKey(good.key))], [wallet.owner.toBase58(), { data: Buffer.alloc(0), owner: PublicKey.default, lamports: 1, slot: 1 }], [foreign.owner.toBase58(), seat(new PublicKey(foreign.key), key())], [wrong.owner.toBase58(), seat(key())], [gone.owner.toBase58(), null]]));
  assert.deepEqual(s.get(good), { seat: good.owner, cfg: cfg.toBase58() }); for (const x of [wallet, foreign, wrong, gone, lost]) assert.equal(s.get(x), null);
  assert.deepEqual(s.wants(p, 100), [lost.owner], "that part of the read failed: asked again at once"); t = 60_000; assert.deepEqual(s.wants(p, 1), [lost.owner], "who was never looked up goes before those who had no seat a minute ago"); assert.equal(s.wants(p, 100).length, 5); s.keep(new Map([[wallet.key, 1]])); assert.equal(s.get(good), null); assert.equal(new Seats(null, () => t).wants(p, 100).length, 0);
});
test("a portfolio that was closed and came back at the same address in another seat: the old seat is not used, the new owner is asked at once", () => {
  const s = new Seats(rc, () => 0), k = key(), a = { key: k.toBase58(), owner: key() }, b = { key: a.key, owner: key() }, use = (x: typeof a) => { assert.deepEqual(s.wants([x], 9), [x.owner]); s.use(new Map([[x.owner.toBase58(), seat(k)]])); assert.ok(s.get(x)!.seat.equals(x.owner)); assert.equal(s.wants([x], 9).length, 0); };
  use(a); assert.equal(s.get(b), null); use(b); assert.equal(s.get(a), null);
});
test("closeUnder: the accounts in the program's order, and seven seats fit into a transaction", () => {
  const p = { cfg, percolator: key(), dex: key(), market: key(), lp: key(), relayCfg: key(), source: key() }, l = Array.from({ length: 7 }, () => ({ portfolio: key(), seat: key() })), ix = closeUnder(rc, p, l);
  assert.deepEqual([...ix.data], [22]); assert.ok(ix.programId.equals(rc)); assert.deepEqual(ix.keys.map((k) => k.pubkey.toBase58()), [p.cfg, p.percolator, p.dex, p.market, p.lp, deriveRcPda(rc, cfg)[0], p.relayCfg, p.source, ...l.flatMap((x) => [x.portfolio, x.seat, deriveTakerRec(rc, cfg, x.portfolio)[0]])].map((k) => k.toBase58()));
  assert.deepEqual(ix.keys.slice(0, 11).map((k) => k.isWritable), [true, false, false, true, true, false, false, false, true, true, true]); assert.ok(ix.keys.every((k) => !k.isSigner)); assert.ok(txSize([ix], key()) + 12 <= TX_MAX);
});
test("LEAN_KEEPER names the keeper; anything else is an error at start", () => { assert.equal(whichKeeper({}), "full"); assert.equal(whichKeeper({ LEAN_KEEPER: " launch " }), "launch"); assert.throws(() => whichKeeper({ LEAN_KEEPER: "lunch" }), /LEAN_KEEPER/); });
