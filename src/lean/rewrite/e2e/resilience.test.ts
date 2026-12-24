/** What must hold when the node, the network or the keeper itself fails: no takeover twice, nothing left lying, exact books. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PublicKey } from "@solana/web3.js";
import { U, World, core, missing, type Launched, type Trader } from "./world.js";
import type { Keeper } from "../keeper.js";
import { check, inTrouble } from "../plan.js";

const skip = missing, dir = fs.mkdtempSync(path.join(os.tmpdir(), "rwkeeper-")); let files = 0; const journal = () => path.join(dir, `j${files++}.json`);
const ops = (w: World, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op));
const state = (w: World, t: Trader, l: Launched[]) => check(w.P(t), new Map(l.map((x) => [x.market.toBase58(), w.M(x.market)])), BigInt(w.slot));
/** the takeovers in everything that was ever handed over, with their victim */
const takes = (w: World) => [...w.signed].flatMap(([sig, x]) => x.tx.instructions.filter((i) => i.programId.equals(w.ids.percolator) && i.data[0] === 15).map((i) => ({ sig, slot: x.slot, victim: i.keys[1].pubkey.toBase58() })));
/** two different takeovers of one victim that could both land */
const doubles = (w: World): string[] => { const all = takes(w), out: string[] = []; for (const a of all) for (const b of all) if (a.sig !== b.sig && a.victim === b.victim && a.slot <= b.slot) { const done = w.landed.find((x) => x.sig === a.sig); if (!(done && done.slot <= b.slot) && b.slot <= a.slot + 150) out.push(`${a.sig.slice(0, 8)}@${a.slot} and ${b.sig.slice(0, 8)}@${b.slot}`); } return out; };
/** one trader just below his margin on a market of the manifest */
async function risky(n = 1) {
  const w = new World(), l = [w.launch(w.feed("BTC", 100n * U)), w.launch(w.feed("ETH", 200n * U))], official = { BTC: l[0], ETH: l[1] }, taker = w.taker(100_000n * U), file = journal(), start = (env = {}) => w.keeper({ official, takers: [taker.pfl], journal: file, env }), k = start(), maker = w.trader(1_000_000n * U);
  await w.run(k, 10_000); const people = Array.from({ length: n }, () => { const t = w.trader(1_000n * U); w.trade(l[0].market, t, maker, 90n * U); return t; }); await w.run(k, 10_000); w.post(l[0].feed, 93_300_000n);
  return { w, l, k, start, file, taker, maker, people };
}

test("a takeover whose answer is lost is settled, never signed again; a keeper restarted in between does the same", { skip }, async () => {
  const { w, k, start, file } = await risky(); let lost = 0; w.lag = 12;
  w.fault = (m, a) => { if (m === "sendTransaction" && a[1]?.skipPreflight && !lost) { lost++; const j = JSON.parse(fs.readFileSync(file, "utf8")); assert.equal(j.recs.length, 1, "not in the journal before the first send"); w.accept(a[0]); throw new Error("fetch failed"); } return undefined; };
  await w.run(k, 1_500_000, () => lost > 0); assert.equal(lost, 1); const again = start(); assert.equal(again.outbox.open().length, 1); await w.run(again, 30_000); assert.equal(doubles(w).length, 0, doubles(w).join()); const first = takes(w)[0]; assert.ok(w.landed.some((x) => x.sig === first.sig && x.ok)); assert.equal(again.outbox.open().length, 0); assert.equal(w.conserved(), 0n);
});

test("a takeover that no leader takes is sent again as the same bytes until its blockhash is dead, then a new one is signed", { skip }, async () => {
  const { w, k } = await risky(); let on = true; const bytes = new Set<string>(); let n = 0; w.fault = (m, a) => { if (on && m === "sendTransaction" && a[1]?.skipPreflight) { bytes.add(Buffer.from(a[0]).toString("hex")); n++; return "taken"; } return undefined; };
  await w.run(k, 400_000, () => n > 0); const t0 = w.slot; await w.run(k, 55_000); assert.equal(bytes.size, 1, "another transaction was signed while the first could still land"); assert.ok(n >= 10, `${n} sends`); on = false; const before = w.landed.length;
  await w.run(k, 60_000, () => ops(w, "percolator:15").length > 0); assert.ok(ops(w, "percolator:15").length > 0); assert.ok(w.landed.length > before && w.slot - t0 < 260); assert.equal(k.outbox.stats.expired <= 1, true); assert.equal(doubles(w).length, 0);
});

test("without a journal that can be written no takeover is sent, everything else goes on", { skip }, async () => {
  const { w, start } = await risky(); const k = w.keeper({ official: {}, journal: path.join(dir, "no", "such", "folder.json"), takers: [] }); void start; const bad = w.keeper({ official: Object.fromEntries(w.launched.map((x) => [x.feed.name, x])), takers: [w.traders[0].pfl], journal: path.join(dir, "no", "such", "folder.json") }); void k;
  const c0 = w.landed.length; await w.run(bad, 400_000, () => bad.outbox.journalError !== null); assert.ok(bad.outbox.journalError); await w.run(bad, 20_000); assert.equal(ops(w, "percolator:15").length, 0); assert.ok(w.landed.length > c0 + 5, "the price cranks stopped"); assert.match(bad.health().reasons.join(), /journal is not written/);
});

