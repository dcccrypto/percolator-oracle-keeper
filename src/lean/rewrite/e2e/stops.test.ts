/** A pool on a market of a user that lost too much, or holds too much: the keeper marks the seats that win from it (op 21) and fills them (op 16), and what the pool can lose is bounded. */
import assert from "node:assert/strict";
import { Transaction, type PublicKey } from "@solana/web3.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Seat } from "./seatworld.js";
import { U, test } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 }, open = (w: SeatWorld, s: Seat) => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n), money = (w: SeatWorld, s: { pfl: PublicKey }) => { const p = w.P(s as any); return Number(p.capital + p.totalLockedMm + p.legs.reduce((n, l) => n + l.posPnl, 0n)) / 1e6; };
const count = (w: SeatWorld, op: number) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === `risk_controller:${op}`).length, 0), marked = (w: SeatWorld, s: Seat) => w.get(s.seat)!.data[6] === 2;
/** a pool of $50,000 and longs of `usd` with so much margin that nobody of them comes near his line; three pushers post every 10 s */
async function stage(usd: bigint[], o: { post?: () => boolean } = {}) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 50_000n * U);
  const sit = (size: bigint, buys = true, bps = 9_000n) => { const s = w.sit(p, (size * U * bps) / 10_000n), r = w.fill(s, buys, size * U); assert.ok(r.ok, `fill ${r.code}`); return s; }, all = usd.map((x) => sit(x)); for (let at = 10_000; at < 3_000_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { if (o.post?.() !== false) { w.post(f, f.price); void w.tell(f.key); } } }); await w.run(k, 40_000);
  return { w, f, k, l, p, all, sit, to: (pct: bigint) => { w.post(f, (U * pct) / 100n); void w.tell(f.key); } };
}

test("S_PUMP the price goes to the fivefold: the winners are closed on the way, keep their gains, and the pool loses a fourth at most", T, async (c) => {
  const s = await stage([1_500n, 1_500n, 1_500n]), { w, k, all, p } = s, had = money(w, p.lp); s.to(500n); let at = 0; await w.run(k, 1_500_000, () => { if (!at && k.winners.over.size) at = w.slot; return !all.some((x) => open(w, x)); }); const lost = 1 - money(w, p.lp) / had, mark = Number(w.M(s.l.market).markPrice) / 1e6;
  c.diagnostic(`at a mark of ${mark}: ${count(w, 21)} marked, ${count(w, 16)} filled ${w.slot - at} slots after the line, the pool lost ${(lost * 100).toFixed(1)} %; refused ${k.winners.o.batch.stats.refused}`); assert.ok(!all.some((x) => open(w, x))); assert.ok(lost <= 0.25, `${lost}`); assert.equal(count(w, 21), 3); assert.equal(count(w, 16), 3); assert.ok(w.slot - at <= 60, `${w.slot - at} slots`); assert.equal(k.winners.o.batch.stats.refused, 0);
  for (const x of all) assert.ok(money(w, x) > 1_350 + 1_000); assert.equal(w.conserved(), 0n); assert.equal(w.M(s.l.market).statusName, "Active"); await w.run(k, 30_000); assert.equal(k.winners.busy, false); assert.equal(k.winners.over.size, 0); assert.deepEqual(k.winners.stats, { asked: 3, filled: 3, pairs: 0 });
});

