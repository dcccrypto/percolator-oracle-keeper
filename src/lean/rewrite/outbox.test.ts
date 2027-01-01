import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { bench, chainOf, payer } from "./fixtures/fixture.js";
import { Outbox } from "./outbox.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rwoutbox-")), core = Keypair.generate().publicKey; let n = 0;
const ix = () => [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 })], about = { plan: "p", victim: "v", taker: "t", market: "m", side: 1, units: 5n, fee: 1n, newLeg: true };
function stand(o: { file?: string | null; sendFails?: boolean; noHeight?: boolean } = {}) {
  const b = bench(), sent: string[] = [], node = { status: null as unknown, height: 1_000, bank: 1_000, statusBank: 1_000 as number, down: false }; const file = o.file === undefined ? path.join(dir, `o${n++}.json`) : o.file;
  const chain = chainOf({ sendRawTransaction: (raw: Buffer) => { if (file) assert.ok(fs.existsSync(file), "sent before it was in the journal"); sent.push(raw.toString("hex")); if (o.sendFails) throw new Error("custom program error: 0x1"); return "s"; }, getSignatureStatuses: (s: string[]) => { if (node.down) throw new Error("503"); return { context: { slot: node.statusBank }, value: s.map(() => node.status) }; }, getEpochInfo: () => { if (o.noHeight) throw new Error("503"); return { blockHeight: node.height, absoluteSlot: node.bank }; } }, b.now);
  const make = () => new Outbox({ chain, payer: payer.publicKey, percolator: core, file, now: b.now, log: b.log }); return { b, sent, node, file, chain, make, box: make() };
}
const later = async (s: ReturnType<typeof stand>, box: Outbox, times = 1) => { for (let i = 0; i < times; i++) { s.b.ms += 2_000; await box.settle(); } };