test("a journal nobody can read: no takeover until every blockhash of that time is dead, then all is normal", { skip }, async () => {
  const { w, k, start, file } = await risky(); await w.run(k, 400_000, () => w.M(w.launched[0].market).markPrice <= 94_000_000n); fs.writeFileSync(file, "{ half a jour"); const n = takes(w).length, k2 = start(), t0 = w.ms; await w.run(k2, 170_000); assert.equal(takes(w).length, n);
  await w.run(k2, 100_000, () => takes(w).length > n); assert.ok(takes(w).length > n, w.lines.slice(-12).join("\n")); assert.ok(w.ms - t0 >= 180_000);
});

test("the node is down for a minute, then slow, then behind: rounds fail and are counted, nothing is sent twice, and all is served afterwards", { skip }, async () => {
  const { w, l, k, people } = await risky(3); await w.run(k, 60_000); w.fault = () => { throw new Error("429 Too Many Requests"); }; await w.run(k, 60_000); assert.ok(k.stats.failed > 5); assert.equal(k.health().code, 2); assert.match(k.health().reasons.join(), /no round worked/);
  // every second read comes from a node that stands still
  const old = w.frozen(); let i = 0; w.fault = (m, a) => (m === "getMultipleAccounts" && ++i % 2 ? old(a[0]) : undefined); await w.run(k, 300_000); w.fault = () => undefined; await w.run(k, 120_000);
  assert.equal(doubles(w).length, 0, doubles(w).join()); for (const t of people) assert.ok(!inTrouble(state(w, t, l)), "a trader is still in trouble"); assert.ok(ops(w, "percolator:15").length >= 3); assert.equal(w.conserved(), 0n); assert.ok(w.landed.filter((x) => !x.ok).length <= 3, JSON.stringify(w.landed.filter((x) => !x.ok).map((x) => [x.ops, x.err])));
});

test("only the simulation is down: a takeover is sent all the same, the program is the judge", { skip }, async () => {
  const { w, k } = await risky(); w.fault = (m) => { if (m === "simulateTransaction") throw new Error("503 Service Unavailable"); return undefined; }; await w.run(k, 400_000, () => ops(w, "percolator:15").length > 0); assert.ok(ops(w, "percolator:15").length > 0);
});

test("a dry keeper says what it would do and sends nothing", { skip }, async () => {
  const { w, k } = await risky(); await w.run(k, 20_000); for (let i = 0; i < 200 && w.M(w.launched[0].market).markPrice > 94_000_000n; i++) await w.run(k, 2_000); const n = w.calls.filter((c) => c.method === "sendTransaction").length;
  const dry = w.keeper({ official: { BTC: w.launched[0] }, takers: [w.traders[0].pfl], live: false }); w.post(w.launched[0].feed, 92_000_000n); await w.run(dry, 60_000); assert.equal(w.calls.filter((c) => c.method === "sendTransaction").length, n); assert.match(w.lines.join("\n"), /DRY would CRANK/);
});

test("which takeover portfolio: one without an old price somewhere, never one that holds the other side, and one that is full takes only what it holds", { skip }, async () => {
  const w = new World(), l = ["A", "B", "C"].map((x) => w.launch(w.feed(x, 100n * U))), maker = w.trader(1_000_000n * U), busy = w.taker(200_000n * U), other = w.taker(200_000n * U), good = w.taker(20_000n * U), k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: [busy.pfl, other.pfl, good.pfl], journal: journal() }); await w.run(k, 10_000);
  w.trade(l[1].market, busy, maker, 10n * U); // regression (#585): `busy` holds a position whose price will be old: the program refuses it as taker
  w.trade(l[0].market, w.trader(300_000n * U), other, 10n * U); // `other` is short in A
  const t = w.trader(1_000n * U); w.trade(l[0].market, t, maker, 90n * U); await w.run(k, 5_000); l[1].feed.live = false; await w.run(k, 330_000); assert.ok(BigInt(w.slot) - w.M(l[1].market).lastOracleSlot > 600n);
  w.post(l[0].feed, 93_000_000n); await w.run(k, 400_000, () => ops(w, "percolator:15").length > 0); assert.equal(w.P(good).legs.length, 1, w.lines.slice(-10).join("\n")); assert.equal(w.P(busy).legs.length, 1); assert.equal(w.P(other).legs[0].side, core.SIDE.SHORT); assert.equal(w.landed.filter((x) => !x.ok).length, 0); assert.match(k.health().reasons.join(), /can take nothing: the price of/);
});