test("S_TWO as many longs as shorts, and the price goes to the eightfold: the pool holds nothing, but no side stays worth more than half of its money: seats are closed against each other", T, async (c) => {
  const s = await stage([1_500n, 1_500n, 1_500n]), { w, k, l, p, all } = s, shorts = [1_500n, 1_500n, 1_500n].map((x) => s.sit(x, false, 95_000n)); await w.run(k, 40_000); const had = money(w, p.lp), size = (x: Seat) => Number(w.P(x).legs.reduce((n, y) => n + y.rawBasis, 0n)) / 1e6; let most = 0, long = 0; s.to(800n);
  await w.run(k, 1_500_000, () => { const m = w.M(l.market), mark = Number(m.markPrice) / 1e6, share = (all.reduce((n, x) => n + size(x), 0) * mark) / money(w, p.lp); if (share > 0.505) { long++; most = Math.max(most, share); } return mark >= 7.99; }); await w.run(k, 30_000); const mark = Number(w.M(l.market).markPrice) / 1e6, end = (all.reduce((n, x) => n + size(x), 0) * mark) / money(w, p.lp);
  c.diagnostic(`at ${mark}: ${count(w, 23)} op 23, ${count(w, 21)} op 21, ${k.winners.o.batch.stats.refused} refused; a side was worth ${(100 * most).toFixed(1)} % of the pool at most, ${(100 * end).toFixed(1)} % at the end; the pool has ${((100 * money(w, p.lp)) / had).toFixed(1)} % of its money`);
  assert.ok(count(w, 23) >= 1); assert.ok(most <= 0.56, `${most}`); assert.ok(end <= 0.52, `${end}`); assert.ok(money(w, p.lp) >= 0.9 * had); assert.ok(all.some((x) => open(w, x))); assert.equal(w.conserved(), 0n); assert.ok(k.winners.o.batch.stats.refused <= count(w, 23) / 4, `${k.winners.o.batch.stats.refused} refused`);
});

