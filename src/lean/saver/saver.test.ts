/** saver.ts: what goes into which transaction, how often, and for what fee. The jobs are made up, the chain is not there */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import type { Fired } from "../rewrite/answers.js";
import { Nodes } from "./nodes.js";
import { Saver } from "./saver.js";
import type { Job, Kind } from "./work.js";

const key = () => Keypair.generate().publicKey, program = key(), T0 = key().toBase58();
/** `bytes`: how much its instruction takes */
const job = (kind: Kind, id: string, o: Partial<Job> & { bytes?: number } = {}): Job => ({ id: `${kind}:${id}`, kind, market: T0, who: kind === "mark" ? [] : [id], worth: 1n, ixs: () => [new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(o.bytes ?? 10) })], text: `${kind} ${id}`, sure: true, ...o });
const under = (id: string, o: Partial<Job> = {}): Job => job("under", id, { seat: { seat: key(), portfolio: key() }, ...o });
interface Sent { ids: string[]; fee: number; units: number; skip: number; parts: number }
function set(o: { feeMost?: number; dice?: () => number; perMin?: number } = {}) {
  let ms = 0, answer: (s: Sent) => Fired | Promise<Fired> = () => ({ ok: true, sig: "s" }); const lines: string[] = [], sent: Sent[] = [], clock = { now: () => ms, sleep: async () => undefined };
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: {} as any, payer: Keypair.generate(), live: true, perMin: o.perMin ?? 240, feeMost: o.feeMost, dice: o.dice ?? (() => 0.5), log: (l) => lines.push(l) }), z = s as any; let jobs: Job[] = []; z.wants = () => jobs.map((j) => ({ ...j }));
  const made = z.made.bind(z); let now: Job[][] = []; z.made = (l: Job[]) => { now.push(l); return l[0].seat ? [new TransactionInstruction({ programId: program, keys: l.flatMap((j) => [{ pubkey: j.seat!.seat, isSigner: false, isWritable: true }, { pubkey: j.seat!.portfolio, isSigner: false, isWritable: true }]), data: Buffer.alloc(1) })] : made(l); };
  z.hand = async (ixs: TransactionInstruction[], fee: number, units: number, skip: number) => { const l = now.splice(0).slice(-ixs.length), x: Sent = { ids: l.flat().map((j) => j.id.replace(/^(mark:[^:]+):.*/, "$1")), fee, units, skip, parts: ixs.length }; sent.push(x); return answer(x); };
  const market = (slot: number, k = T0) => s.pools.set(k, { slot, pool: { m: { key: k, lastOracleSlot: 1n }, keys: {} } as any });
  /** one look in slot `slot` that shows `l` */
  const look = async (slot: number, l: Job[], places = 100, seen = slot): Promise<Sent[]> => { ms += 400; s.slot = slot; jobs = l; for (const j of l) { market(seen, j.market); for (const w of j.who) s.rows.set(w, { p: { key: w, legs: [] } as any, slot: seen }); } now = []; const n = sent.length, c = s.send(s.plan(), places); now = []; await new Promise((r) => setImmediate(r)); void c; return sent.slice(n); };
  return { s, z, look, lines, sent, reply: (f: typeof answer) => { answer = f; } };
}
const no = (index: number): Fired => ({ ok: false, refused: true, index, code: 1042, why: "no", logs: [] }), lost: Fired = { ok: false, refused: false, index: -1, code: null, why: "503", logs: [] };
const sizes = (l: Sent[]) => l.map((x) => x.ids.length).sort((a, b) => b - a);