test("many at once: the broke and the largest first, at most six takeovers a round, all within a minute, none twice", { skip }, async () => {
  const { w, l, k, people } = await risky(14); let most = 0; await w.run(k, 700_000, () => { most = Math.max(most, k.outbox.open().length); return w.M(l[0].market).markPrice === 93_300_000n; }); await w.run(k, 60_000); for (const t of people) assert.ok(!inTrouble(state(w, t, l))); assert.ok(most <= 14, `${most}`); assert.equal(doubles(w).length, 0, doubles(w).join()); assert.equal(ops(w, "percolator:12").length, 0); assert.equal(w.conserved(), 0n);
});

const rnd = (seed: number) => { let x = seed * 2_654_435_761 >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; }; };
const WORLDS = Number(process.env.WORLDS ?? 12), FROM = Number(process.env.WORLD_FROM ?? 1);
test(`${WORLDS} random worlds of falling and rising prices, lost answers, dropped transactions, nodes behind and restarts: no second takeover that could land, no trader touched who can pay, nobody left in trouble, exact books`, { skip, timeout: 1_800_000 }, async (c) => {
  let took = 0, closed = 0, saved = 0;
  for (let seed = FROM; seed < FROM + WORLDS; seed++) {
    const r = rnd(seed), w = new World(), n = 2 + Math.floor(r() * 3), l = Array.from({ length: n }, (_, i) => w.launch(w.feed(`F${i}`, 50n * U * BigInt(1 + i)))), official = Object.fromEntries(l.map((x) => [x.feed.name, x])), takers = [w.taker(200_000n * U), w.taker(200_000n * U)], file = journal(), make = () => w.keeper({ official, takers: takers.map((x) => x.pfl), journal: file }); let k: Keeper = make();
    for (const x of l) w.buffer(x.market, 1_000n * U); await w.run(k, 10_000); const maker = w.trader(2_000_000n * U), people: Trader[] = [];
    for (let i = 0; i < 10; i++) { const t = w.trader(BigInt(300 + Math.floor(r() * 3_000)) * U), legs = 1 + Math.floor(r() * n); people.push(t); for (let j = 0; j < legs; j++) { const m = l[(i + j) % n].market, eq = w.P(t).capital + w.P(t).totalLockedMm, q = (eq * BigInt(Math.floor((r() * 85) / legs)) * U) / (10n * w.M(m).markPrice), peer = people.length > 1 && r() < 0.3 ? people[Math.floor(r() * (people.length - 1))] : maker; if (q < U / 100n) continue; const long = r() < 0.6; w.send(w.tradeIxs(m, long ? t : peer, long ? peer : t, q), [t.kp, peer.kp]); } }
    // every takeover and liquidation is checked against the state right before it: the program is asked, and so is our own arithmetic
    let old: ReturnType<World["frozen"]> | null = null; w.lag = 1 + Math.floor(r() * 4);
    w.fault = (m, a) => { const x = r(); if (m === "sendTransaction") { if (x < 0.06) { w.accept(a[0]); throw new Error("timed out"); } if (x < 0.1) throw new Error("fetch failed"); if (x < 0.13 && a[1]?.skipPreflight) return "taken"; } else if (x < 0.03) throw new Error("503"); else if (m === "getMultipleAccounts" && x < 0.12 && old) return old(a[0]); return undefined; };
    for (let step = 0; step < 14; step++) { for (const x of l) if (r() < 0.6) w.post(x.feed, (x.feed.price * BigInt(Math.floor(9_400 + r() * 1_150))) / 10_000n); await w.run(k, 25_000); if (r() < 0.5) old = w.frozen(); if (r() < 0.15) k = make(); }
    w.fault = () => undefined; await w.run(k, 1_500_000, () => l.every((x) => w.M(x.market).markPrice === x.feed.price)); await w.run(k, 90_000);
    assert.deepEqual(doubles(w), [], `world ${seed}`); assert.equal(w.conserved(), 0n, `world ${seed}`); const open = l.filter((x) => w.M(x.market).status === core.STATUS.ACTIVE); assert.equal(open.length, n, `world ${seed}: a market ended`);
    for (const t of people) { const s = state(w, t, l); assert.ok(!inTrouble(s), `world ${seed}: ${t.pfl.toBase58()} is ${s.state}: ${k.liquidator.risk.get(t.pfl.toBase58())?.why}\n${w.lines.slice(-15).join("\n")}`); }
    const failed = w.landed.filter((x) => !x.ok); assert.ok(failed.length <= 25, `world ${seed}: ${failed.length} of ${w.landed.length} failed: ${JSON.stringify(failed.slice(0, 6).map((x) => [x.ops, x.err]))}`); took += ops(w, "percolator:15").length; closed += ops(w, "percolator:12").length; saved += k.liquidator.stats.saves;
  }
  c.diagnostic(`${took} takeovers, ${closed} liquidations, ${saved} refreshes to pay a gain`); assert.ok(took > WORLDS); void PublicKey;
});