for (const one of [false, true]) test(`S_TWOBAD_${one ? "ONE" : "MANY"} the largest long can not be closed like that, whatever the reason: the others are, also when there is ${one ? "only one short" : "more than one short"}, and the side does not stay over half of the pool's money`, T, async (c) => {
  const s = await stage([2_000n, 1_500n, 1_000n]), { w, k, l, p, all } = s, shorts = (one ? [4_500n] : [2_000n, 1_500n, 1_000n]).map((x) => s.sit(x, false, 95_000n)), bad = all[0].seat; let no = 0, over = 0; await w.run(k, 40_000); assert.equal(shorts.length, one ? 1 : 3);
  w.fault = (m, a) => { if (m !== "sendTransaction" && m !== "simulateTransaction") return undefined; const t = a[0]; if (!(t instanceof Transaction) && !Buffer.isBuffer(t)) return undefined; const x = t instanceof Transaction ? t : Transaction.from(t), i = x.instructions.findIndex((y) => y.programId.equals(w.ids.risk_controller) && y.data[0] === 23 && y.keys.some((z) => z.pubkey.equals(bad))); if (i < 0) return undefined; no++; throw Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${i}: custom program error: 0x41f`), { logs: [] }); };
  const share = () => all.reduce((n, x) => n + Number(w.P(x).legs.reduce((q, y) => q + y.rawBasis, 0n)) / 1e6, 0) * (Number(w.M(l.market).markPrice) / 1e6) / money(w, p.lp); s.to(800n); await w.run(k, 1_500_000, () => { if (share() > 0.52) over++; return Number(w.M(l.market).markPrice) >= 7_990_000; }); await w.run(k, 30_000);
  c.diagnostic(`${count(w, 23)} op 23, ${no} refused; a side is worth ${(100 * share()).toFixed(1)} % of the pool at the end, ${over} looks over 52 %`); assert.ok(no > 0); assert.ok(share() <= 0.52, `${share()}`); assert.ok(over <= 20, `${over}`); assert.equal(w.conserved(), 0n);
});

test("S_CALM a pool that is well: nobody is marked, and its accounts cost no request of their own", T, async () => {
  const s = await stage([1_500n]), { w, k } = s; s.to(110n); await w.run(k, 120_000); const n = () => w.calls.filter((x) => x.method === "getMultipleAccounts").length, a = n(), r = k.stats.rounds; await w.run(k, 60_000); assert.equal(count(w, 21), 0); assert.ok(open(w, s.all[0])); assert.ok(n() - a <= (k.stats.rounds - r) * 1.2 + 2); let asked = 0; for (let i = 0; i < 20; i++) { await w.run(k, 3_000); asked += k.winners.wants((k as any).pooled(w.slot), k.markets, k.book.rows, w.slot).must.length; } assert.ok(asked <= 8, `in ${asked} of 40 places`);
});

test("S_RESTART marked, and then the keeper starts again: the new one finds the mark on chain and fills it", T, async () => {
  const s = await stage([2_250n, 2_250n]), { w, k, all } = s; s.to(500n); await w.run(k, 1_500_000, () => all.some((x) => marked(w, x))); assert.ok(all.some((x) => marked(w, x))); assert.equal(count(w, 16), 0);
  const k2 = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k2, 90_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.equal(count(w, 21), 2, "nobody was marked twice");
});

/** no transaction with op 16 reaches the node */ const deaf = (w: SeatWorld) => { w.fault = (m, a) => { if (m === "sendTransaction" && Transaction.from(a[0]).instructions.some((i) => i.programId.equals(w.ids.risk_controller) && i.data[0] === 16)) throw new Error("fetch failed"); return undefined; }; };
test("S_SILENT nothing fills a mark for as long as it stands: it is made again after that", T, async () => {
  let on = true; const s = await stage([4_500n], { post: () => on }), { w, k, all: [him] } = s; deaf(w); s.to(500n); await w.run(k, 1_500_000, () => marked(w, him)); on = s.f.live = false; assert.ok(marked(w, him)); const first = w.get(him.seat)!.data.readBigUInt64LE(128); await w.run(k, 70_000); assert.ok(open(w, him));
  { const h = k.health(); assert.equal(h.code, 2, "nobody can fill his close: that has to be known"); assert.ok(h.undone.work.some((x) => x.what === `winner/${him.pfl.toBase58()}`), JSON.stringify(h.undone.work)); }
  w.fault = () => undefined; on = s.f.live = true; await w.run(k, 120_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(count(w, 21), 2); assert.ok(BigInt(w.slot) > first + 150n);
});

test("S_AWAY our keeper was away for longer than a mark lives: the winner is marked again, and nothing is sent that the program can only refuse", T, async () => {
  const s = await stage([4_500n]), { w, k, all: [him] } = s; deaf(w); s.to(500n); await w.run(k, 1_500_000, () => marked(w, him)); const first = w.get(him.seat)!.data.readBigUInt64LE(128); w.fault = () => undefined; w.pass(70_000); assert.ok(BigInt(w.slot) > first + 150n); assert.ok(open(w, him));
  await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(count(w, 21), 2); assert.equal(count(w, 16), 1); assert.equal(k.winners.o.batch.stats.refused, 0);
});
test("S_STALE a marked winner and a price that gets too old to close him: up to 150 slots he is ours to close and we hurry, after that he is only told as a winner of a pool past its stop", T, async () => {
  const s = await stage([4_500n]), { w, k, all: [him] } = s; s.to(500n); deaf(w); await w.run(k, 1_500_000, () => marked(w, him)); await w.run(k, 1_000); assert.ok(marked(w, him) && open(w, him)); const pools = (age: bigint) => (k as any).pooled(w.slot).map((x: object) => ({ ...x, age })), args = [k.markets, k.book.rows, (p: any) => k.seats.get(p), w.slot] as const;
  const look = (age: bigint) => { const due = k.winners.due(pools(age), ...args).map((x) => x.what.split("/")[0]); k.winners.plan(pools(age), ...args); return [due, k.winners.busy]; }; assert.deepEqual(look(150n), [["forced"], true]); assert.deepEqual(look(151n), [["winner"], false]);
});
test("S_WAITS with a node that is late the mark waits only while a marked winner is not filled, or after the program refused something of ours because the price was too old", T, async () => {
  let on = true; const s = await stage([4_500n], { post: () => on }), { w, k, l, all: [him] } = s, m = l.market.toBase58(), waits = () => k.prices.undone(m, w.slot); assert.equal(waits(), false); (k.winners.o.batch as any).aged.set(m, w.slot); assert.equal(waits(), true, "refused a moment ago"); (k.winners.o.batch as any).aged.clear(); assert.equal(waits(), false);
  deaf(w); s.to(500n); await w.run(k, 1_500_000, () => marked(w, him)); on = s.f.live = false; await w.run(k, 4_000); assert.ok(marked(w, him) && open(w, him)); assert.equal(k.winners.o.batch.old(m, w.slot), false, "nothing was refused"); assert.equal(waits(), true, "he is not filled yet"); w.fault = () => undefined; on = s.f.live = true; await w.run(k, 120_000, () => !open(w, him)); await w.run(k, 5_000); assert.equal(waits(), false);
});
test("S_REFUSED one whom the program refuses to mark, whatever the reason, does not keep the others open", T, async () => {
  const s = await stage([1_500n, 1_000n, 1_000n, 1_000n]), { w, k, all } = s, bad = all[0].seat; let no = 0;
  w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; const i = Transaction.from(a[0]).instructions.findIndex((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 21 && x.keys.some((y) => y.pubkey.equals(bad))); if (i < 0) return undefined; no++; throw Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${i}: custom program error: 0x41f`), { logs: [] }); };
  s.to(500n); await w.run(k, 1_500_000, () => all.slice(1).every((x) => !open(w, x))); assert.ok(all.slice(1).every((x) => !open(w, x))); assert.ok(no > 0); assert.ok(open(w, all[0]));
});

