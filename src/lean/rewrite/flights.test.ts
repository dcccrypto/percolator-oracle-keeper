/** transactions on their way (flights.ts): who is left out, who travels with whom, when something is given up. The node is made up, no program */
import test from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetInstruction, ComputeBudgetProgram, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { bench, chainOf } from "./fixtures/fixture.js";
import { Flights, stamp, type Member, type Parcel } from "./flights.js";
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
  const he = member(key()), other = member(key()), more = Array.from({ length: 14 }, () => member(key())); let bad = true, at = 1_001; const s = stage(() => "sig", () => ({ context: { slot: 1_100 }, value: [bad ? { slot: 1_001, err: { InstructionError: [2, { Custom: 122 }] }, confirmationStatus: "confirmed" } : { slot: at, err: null, confirmationStatus: "confirmed" }] })), go = async () => { await s.f.send(parcel([he, other, ...more], { taker: null, head: 0 })); s.chain.see(s.chain.slot + 20); await s.f.ask(); };
  for (const size of [8, 4, 2, 1, 1]) { await go(); assert.equal(s.f.size(other.who, "take", true), size); } assert.equal(s.f.size(he.who, "take", true), 1); assert.equal(s.f.list.length, 0); bad = false; const last = s.chain.slot; at = last + 100; await go(); assert.equal(s.f.size(other.who, "take", true), 16); assert.equal(s.f.size(he.who, "take", true), 1, "one landing buys him nothing"); at = last + 160; await go(); assert.equal(s.f.size(he.who, "take", true), 2, "he comes back step by step");
});
test("two in a transaction that failed on chain because of one of them: the other one goes alone at once, also when we had given it up before we heard of the failure", async () => {
  for (const late of [false, true]) { const he = member(key()), other = member(key()), s = stage(() => "sig", () => { if (late) s.f.watch(() => undefined, 1_100); return { context: { slot: 1_100 }, value: [{ slot: 1_001, err: { InstructionError: [2, { Custom: 116 }] }, confirmationStatus: "confirmed" }] }; }); await s.f.send(parcel([he, other], { taker: null, head: 0 })); s.chain.see(1_100); if (late) { s.f.list[0].asked = 1_050; } await s.f.ask(); assert.equal(s.f.list.length, 0); assert.equal(s.f.size(other.who, "take", true), 1, `late ${late}`); assert.equal(s.f.size(he.who, "take", true), 16, "the first time"); assert.equal(s.f.stats.failed, 1); }
});
test("while somebody makes transactions fail the chain is asked by the clock, not only by the bank of the last round", async () => {
  const s = stage(); await s.f.send(parcel([member(key())])); s.b.ms += 3_200; assert.equal(s.f.doubts, false); const t = stage((n) => (n === 1 ? refuse(2, 122) : "sig")); await t.f.send(parcel([member(key()), member(key())])); assert.equal(t.f.doubts, false); t.b.ms += 3_200; assert.equal(t.f.doubts, true);
});
test("not seen: planned again after 18 slots, after 10 when the chain was asked late enough and does not know it, sooner for whoever has little time; what it would bring on a user's market counts until the chain says that it cannot land any more, or its blockhash is dead", async () => {
  const bring = { victim: "v", taker: "T", market: "M", side: 1, units: 1n, fee: 0n, most: 7n, newLeg: false, had: 0n }; for (const [left, gone, asked] of [[200, 10, 9], [200, 18, 8], [3, 9, 8]] as const) { const s = stage(); await s.f.send(parcel([member(key(), { left, brings: [bring] })], { own: false })); s.chain.see(1_000 + asked); s.b.ms += 3_200; await s.f.ask(); /* (the chain knows nothing of it) */ s.chain.see(1_000 + gone - 1); s.f.watch(() => undefined, 1_000 + gone - 1); assert.equal(s.f.list.length, 1, `${left}`); s.f.watch(() => undefined, 1_000 + gone); assert.equal(s.f.list.length, 0); assert.equal(s.f.mayBring("M", () => 0), 7n); s.f.watch(() => undefined, 1_300); assert.equal(s.f.mayBring("M", () => 0), 7n); s.f.watch(() => undefined, 1_301); assert.equal(s.f.mayBring("M", () => 0), 0n); assert.equal(s.theirs(), 1, "paid by users' markets"); }
});
test("a node that has too many requests did not take it; one that gives no answer in time may have", async () => {
  const a = stage(() => { throw new Error("429 Too Many Requests"); }); await a.f.send(parcel([member(key())])); assert.equal(a.f.list.length, 0); assert.equal(a.sizes.length, 1);
  const b = stage(() => { throw new Error("fetch failed"); }), m = member(key()); await b.f.send(parcel([m])); assert.equal(b.f.list.length, 1); assert.ok(b.f.busy(m.who, true)); assert.equal(b.f.busy(m.who, false) !== undefined, true, "users' work waits for ours"); const c = stage(); await c.f.send(parcel([m], { own: false })); assert.equal(c.f.busy(m.who, true), undefined, "ours does not wait for theirs");
});
test("he is well again because somebody served him before us: the next read shows a smaller position, and that is not held against him; a gift is", async () => {
  const leg = (raw: bigint) => ({ index: 0, side: 1, rawBasis: raw, entryK: 5n, posPnl: 0n }), pfl = (raw: bigint, capital: bigint) => ({ capital, totalLockedMm: 7n, legs: [leg(raw)] }) as any, was = stamp(pfl(100n, 50n));
  for (const [raw, capital, size, struck] of [[60n, 45n, 16, false], [100n, 80n, 4, true], [130n, 50n, 4, true]] as const) {
    const m = member(key(), { was }), s = stage(() => refuse(2, 116)); await s.f.send(parcel([m])); assert.equal(s.f.struck(m.who, true), true); s.f.watch(() => ({ p: pfl(raw, capital), slot: 1_000 }) as any, 1_000); assert.equal(s.f.struck(m.who, true), true, "the bank of the refusal shows nothing yet");
    s.chain.see(1_005); s.f.watch(() => ({ p: pfl(raw, capital), slot: 1_005 }) as any, 1_005); assert.equal(s.f.struck(m.who, true), struck); await s.f.send(parcel([m])); assert.equal(s.f.size(m.who, "take", true), size);
  }
});
test("nobody waits for a portfolio that only has transactions without an answer with traders who were refused before", async () => {
  let answer: (x: string) => void = () => undefined, n = 0; const bad = member(key()), s = stage(() => (n++ ? new Promise((r) => { answer = r as any; }) : refuse(2, 116))); await s.f.send(parcel([bad])); const p = s.f.send(parcel([bad])); for (let i = 0; i < 20; i++) await null;
  assert.equal(s.f.into("T", 1_000).length, 1); assert.equal(s.f.into("T", 1_000, false).length, 0); answer("sig"); await p; assert.equal(s.f.into("T", 1_000, false).length, 1, "it is on its way now"); const t = stage(() => "sig"); await t.f.send(parcel([member(key())])); assert.equal(t.f.into("T", 1_000, false).length, 1);
});
test("a node that takes 1.5 s for each refusal: the rest goes on in two halves at once, so that four who are refused every time cost the others three answers and not five", async () => {
  const l = Array.from({ length: 8 }, () => member(key())), bad = new Set(l.slice(0, 4).map((m) => m.who)), run = async (ms: number) => {
    let now: Member[][] = []; const seen: string[][] = [], s = stage(() => { const m = now.shift()!, i = m.findIndex((x) => bad.has(x.who)); seen.push(m.map((x) => x.who)); s.b.ms += ms; if (i >= 0) refuse(1 + 2 * i, 116); return "sig"; });
    // (the stand is told who is in each transaction in the order in which they are handed over)
    const track = (p: Parcel): Parcel => ({ ...p, get ixs() { return p.ixs; }, without: (b, money) => { const q = p.without(b, money); return q && track(q); } }) as Parcel, hand = s.chain.hand.bind(s.chain); s.chain.hand = ((ixs: TransactionInstruction[], cu: number) => { now.push(s.f.list.find((f) => f.ixs === ixs)!.members); return hand(ixs, cu); }) as typeof hand;
    await s.f.send(track(parcel(l))); for (let i = 0; i < 50; i++) await null; await new Promise((r) => setTimeout(r, 20)); return { s, seen };
  };
  const slow = await run(1_500), quick = await run(100); assert.ok(quick.seen.length === 3 && quick.s.f.list.length === 0, "three requests, one after the other, and then the next round");
  assert.ok(slow.seen.length <= 7, `${slow.seen.length} requests`); const gone = slow.s.f.list.flatMap((f) => f.members.map((m) => m.who)); assert.equal(new Set(gone).size, gone.length, "nobody twice"); assert.ok(gone.every((k) => !bad.has(k))); assert.ok(gone.length >= 2, `${gone.length} are on their way`);
});
test("the chain never saw it: one that is lost says nothing; after two in a row, or three of the last ten, the next one for that market offers four times the fee, other markets offer what they did", async () => {
  const fees: number[] = []; let word: any = null; const b = bench(), chain = chainOf({ sendRawTransaction: (raw: Buffer) => { const i = Transaction.from(raw).instructions.filter((x) => x.programId.equals(ComputeBudgetProgram.programId)).find((x) => x.data[0] === 3); fees.push(Number(ComputeBudgetInstruction.decodeSetComputeUnitPrice(i!).microLamports)); return "sig"; }, getSignatureStatuses: (l: string[]) => ({ context: { slot: 1 }, value: l.map(() => word) }) }, b.now), f = new Flights({ chain, live: true, now: b.now, log: b.log, theirs: () => {} });
  let slot = 1_000; const well = () => ({ slot: slot + 2, err: null, confirmationStatus: "confirmed" }), go = async (market: string, say: any) => { chain.see(slot); await f.send(parcel([member(key(), { markets: [market] })])); word = say; for (let i = 0; i < 4; i++) { chain.see((slot += 15)); b.ms += 6_000; await f.ask(); f.watch(() => undefined, slot); } slot += 300; chain.see(slot); f.watch(() => undefined, slot); };
  for (const say of [null, well(), null, well()]) await go("A", say); await go("A", null); assert.deepEqual(fees, [5_000, 5_000, 5_000, 5_000, 5_000]); await go("B", null); await go("A", well()); assert.deepEqual(fees.slice(5), [5_000, 20_000], "three of the last ten"); await go("B", null); await go("B", well()); assert.deepEqual(fees.slice(7), [5_000, 20_000], "two in a row"); b.ms += 60_000; await go("A", well()); assert.equal(fees[9], 5_000, "after a minute without a loss it goes down again");
  for (const x of ["p1", "p2"]) chain.unsure.set(x, { market: "C", slot }); word = null; assert.equal(f.doubts, true); await f.ask(); assert.equal(chain.unsure.size, 0); assert.equal(chain.fees.tip(["C"]), 20_000, "prices that show no effect are asked for, too");
});
test("lost while others landed: those in it travel with half as many each time, until something of theirs lands; whoever is in every one that is lost ends up alone", async () => {
  const bad = member(key()), good = member(key()), landed = new Map<string, number>(), status: any = (l: string[]) => ({ context: { slot: 1 }, value: l.map((x) => (landed.has(x) ? { slot: landed.get(x), err: null, confirmationStatus: "confirmed" } : null)) }), s = stage(() => "sig", status);
  /** one that is lost, and one of somebody else that is handed over later and lands */ const round = async (l: Member[], other: Member) => { const at = s.chain.slot; await s.f.send(parcel(l, { taker: null })); s.chain.see(at + 2); await s.f.send(parcel([other], { taker: null })); landed.set(s.f.list.at(-1)!.sig!, at + 8); s.chain.see(at + 14); s.b.ms += 5_600; await s.f.ask(); s.f.watch(() => undefined, at + 14); assert.equal(s.f.list.length, 0); return [s.f.size(l[0].who, "take", true), s.f.size(l.at(-1)!.who, "take", true)]; };
  const sizes: number[][] = []; for (let i = 0; i < 5; i++) sizes.push(await round([bad, good], member(key()))); assert.deepEqual(sizes, [[8, 8], [4, 4], [2, 2], [1, 1], [1, 1]]); assert.equal((await round([bad], good))[0], 1); assert.equal(s.f.size(good.who, "take", true), 16, "something of his landed");
  const t = stage(() => "sig"); await t.f.send(parcel([bad], { taker: null })); t.chain.see(1_014); t.b.ms += 5_600; await t.f.ask(); t.f.watch(() => undefined, 1_014); assert.equal(t.f.size(bad.who, "take", true), 16, "nothing landed: it is not the company");
});
