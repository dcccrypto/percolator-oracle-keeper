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
  c.diagnostic(`at a mark of ${mark}: ${count(w, 21)} marked, ${count(w, 16)} filled ${w.slot - at} slots after the line, the pool lost ${(lost * 100).toFixed(1)} %; refused ${k.winners.o.batch.stats.refused}`); assert.ok(!all.some((x) => open(w, x))); assert.ok(lost <= 0.25, `${lost}`); assert.equal(count(w, 21), 3); assert.equal(count(w, 16), 3); assert.ok(w.slot - at <= 75, `${w.slot - at} slots`); assert.equal(k.winners.o.batch.stats.refused, 0);
  for (const x of all) assert.ok(money(w, x) > 1_350 + 1_000); assert.equal(w.conserved(), 0n); assert.equal(w.M(s.l.market).statusName, "Active"); await w.run(k, 30_000); assert.equal(k.winners.busy, false); assert.equal(k.winners.over.size, 0); assert.deepEqual(k.winners.stats, { asked: 3, filled: 3 });
});

test("S_CALM a pool that is well: nobody is marked, and its accounts cost no request of their own", T, async () => {
  const s = await stage([1_500n]), { w, k } = s; s.to(110n); await w.run(k, 120_000); const n = () => w.calls.filter((x) => x.method === "getMultipleAccounts").length, a = n(), r = k.stats.rounds; await w.run(k, 60_000); assert.equal(count(w, 21), 0); assert.ok(open(w, s.all[0])); assert.ok(n() - a <= (k.stats.rounds - r) * 1.2 + 2); let asked = 0; for (let i = 0; i < 20; i++) { await w.run(k, 3_000); asked += k.winners.wants((k as any).pooled(w.slot), k.markets, k.book.rows, w.slot).must.length; } assert.ok(asked <= 8, `in ${asked} of 40 places`);
});

test("S_RESTART marked, and then the keeper starts again: the new one finds the mark on chain and fills it", T, async () => {
  const s = await stage([2_250n, 2_250n]), { w, k, all } = s; s.to(500n); await w.run(k, 1_500_000, () => all.some((x) => marked(w, x))); assert.ok(all.some((x) => marked(w, x))); assert.equal(count(w, 16), 0);
  const k2 = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k2, 90_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.equal(count(w, 21), 2, "nobody was marked twice");
});

test("S_SILENT the pushers are silent for as long as a mark can be filled: it is made again when they are back", T, async () => {
  let on = true; const s = await stage([4_500n], { post: () => on }), { w, k, all: [him] } = s; s.to(500n); await w.run(k, 1_500_000, () => marked(w, him)); on = s.f.live = false; assert.ok(marked(w, him)); const first = w.get(him.seat)!.data.readBigUInt64LE(128); await w.run(k, 70_000); assert.ok(open(w, him));
  on = s.f.live = true; await w.run(k, 120_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.ok(count(w, 21) >= 2); assert.ok(BigInt(w.slot) > first + 150n);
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