test("the text of a send error decides nothing: the same bytes are sent again every 2 s until the chain knows it", async () => {
  const s = stand({ sendFails: true }); assert.equal(await s.box.send(ix(), about), true); assert.equal(s.box.open().length, 1); await later(s, s.box, 5); assert.equal(s.sent.length, 6); assert.equal(new Set(s.sent).size, 1); s.node.status = { slot: 1_003, err: null, confirmationStatus: "confirmed" }; await later(s, s.box); assert.equal(s.box.open().length, 0); assert.equal(s.box.recs[0].slot, 1_003); await later(s, s.box, 3); assert.equal(s.sent.length, 6);
});
test("an error counts only when it is final (a fork may still be dropped), or once the blockhash is dead", async () => {
  for (const level of ["processed", "confirmed"]) { const s = stand(); await s.box.send(ix(), about); s.node.status = { slot: 1_001, err: { InstructionError: [1, { Custom: 117 }] }, confirmationStatus: level }; await later(s, s.box, 3); assert.equal(s.box.open().length, 1, level); assert.equal(s.sent.length, 1, "a failed one is not sent again"); s.node.status = null; await later(s, s.box); assert.equal(s.sent.length, 2, "its fork was dropped: it may land after all"); s.node.status = { slot: 1_009, err: {}, confirmationStatus: "finalized" }; await later(s, s.box); assert.equal(s.box.recs.length, 0); assert.equal(s.box.stats.failed, 1); }
  const s = stand(); await s.box.send(ix(), about); s.node.status = { slot: 1_001, err: {}, confirmationStatus: "confirmed" }; s.node.height = s.node.bank = s.node.statusBank = 1_156; await later(s, s.box, 2); assert.equal(s.box.recs.length, 0);
});
test("a victim whose takeover failed on one fork only is not free yet: the record says so by having no slot until the error is confirmed", async () => {
  const s = stand(); await s.box.send(ix(), about); s.node.status = { slot: 1_001, err: {}, confirmationStatus: "processed" }; await later(s, s.box); assert.deepEqual([s.box.recs[0].err, s.box.recs[0].slot], ["{}", null]); s.node.status = { slot: 1_001, err: {}, confirmationStatus: "confirmed" }; await later(s, s.box); assert.equal(s.box.recs[0].slot, 1_001);
});
test("given up only on proof: the height is past, and a bank as new as that one does not know it", async () => {
  const s = stand(); await s.box.send(ix(), about); s.node.height = 1_155; s.node.bank = s.node.statusBank = 1_160; await later(s, s.box); assert.equal(s.box.open().length, 1, "5 blocks of doubt"); s.node.height = 1_156; s.node.statusBank = 1_159; await later(s, s.box); assert.equal(s.box.open().length, 1, "a node behind proves nothing");
  s.node.down = true; await later(s, s.box, 3); assert.equal(s.box.open().length, 1); s.node.down = false; s.node.statusBank = 1_160; const sent = s.sent.length; await later(s, s.box); assert.equal(s.box.recs.length, 0); assert.equal(s.box.stats.expired, 1); assert.equal(s.sent.length, sent, "a dead one is not sent again");
});
test("a restart settles what the journal names before anything else", async () => {
  const s = stand(); await s.box.send(ix(), about); const again = s.make(); assert.equal(again.open().length, 1); assert.deepEqual([again.recs[0].units, again.recs[0].fee, again.recs[0].victim, again.recs[0].newLeg, again.recs[0].most], [5n, 1n, "v", true, undefined]); await later(s, again); assert.equal(new Set(s.sent).size, 1); s.node.status = { slot: 1_004, err: null, confirmationStatus: "finalized" }; await later(s, again); assert.equal(s.make().open().length, 0);
});
test("how much a takeover can bring at most is in the journal too: after a restart it still counts against the limit of its market", async () => { const s = stand(); await s.box.send(ix(), { ...about, most: 123_456_789_012_345_678n }); assert.equal(s.make().recs[0].most, 123_456_789_012_345_678n); });
test("no journal, no takeover: a file that cannot be written, and one that cannot be read", async () => {
  const s = stand({ file: path.join(dir, "missing", "x.json") }); assert.equal(await s.box.send(ix(), about), false); assert.equal(s.sent.length, 0); assert.equal(s.box.recs.length, 0); assert.ok(s.box.journalError);
  const f = path.join(dir, "broken.json"); fs.writeFileSync(f, "{"); const t = stand({ file: f }); assert.equal(await t.box.send(ix(), about), false); t.b.ms += 180_000; assert.equal(await t.box.send(ix(), about), true); assert.ok(fs.existsSync(`${f}.unreadable`));
});
test("the journal of another key or another Core is not ours", async () => { const s = stand(); await s.box.send(ix(), about); const j = JSON.parse(fs.readFileSync(s.file!, "utf8")); for (const x of [{ payer: core.toBase58() }, { percolator: payer.publicKey.toBase58() }, { v: 1 }]) { fs.writeFileSync(s.file!, JSON.stringify({ ...j, ...x })); assert.equal(s.make().recs.length, 0); } });
test("what every read has passed is forgotten, and a read from before it is refused from then on", async () => { const s = stand(); await s.box.send(ix(), about); s.node.status = { slot: 1_004, err: null, confirmationStatus: "confirmed" }; await later(s, s.box); s.box.forget(1_515); assert.equal(s.box.recs.length, 1); s.box.forget(1_516); assert.equal(s.box.recs.length, 0); assert.equal(s.box.dropped, 1_004); });
test("a takeover that the program refused on chain shows its error at once and leaves the journal when that is final", async () => {
  const s = stand(); await s.box.send(ix(), about); s.node.status = { slot: 1_001, err: { InstructionError: [1, { Custom: 107 }] }, confirmationStatus: "confirmed" }; await later(s, s.box, 3); assert.deepEqual(s.box.recs.map((x) => [x.victim, x.slot, /107/.test(x.err ?? "")]), [["v", 1_001, true]]); assert.equal(s.box.open().length, 1);
  s.node.status = { slot: 1_001, err: { InstructionError: [1, { Custom: 107 }] }, confirmationStatus: "finalized" }; await later(s, s.box); assert.equal(s.box.recs.length, 0);
});
test("the fate of takeovers on users' markets is asked for apart from ours, and one that hangs does not hold up the other", async () => {
  const s = stand(); await s.box.send(ix(), about); await s.box.send(ix(), { ...about, most: 5n }); s.node.status = { slot: 1_004, err: null, confirmationStatus: "confirmed" }; await s.box.settle(); assert.deepEqual(s.box.open().map((x) => x.most), [5n]); await s.box.settle(true); assert.equal(s.box.open().length, 0);
});
test("a node that does not tell the height gets the same bytes all the same: a takeover it never took would wait for that answer", async () => {
  const s = stand({ sendFails: true, noHeight: true }); await s.box.send(ix(), about); await later(s, s.box, 4); assert.equal(s.sent.length, 5); assert.equal(new Set(s.sent).size, 1); assert.equal(s.box.open().length, 1, "without a height nothing is given up");
});
test("questions about takeovers on users' markets are not paid from the requests of ours", async () => {
  for (const most of [undefined, 5n]) { const s = stand(), own = s.chain.own; await s.box.send(ix(), most === undefined ? about : { ...about, most }); const from = own.level; for (let i = 0; i < 20; i++) { for (const r of s.box.recs) r.sentMs = 0; await s.box.settle(most !== undefined); } const used = Math.round(from - own.level); if (most === undefined) assert.equal(used, 40, "its fate and the resend each time, and no height while it is young"); else assert.equal(used, 0); }
});