test("a thing is sent again only when a look is newer than its last sending, and never while it does not show any more", async () => {
  const a = set(), x = job("ask", "a"); assert.equal((await a.look(100, [x])).length, 1); for (const n of [100, 101, 102]) assert.equal((await a.look(n, [x])).length, 0);
  const b = set(); await b.look(100, [x]); let n = 101; while (!(await b.look(n, [x])).length) n++; assert.equal(n, 105, "it needs time to land"); const c = set(); await c.look(100, [x]); assert.equal((await c.look(110, [x], 100, 100)).length, 0, "the answer is from before it was sent"); assert.equal((await c.look(110, [x], 100, 110)).length, 1);
  c.s.rows.get("a")!.slot = 110; assert.equal(c.s.due.size, 2); await c.look(120, []); assert.equal(c.s.due.size, 0);
});
test("the fee: 5,000, four times as much for every 12 slots since it was sent first, up to the most; not for what a rounding can undo", async () => {
  const fees = async (j: Job, feeMost?: number) => { const a = set({ feeMost }), out: number[] = []; await a.look(90, [j], 0); for (const n of [100, 111, 124, 136, 148, 172]) out.push((await a.look(n, [j]))[0].fee); return out; };
  assert.deepEqual(await fees(job("ask", "a")), [5_000, 5_000, 80_000, 320_000, 1_000_000, 1_000_000], "waiting for a place does not count"); assert.deepEqual(await fees(job("ask", "a"), 50_000), [5_000, 5_000, 50_000, 50_000, 50_000, 50_000]); const t = set(); await t.look(100, [job("ask", "a")]); assert.equal((await t.look(112, [job("ask", "a")]))[0].fee, 20_000); assert.deepEqual(new Set(await fees(job("ask", "a", { sure: false }))), new Set([5_000]));
});
test("a sending that got lost is made again at the next look, through the next node; a refused one waits for a newer look", async () => {
  const a = set(), x = job("ask", "a"); a.reply(() => lost); assert.equal((await a.look(100, [x]))[0].skip, 0); const again = await a.look(100, [x]); assert.equal(again.length, 1); assert.equal(again[0].skip, 1); assert.equal(a.s.sends.lost, 2); const b = set(); b.reply(() => no(0)); await b.look(100, [x]); assert.equal((await b.look(100, [x])).length, 0); assert.equal(b.s.sends.refused, 1); assert.ok(b.lines.some((l) => /REFUSED ask a: 1042/.test(l)));
});
test("several in one transaction: the one that is refused is left out, the rest goes at once, without what is done by then", async () => {
  const a = set(), l = ["a", "b", "c", "d"].map((x) => job("ask", x)); let n = 0; a.reply((x) => (n++ === 0 ? no(x.ids.indexOf("ask:b")) : { ok: true, sig: "s" })); const r = await a.look(100, l); assert.equal(r.length, 2); assert.equal(r[0].ids.length, 4); assert.equal(r[0].units, 1_400_000); assert.deepEqual([...r[1].ids].sort(), ["ask:a", "ask:c", "ask:d"]);
  // world 187: when the refusal came, a newer look had shown that some of it was done
  const b = set(); let first = true; b.reply((x) => { if (!first) return { ok: true, sig: "s" }; first = false; for (const id of ["ask:a", "ask:c"]) b.s.due.delete(id); return no(x.ids.indexOf("ask:b")); }); const q = await b.look(100, l); assert.deepEqual(q.map((x) => x.ids.length), [4, 1]); assert.deepEqual(q[1].ids, ["ask:d"]);
  const c = set(); c.reply(() => { c.s.due.clear(); return no(0); }); assert.equal((await c.look(100, l)).length, 1); const d = set(); d.reply(() => no(-1)); assert.equal((await d.look(100, l)).length, 1, "nobody is named"); const e = set(); e.reply(() => no(4)); assert.equal((await e.look(100, l)).length, 1); const one = set(); one.reply(() => no(0)); assert.equal((await one.look(100, [l[0]])).length, 1); assert.equal(one.sent[0].units, 400_000);
  for (const x of [a, b, c, d, e]) assert.ok(!x.lines.some((y) => /SENDING failed/.test(y)), x.lines.join()); const f = set(); f.reply(() => { throw new Error("odd"); }); await f.look(100, l); assert.ok(f.lines.some((y) => /SENDING failed: odd/.test(y)), "an error of ours does not end the process");
});
test("op 22: seven together, three after two tries, alone after four; with others of other pools only while it is new", async () => {
  const a = set(), l = Array.from({ length: 7 }, (_, i) => under(`u${i}`)), at = async (n: number) => sizes(await a.look(n, l)); a.reply(() => no(-1)); assert.deepEqual(await at(100), [7]); assert.deepEqual(await at(110), [7]); assert.deepEqual(await at(120), [3, 3, 1]); assert.deepEqual(await at(130), [3, 3, 1]); assert.deepEqual(await at(140), [1, 1, 1, 1, 1, 1, 1]); assert.deepEqual(await at(150), [1, 1, 1, 1, 1, 1, 1]);
  const b = set(), soft = l.map((x) => ({ ...x, sure: false })); b.reply(() => no(-1)); for (const n of [100, 110, 120, 130, 140]) assert.deepEqual(sizes(await b.look(n, soft)), [7], "who may be left out by the program keeps his company"); const c = set(), many = Array.from({ length: 16 }, (_, i) => under(`v${i}`)); assert.deepEqual(sizes(await c.look(100, many)), [7, 7, 2]);
  const d = set(), pools = Array.from({ length: 7 }, () => key().toBase58()), few = pools.map((market, i) => under(`w${i}`, { market })); const r = await d.look(100, few); assert.deepEqual(r.map((x) => x.parts).sort(), [1, 3, 3]);
});
test("marks share transactions and are drawn like the rest: by the money that stands on them, never more than there are places", async () => {
  const a = set(), marks = Array.from({ length: 10 }, (_, i) => job("mark", `m${i}`, { market: key().toBase58() })), r = await a.look(100, [...marks, ...["a", "b", "c"].map((x) => job("fill", x))], 5); assert.deepEqual(r.filter((x) => x.ids[0].startsWith("mark")).map((x) => x.ids.length).sort(), [2, 8]); assert.equal(r.length, 5); assert.equal((await set().look(100, marks, 1)).length, 1);
  const big = await set().look(100, Array.from({ length: 4 }, (_, i) => job("mark", `n${i}`, { market: key().toBase58(), bytes: 450 }))); assert.deepEqual(sizes(big), [2, 2], "what does not fit goes into the next one");
  let x = 5; const dice = () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647, won = { rich: 0, poor: 0 }; for (let i = 0; i < 400; i++) { const s = await set({ dice }).look(100, [job("fill", "rich", { worth: 900n }), job("fill", "poor", { worth: 100n })], 1); assert.equal(s.length, 1); won[s[0].ids[0].slice(5) as "rich"]++; } assert.ok(won.poor > 20 && won.poor < 65, `${won.poor} of 400 for a tenth of the money`);
});
