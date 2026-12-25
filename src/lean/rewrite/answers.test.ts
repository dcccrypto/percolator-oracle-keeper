/** answers that come late or never, given-up transactions that landed, final failures: what the second independent read of the code found (25 Dec). The node is made up, no program */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { bench, chainOf } from "./fixtures/fixture.js";
import { Flights, stamp, type Bring, type Member, type Parcel } from "./flights.js";
const key = () => Keypair.generate().publicKey.toBase58();
const member = (who: string, o: Partial<Member> = {}): Member => ({ who, n: 2, text: who.slice(0, 4), was: "x", fresh: true, left: 200, brings: [], ...o });
function parcel(members: Member[], o: Partial<Parcel> = {}): Parcel {
  const ix = (i: number) => new TransactionInstruction({ programId: PublicKey.default, keys: [], data: Buffer.from([i]) });
  return { own: true, kind: "take", head: 1, ixs: Array.from({ length: 1 + 2 * members.length }, (_, i) => ix(i)), cu: 1_000, members, taker: "T", uses: 0n, opens: false, ...o, without: (bad, money) => { let l = members.filter((m) => !bad.has(m.who)); if (money) l = l.slice(0, l.length >> 1); return l.length ? parcel(l, o) : null; } };
}
const flights = (conn: any) => { const b = bench(), chain = chainOf(conn, b.now); return { b, chain, f: new Flights({ chain, live: true, now: b.now, log: b.log, theirs: () => {} }) }; };
const real = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("HASH one getLatestBlockhash without an answer, while the last blockhash is 21 s old and good for 45: a takeover goes out within 3 s", async () => {
  let hang = false, sent = 0; const s = flights({ getLatestBlockhash: () => (hang ? new Promise(() => {}) : { blockhash: key(), lastValidBlockHeight: 1 }), sendRawTransaction: () => { sent++; return "sig"; } });
  await s.f.send(parcel([member(key())])); assert.equal(sent, 1); hang = true; s.b.ms += 21_000; const t0 = performance.now(), out: number[] = []; const all = [1, 2, 3].map(async () => { await s.f.send(parcel([member(key())])); out.push(Math.round(performance.now() - t0)); });
  await real(1_700); assert.equal(sent, 4, "after 1.5 s with the old one"); await Promise.all(all); s.b.ms += 1_600; const t1 = performance.now(); await s.f.send(parcel([member(key())])); assert.ok(performance.now() - t1 < 200, "and then at once, while the question is still open");
});
test("HASH2 the second and third time it hangs", async () => {
  let hang = false; const s = flights({ getLatestBlockhash: () => (hang ? new Promise(() => {}) : { blockhash: key(), lastValidBlockHeight: 1 }), sendRawTransaction: () => "sig" }); await s.f.send(parcel([member(key())])); hang = true; s.b.ms += 21_000; const out: number[] = [];
  for (let i = 0; i < 2; i++) { const t = performance.now(); await s.f.send(parcel([member(key())])); out.push(Math.round(performance.now() - t)); } assert.ok(out.every((x) => x < 1_800), `${out}`);
});
test("SILENT the two first copies of a read get no answer: a third one is asked 4.5 s after the first", async () => {
  let n = 0; const c = chainOf({ getMultipleAccountsInfoAndContext: () => (++n < 3 ? new Promise(() => {}) : { context: { slot: 5 }, value: [null] }) }, bench().now), t = performance.now(), r = await c.twice([Keypair.generate().publicKey]); assert.equal(n, 3); assert.equal(r.slot, 5); assert.ok(performance.now() - t < 5_500, `${performance.now() - t} ms`);
});
test("SILENT_NO a node that refuses is asked twice, never three times; one that answers after 2 s twice", async () => {
  let n = 0; const refuses = chainOf({ getMultipleAccountsInfoAndContext: () => { n++; throw new Error("429 Too Many Requests"); } }, bench().now); await assert.rejects(refuses.twice([Keypair.generate().publicKey]), /429/); assert.equal(n, 2);
  n = 0; const slow = chainOf({ getMultipleAccountsInfoAndContext: async () => { n++; await real(2_000); return { context: { slot: 5 }, value: [null] }; } }, bench().now); await slow.twice([Keypair.generate().publicKey]); await real(300); assert.equal(n, 2);
  n = 0; const second = chainOf({ getMultipleAccountsInfoAndContext: () => { if (++n === 1) return new Promise(() => {}); throw new Error("429 Too Many Requests"); }, }, bench().now); await assert.rejects(second.twice([Keypair.generate().publicKey])); assert.equal(n, 2, "the second copy was refused: no third");
});
test("SILENT_FAILED the first copy fails at once and the second gets no answer: a third one is asked, unless the first was refused as one too many", async () => {
  let n = 0; const c = chainOf({ getMultipleAccountsInfoAndContext: () => { if (++n === 1) throw new Error("socket hang up"); return n === 2 ? new Promise(() => {}) : { context: { slot: 5 }, value: [null] }; } }, bench().now), t = performance.now(), r = await c.twice([Keypair.generate().publicKey]); assert.equal(n, 3); assert.equal(r.slot, 5); assert.ok(performance.now() - t < 4_500, `${performance.now() - t} ms`);
  n = 0; const full = chainOf({ getMultipleAccountsInfoAndContext: async () => { if (++n === 1) throw new Error("429 Too Many Requests"); await real(4_000); return { context: { slot: 6 }, value: [null] }; } }, bench().now); assert.equal((await full.twice([Keypair.generate().publicKey])).slot, 6); assert.equal(n, 2);
});
/** 16 together, one is refused every time; the refusal comes `late` ms after we stopped waiting (null = never). Something else of ours lands in every round */
const mute = async (late: number | null, lands = true) => {
  const l = Array.from({ length: 16 }, () => member(key())), at = new Map<string, number>(); let n = 0; const bad = l[5].who; let now: Flights; const s = flights({ sendRawTransaction: () => { const f = now.list.at(-1)!, i = f.members.findIndex((m) => m.who === bad); if (i < 0) return `sig${n++}`; return new Promise((_, no) => { if (late !== null) setTimeout(() => no(new Error(`Transaction simulation failed: Error processing Instruction ${2 + 2 * i}: custom program error: 0x74`)), 3_000 + late); }); }, getSignatureStatuses: (sigs: string[]) => ({ context: { slot: 1 }, value: sigs.map((x) => (at.has(x) ? { slot: at.get(x), err: null, confirmationStatus: "confirmed" } : null)) }) }); now = s.f; return { ...s, l, bad, at, lands };
};
test("MUTE a node that answers after more than 3 s: its refusal is heard when it comes, the named one is marked, and the others are free at once", { timeout: 20_000 }, async () => {
  const s = await mute(100); await s.f.send(parcel(s.l)); assert.equal(s.f.list.length, 1, "no answer: it may be on its way"); await real(300); assert.equal(s.f.list.length, 0, "refused: it is not"); assert.equal(s.f.struck(s.bad, true), true); assert.equal(s.f.size(s.l[3].who, "take", true), 16); assert.ok(s.l.every((m) => m.who === s.bad || !s.f.struck(m.who, true)));
});
test("MUTE_NEVER the refusal never comes: while other transactions of ours land, those who were in it travel with half as many each time; when nothing lands at all it is the node, and nobody is held back", { timeout: 60_000 }, async () => {
  for (const lands of [true, false]) { const s = await mute(null), sizes: number[] = []; for (let i = 0; i < 2; i++) { await s.f.send(parcel(s.l)); if (lands) { await s.f.send(parcel([member(key())])); s.at.set(s.f.list.at(-1)!.sig!, s.chain.slot + 2); } s.chain.see(s.chain.slot + 41); await s.f.ask(); s.f.watch(() => undefined, s.chain.slot); sizes.push(s.f.size(s.l[3].who, "take", true)); } assert.deepEqual(sizes, lands ? [8, 4] : [16, 16]); }
});
const bring = (o: Partial<Bring> = {}): Bring => ({ victim: "v", taker: "T", market: "M", side: 1, units: 100n, fee: 0n, most: 100n, newLeg: false, had: 0n, ...o });
test("TWICE a takeover on a user's market that landed 2 slots after it was sent, rounds of 13 slots: once our portfolio shows it, nothing of it still counts as on its way", async () => {
  let slot = 1_000; const at = new Map<string, number>(); const s = flights({ sendRawTransaction: () => "sig", getSignatureStatuses: (sigs: string[]) => ({ context: { slot }, value: sigs.map((x) => ({ slot: at.get(x) ?? 0, err: null, confirmationStatus: "confirmed" })) }) }), out: string[] = [];
  for (let i = 0; i < 12; i++) { // one round: the fates are asked beside the read when there are doubts, then the read, then the plan
    if (s.f.doubts) await s.f.ask(); slot += 13; s.chain.see(slot); s.f.watch((k) => ({ slot, p: { capital: BigInt(slot), totalLockedMm: 0n, legs: [] } }) as any, slot); out.push(`${s.f.mayBring("M", () => slot)}${s.f.list.length ? "*" : ""}`);
    if (!s.f.list.length) { await s.f.send(parcel([member(key(), { brings: [bring()] })], { own: false })); at.set(s.f.list[0].sig!, slot + 2); }
  } assert.equal(s.f.stats.lost, 0);
});
test("DEAD a takeover on a user's market that FAILED on chain (finalized) does not keep the room of that market for 300 slots", async () => {
  const s = flights({ sendRawTransaction: () => "sig", getSignatureStatuses: () => ({ context: { slot: 1_100 }, value: [{ slot: 1_002, err: { InstructionError: [2, { Custom: 116 }] }, confirmationStatus: "finalized" }] }) }); await s.f.send(parcel([member(key(), { brings: [bring()] })], { own: false })); s.chain.see(1_100); await s.f.ask(); assert.equal(s.f.stats.failed, 1); s.f.watch(() => undefined, 1_250); assert.equal(s.f.mayBring("M", () => 1_250), 0n);
});
test("WRAP somebody hurt 32 times does not travel with 16 again", async () => {
  const m = member(key()), s = flights({ sendRawTransaction: () => { throw new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x6b"); } }), sizes: number[] = []; for (let i = 0; i < 34; i++) { await s.f.send(parcel([m])); sizes.push(s.f.size(m.who, "take", true)); } assert.equal(sizes[31], 1);
});
test("LEARNS one that we gave up and that landed after all teaches how long landing takes; and it is asked for", async () => {
  let landed = false; const p = { capital: 5n, totalLockedMm: 0n, legs: [] } as any, m = member(key(), { was: stamp(p) }), s = flights({ sendRawTransaction: () => "sig", getSignatureStatuses: () => ({ context: { slot: 1 }, value: [landed ? { slot: 1_014, err: null, confirmationStatus: "confirmed" } : null] }) }); s.chain.see(1_000); await s.f.send(parcel([m])); s.chain.see(1_012); s.f.watch(() => undefined, 1_012); assert.equal(s.f.list.length, 1, "nobody looked: that is no sign"); s.f.watch(() => ({ p, slot: 1_012 }) as any, 1_012); assert.equal(s.f.list.length, 0, "his account was read, and has not changed"); landed = true; assert.equal(s.f.doubts, true); await s.f.ask();
  await s.f.send(parcel([m])); s.chain.see(1_025); s.f.watch(() => ({ p, slot: 1_025 }) as any, 1_025); assert.equal(s.f.list.length, 1, "13 slots are no reason any more");
});
test("AHEAD one answer that names a bank far ahead is not believed; three in a row are", async () => {
  let slot = 1_000; const { chain } = flights({ getMultipleAccountsInfoAndContext: (k: unknown[]) => ({ context: { slot }, value: k.map(() => null) }) }), k = [Keypair.generate().publicKey]; await chain.part(k); slot = 101_000; await assert.rejects(chain.part(k), /names bank 101000/); assert.equal(chain.slot, 1_000); slot = 1_003; assert.equal((await chain.part(k)).slot, 1_003); assert.equal(chain.slot, 1_003);
  slot = 101_000; await assert.rejects(chain.part(k)); await assert.rejects(chain.part(k)); await chain.part(k); assert.equal(chain.slot, 101_000, "a chain that really is there");
});
test("STORE a trader is refused: the rest goes again at once, but not on a crowded node that has nothing in store", async () => {
  for (const crowded of [false, true]) {
    let n = 0; const l = Array.from({ length: 8 }, () => member(key())), s = flights({ getLatestBlockhash: () => ({ blockhash: key(), lastValidBlockHeight: 1 }), getMultipleAccountsInfoAndContext: () => { throw new Error("429 Too Many Requests"); }, sendRawTransaction: () => { if (++n === 1) throw new Error("Transaction simulation failed: Error processing Instruction 6: custom program error: 0x74"); return `sig${n}`; } });
    if (crowded) { for (let i = 0; i < 500 && !(s.chain.store !== null && s.chain.store < 2); i++) await s.chain.part([Keypair.generate().publicKey]).catch(() => undefined); assert.ok(s.chain.store !== null && s.chain.store < 2, `${s.chain.store} in store`); }
    await s.f.send(parcel(l)); assert.equal(n, crowded ? 1 : 2); assert.equal(s.f.list.length, crowded ? 0 : 1); assert.ok(l.every((m) => s.f.size(m.who, "take", true) === 16), "nobody else is held back");
  }
});