test("several takeovers in one transaction: one signature, one question and one resend for all, a record for each victim; what made it fail is told from the instruction", async () => {
  const s = stand({ sendFails: true }), list = ["v1", "v2", "v3"].map((victim, i) => ({ ...about, victim, part: [i * 2, i * 2 + 2] as [number, number] })); assert.equal(await s.box.send(ix(), list), true); assert.equal(s.sent.length, 1); assert.deepEqual(s.box.recs.map((r) => r.victim), ["v1", "v2", "v3"]); assert.equal(new Set(s.box.recs.map((r) => r.sig)).size, 1); await later(s, s.box, 2); assert.equal(s.sent.length, 3, "one resend for all three"); assert.equal(new Set(s.sent).size, 1); assert.deepEqual(s.make().recs.map((r) => r.part), [[0, 2], [2, 4], [4, 6]], "after a restart too");
  s.node.status = { slot: 1_001, err: { InstructionError: [4, { Custom: 116 }] }, confirmationStatus: "confirmed" }; await later(s, s.box); assert.deepEqual(s.box.recs.map((r) => Outbox.blames(r)), [false, true, false]); assert.ok(s.box.recs.every((r) => r.slot === 1_001), "all three are free");
  s.node.status = { slot: 1_001, err: { InstructionError: [4, { Custom: 116 }] }, confirmationStatus: "finalized" }; await later(s, s.box); assert.equal(s.box.recs.length, 0); assert.equal(s.box.stats.failed, 3);
  const t = stand(); await t.box.send(ix(), list); t.node.status = { slot: 1_002, err: null, confirmationStatus: "confirmed" }; await later(t, t.box); assert.deepEqual(t.box.recs.map((r) => r.slot), [1_002, 1_002, 1_002]); assert.equal(t.box.open().length, 0);
  const one = stand(); await one.box.send(ix(), about); one.node.status = { slot: 1_001, err: { InstructionError: [9, { Custom: 1 }] }, confirmationStatus: "confirmed" }; await later(one, one.box); assert.equal(Outbox.blames(one.box.recs[0]), true, "alone it is always his");
});

test("a node that has few answers left: a lost takeover is given up with two questions, and none of them is asked in vain while it is young", async () => {
  const s = stand(), asked: string[] = [], call = s.chain.call.bind(s.chain); (s.chain as any).call = (m: string, ...x: [any]) => { asked.push(m); return call(m, ...x); }; await s.box.send(ix(), about); asked.length = 0; for (let i = 0; i < 19; i++) await later(s, s.box); assert.ok(!asked.includes("getEpochInfo")); s.node.height = s.node.bank = s.node.statusBank = 1_200; asked.length = 0; await later(s, s.box);
  assert.deepEqual(asked, ["getEpochInfo", "getSignatureStatuses"]); assert.equal(s.box.recs.length, 0); assert.equal(s.box.stats.expired, 1);
});