test("S_CROWD the pool of a stranger with 40 seats and a larger position is over the line too: ours does not wait behind it", T, async (c) => {
  const s = await stage([2_250n, 2_250n]), { w, k, all } = s, f = w.pushFeed("X", U), l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 60_000n * U), crowd = Array.from({ length: 40 }, () => { const x = w.sit(p, 200n * U), r = w.fill(x, true, 130n * U); assert.ok(r.ok, `fill ${r.code}`); return x; }); await w.run(k, 40_000); s.to(500n); w.post(f, 5n * U); void w.tell(f.key); let at = 0, first = 0;
  await w.run(k, 1_500_000, () => { if (!at && [...k.winners.over.keys()].includes(s.l.market.toBase58())) at = w.slot; if (!first && !all.some((x) => open(w, x))) first = w.slot; return first > 0 && !crowd.some((x) => open(w, x)); }); c.diagnostic(`ours after ${first - at} slots, all of the crowd after ${w.slot - at}`); assert.ok(at && first); assert.ok(first - at <= 75, `${first - at} slots`); assert.ok(!crowd.some((x) => open(w, x))); assert.equal(w.conserved(), 0n);
});

test("S_LOSER a trader on the losing side is not marked; the winners are closed as far as the pool holds the other side", T, async () => {
  const s = await stage([2_250n, 2_250n]), { w, k, all, p } = s, loser = s.sit(200n, false, 60_000n); s.to(500n); let seen = false; await w.run(k, 1_500_000, () => { seen ||= marked(w, loser); return count(w, 16) >= 2; }); await w.run(k, 30_000); const left = all.flatMap((x) => w.P(x).legs).reduce((n, l) => n + l.rawBasis, 0n); assert.equal(left, 200n * U); assert.equal(w.P(p.lp).legs.filter((l) => l.rawBasis > 0n).length, 0, "the pool is flat"); assert.ok(open(w, loser)); assert.ok(!seen); assert.equal(k.winners.o.batch.stats.refused, 0);
});

test("S_BOOK a pool that lost more than a fifth in what is over: the small position that is open now is closed too", T, async () => {
  const s = await stage([500n]), { w, k, p, all: [him] } = s; await w.run(k, 40_000); assert.ok(open(w, him)); const a = w.get(p.cfg)!, d = Buffer.from(a.data); d.writeBigUInt64LE(11_000n * U, 392); w.set(p.cfg, d, a.owner, a.lamports); await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(count(w, 21), 1);
});
