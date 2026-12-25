/** transactions on their way (flights.ts): who is left out, who travels with whom, when something is given up. The node is made up, no program */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { bench, chainOf } from "./fixtures/fixture.js";
import { Flights, type Member, type Parcel } from "./flights.js";
const key = () => Keypair.generate().publicKey.toBase58(), refuse = (n: number, code: number) => { throw new Error(`Transaction simulation failed: Error processing Instruction ${n + 1}: custom program error: 0x${code.toString(16)}`); };
function stage(send: (n: number, whole: number) => unknown = () => "sig", status: () => any = () => ({ context: { slot: 1 }, value: [null] })) {
  const b = bench(), sizes: number[] = [], chain = chainOf({ sendRawTransaction: (raw: Buffer) => { sizes.push(raw.length); return send(sizes.length, raw.length); }, getSignatureStatuses: status }, b.now); chain.see(1_000); let theirs = 0;
  const f = new Flights({ chain, live: true, now: b.now, log: b.log, theirs: () => { theirs++; } }); return { b, chain, f, sizes, theirs: () => theirs };
}
const member = (who: string, o: Partial<Member> = {}): Member => ({ who, n: 2, text: who.slice(0, 4), was: "x", fresh: true, left: 200, brings: [], ...o });
/** each member has two instructions behind one of our portfolio */
function parcel(members: Member[], o: Partial<Parcel> = {}): Parcel {
  const ix = (i: number) => new TransactionInstruction({ programId: PublicKey.default, keys: [], data: Buffer.from([i]) }), taker = o.taker === undefined ? "T" : o.taker;
  return { own: true, kind: "take", head: 1, ixs: Array.from({ length: 1 + 2 * members.length }, (_, i) => ix(i)), cu: 1_000, members, taker, uses: 0n, opens: false, ...o, without: (bad, money) => { let l = members.filter((m) => !bad.has(m.who)); if (money) l = l.slice(0, l.length >> 1); return l.length ? parcel(l, o) : null; } };
}
test("whoever makes the program refuse is left out and the rest goes at once, in the same transaction's place", async () => {
  const s = stage((n) => (n === 1 ? refuse(4, 122) : "sig")), l = Array.from({ length: 5 }, () => member(key())); await s.f.send(parcel(l)); assert.equal(s.sizes.length, 2); assert.equal(s.f.list.length, 1); assert.deepEqual(s.f.list[0].members, [l[0], l[2], l[3], l[4]]);
  assert.equal(s.f.marked(l[1].who, true), true); assert.equal(s.f.size(l[1].who, "take", true), 4); assert.equal(s.f.size(l[0].who, "take", true), 16); assert.equal(s.f.marked(l[1].who, false), false, "it says nothing about users' markets"); assert.equal(s.f.since(l[1].who, true), 1_000, "he is read again first");
});
test("he is well again (a gift, or another liquidator was first): the first time that means nothing, then he travels with his kind; four, two, alone", async () => {
  const m = member(key()), s = stage(() => refuse(2, 116)); for (const size of [16, 4, 2, 1, 1]) { await s.f.send(parcel([m])); assert.equal(s.f.size(m.who, "take", true), size); } assert.equal(s.f.list.length, 0);
});
test("a plan on an account that we read long ago is our own mistake: nothing is held against him", async () => {
  const m = member(key(), { fresh: false }), s = stage(() => refuse(2, 122)); for (let i = 0; i < 5; i++) await s.f.send(parcel([m])); assert.equal(s.f.size(m.who, "take", true), 16); assert.equal(s.f.marked(m.who, true), false);
});
test("our own portfolio has other markets, or too little money: no trader is blamed; for money half as many go", async () => {
  const l = Array.from({ length: 8 }, () => member(key())), a = stage(() => refuse(0, 122)); await a.f.send(parcel(l)); assert.ok(l.every((m) => !a.f.marked(m.who, true))); assert.equal(a.f.since("T", true), 1_000);
  const fresh = stage(() => refuse(1, 122)); await fresh.f.send(parcel(l, { head: 0 })); assert.ok(l.every((m) => !fresh.f.marked(m.who, true)), "a portfolio without a position is not refreshed: its first takeover says it");
  let n = 0; const b = stage(() => (n++ ? "sig" : refuse(16, 107))); await b.f.send(parcel(l)); assert.equal(b.f.list[0].members.length, 4); assert.ok(l.every((m) => !b.f.marked(m.who, true))); assert.equal(b.f.short("T"), true);
});
test("one transaction costs three requests at most, whoever spoils it; those who are left travel with half as many each time", async () => {
  const l = Array.from({ length: 16 }, () => member(key())), s = stage(() => refuse(2, 122)); await s.f.send(parcel(l)); assert.equal(s.sizes.length, 3); assert.equal(s.f.list.length, 0); assert.equal(s.f.size(l[9].who, "take", true), 8); await s.f.send(parcel(l.slice(3))); assert.equal(s.f.size(l[9].who, "take", true), 4);
});
test("failed on chain: the one who is named is marked, the others travel with 8, then 4, 2, 1, and with 16 again when something of theirs has landed; he comes back only when he has caused none for 150 slots", async () => {
  const he = member(key()), other = member(key()); let bad = true, at = 1_001; const s = stage(() => "sig", () => ({ context: { slot: 1_100 }, value: [bad ? { slot: 1_001, err: { InstructionError: [2, { Custom: 122 }] }, confirmationStatus: "confirmed" } : { slot: at, err: null, confirmationStatus: "confirmed" }] })), go = async () => { await s.f.send(parcel([he, other], { taker: null, head: 0 })); s.chain.see(s.chain.slot + 20); await s.f.ask(); };
  for (const size of [8, 4, 2, 1, 1]) { await go(); assert.equal(s.f.size(other.who, "take", true), size); } assert.equal(s.f.size(he.who, "take", true), 1); assert.equal(s.f.list.length, 0); bad = false; const last = s.chain.slot; at = last + 100; await go(); assert.equal(s.f.size(other.who, "take", true), 16); assert.equal(s.f.size(he.who, "take", true), 1, "one landing buys him nothing"); at = last + 160; await go(); assert.equal(s.f.size(he.who, "take", true), 2, "he comes back step by step");
});
test("while somebody makes transactions fail the chain is asked by the clock, not only by the bank of the last round", async () => {
  const s = stage(); await s.f.send(parcel([member(key())])); s.b.ms += 3_200; assert.equal(s.f.doubts, false); const t = stage((n) => (n === 1 ? refuse(2, 122) : "sig")); await t.f.send(parcel([member(key()), member(key())])); assert.equal(t.f.doubts, false); t.b.ms += 3_200; assert.equal(t.f.doubts, true);
});
test("not seen: planned again after 18 slots, sooner for whoever has little time; what it would bring on a user's market counts until it cannot land any more", async () => {
  const bring = { victim: "v", taker: "T", market: "M", side: 1, units: 1n, fee: 0n, most: 7n, newLeg: false, had: 0n }; for (const [left, gone] of [[200, 18], [3, 9]] as const) { const s = stage(); await s.f.send(parcel([member(key(), { left, brings: [bring] })], { own: false })); s.f.watch(() => undefined, 1_000 + gone - 1); assert.equal(s.f.list.length, 1, `${left}`); s.f.watch(() => undefined, 1_000 + gone); assert.equal(s.f.list.length, 0); assert.equal(s.f.mayBring("M", () => 0), 7n); s.f.watch(() => undefined, 1_300); assert.equal(s.f.mayBring("M", () => 0), 7n); s.f.watch(() => undefined, 1_301); assert.equal(s.f.mayBring("M", () => 0), 0n); assert.equal(s.theirs(), 1, "paid by users' markets"); }
});
test("a node that has too many requests did not take it; one that gives no answer in time may have", async () => {
  const a = stage(() => { throw new Error("429 Too Many Requests"); }); await a.f.send(parcel([member(key())])); assert.equal(a.f.list.length, 0); assert.equal(a.sizes.length, 1);
  const b = stage(() => { throw new Error("fetch failed"); }), m = member(key()); await b.f.send(parcel([m])); assert.equal(b.f.list.length, 1); assert.ok(b.f.busy(m.who, true)); assert.equal(b.f.busy(m.who, false) !== undefined, true, "users' work waits for ours"); const c = stage(); await c.f.send(parcel([m], { own: false })); assert.equal(c.f.busy(m.who, true), undefined, "ours does not wait for theirs");
});
