/** Findings of the audit of 25 Dec 2026 against the launch keeper, each as a case that failed before its fix. */
import assert from "node:assert/strict";
import bs58 from "bs58";
import { SystemProgram, Transaction, type PublicKey } from "@solana/web3.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Seat } from "./seatworld.js";
import { U, test } from "./world.js";
import { gate } from "./limits.js";

const T = { skip: missingPush, timeout: 600_000 }, open = (w: SeatWorld, s: Seat) => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n);
const count = (w: SeatWorld, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op)).length, calls = (w: SeatWorld, m: string) => w.calls.filter((x) => x.method === m).length;
const posts = (w: SeatWorld, ms: number) => { for (let at = 10_000; at < ms; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) if (f.live) { w.post(f, f.price); void w.tell(f.key); } } }); };
const has = (raw: Buffer, program: PublicKey, op: number) => Transaction.from(raw).instructions.some((x) => x.programId.equals(program) && x.data[0] === op);

/** one market with a pool of $130,000 and `n` longs of $`usd` at 5x */
async function stage(n: number, usd: bigint, perMin = 600) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: String(perMin) } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U);
  const p = w.pool(l, 130_000n * U), sit = (size: bigint, buys = true, bps = 2_165n) => { const s = w.sit(p, (size * U * bps) / 10_000n), r = w.fill(s, buys, size * U); assert.ok(r.ok, `fill ${r.code}`); return s; }, all = Array.from({ length: n }, () => sit(usd)); posts(w, 1_500_000); await w.run(k, 40_000);
  const to = (pct: bigint) => { w.post(f, (U * pct) / 100n); void w.tell(f.key); }; return { w, f, k, l, p, all, sit, to, had: w.M(l.market).buffer };
}

test("A_CUT a market over LEAN_MAX_MARKETS: after a restart the one with positions is served, not five new empty ones", T, async () => {
  const s = await stage(1, 1_000n), { w } = s; for (let i = 0; i < 5; i++) { w.pass(400); w.launchUser(w.pushFeed(`E${i}`, U)); }
  const k = w.launchKeeper({ env: { LEAN_MAX_MARKETS: "5", LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 120_000); assert.ok(k.served.has(s.l.market.toBase58())); assert.equal(k.cut, 1);
});

test("A_SAME 250 small shorts below their margin, on the pool's own side, where op 22 can do nothing: they are not read in every round for it", T, async () => {
  const s = await stage(1, 5_000n, 60), { w, k } = s; for (let i = 0; i < 250; i++) s.sit(10n, false); await w.run(k, 60_000); s.to(112n); await w.run(k, 180_000, () => w.M(s.l.market).markPrice >= (U * 1_118n) / 1_000n);
  const c = calls(w, "getMultipleAccounts"), r = k.stats.rounds; await w.run(k, 30_000); const each = (calls(w, "getMultipleAccounts") - c) / (k.stats.rounds - r); assert.ok(each <= 1.5, `${each} reads a round`);
});

test("A_NULL an answer that is older than the position does not know its seat: it is asked again in the next round, not after a minute", T, async () => {
  const s = await stage(0, 0n), { w } = s, him = s.sit(1_000n), at = w.slot, k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); let done = false;
  w.fault = (m, a) => { if (m !== "getMultipleAccounts" || done || !a[0].some((x: PublicKey) => x.equals(him.seat))) return undefined; done = true; return { context: { slot: at - 5 }, value: a[0].map((x: PublicKey) => (x.equals(him.seat) ? null : w.get(x))) }; };
  await w.run(k, 30_000, () => done); assert.ok(done); await w.run(k, 10_000); assert.ok(k.seats.get({ key: him.pfl.toBase58(), owner: him.seat })); s.to(85n); await w.run(k, 100_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(count(w, "percolator:12"), 0);
});

for (const lost of [false, true]) test(`A_SPLIT_${lost} a transaction with seven of which one makes it ${lost ? "disappear" : "fail on chain"} each time: the six others are closed without him`, T, async () => {
  const s = await stage(7, 200n), { w, k, all } = s, send = w.accept.bind(w), sizes: number[] = [], failed = new Set<string>();
  w.accept = (raw: Buffer) => { const x = Transaction.from(raw).instructions.find((y) => y.programId.equals(w.ids.risk_controller) && y.data[0] === 22); if (!x?.keys.some((y) => y.pubkey.equals(all[0].pfl))) return send(raw); sizes.push((x.keys.length - 8) / 3); return "x"; };
  w.accept = ((was) => (raw: Buffer) => { const r = was(raw); if (r === "x") failed.add(bs58.encode(Transaction.from(raw).signature!)); return r; })(w.accept); const st = (w as any).statuses as Map<string, unknown>, get = st.get.bind(st);
  if (!lost) st.get = (sig: string) => (failed.has(sig) ? { slot: w.slot, err: { InstructionError: [1, { Custom: 1041 }] } } : get(sig));
  s.to(85n); await w.run(k, 160_000, () => all.slice(1).every((x) => !open(w, x))); assert.ok(all.slice(1).every((x) => !open(w, x)), sizes.join(" ")); assert.ok(sizes[0] === 7 && sizes.at(-1)! < 7, sizes.join(" ")); assert.equal(count(w, "percolator:12"), 0);
});

test("A_EMPTY a key without SOL: nothing is sent, health says so, and after a refill all are closed together", T, async () => {
  const s = await stage(24, 100n), { w, k, all } = s; w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, 0); await w.run(k, 10_000); s.to(70n); let sends = 0; const rest = w.keeperKey.publicKey;
  w.fault = (m) => { if (m !== "sendTransaction") return undefined; sends++; throw Object.assign(new Error("Transaction simulation failed: Attempt to debit an account but found no record of a prior credit."), { logs: [] }); };
  await w.run(k, 60_000); assert.equal(sends, 0); assert.equal(k.health().code, 2); w.fault = () => undefined; w.set(rest, Buffer.alloc(0), SystemProgram.programId, 5_000_000_000); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.equal(count(w, "risk_controller:22"), 4); assert.equal(count(w, "percolator:12"), 0);
});

test("A_HASH the node does not know the blockhash: the same bytes are not sent again, they are signed with a new one at once", T, async () => {
  const s = await stage(1, 1_000n), { w, k, all: [him] } = s, P = w.ids.percolator, raws: string[] = []; (k as any).under = () => []; let no = 0; // (he is closed by Op 12)
  w.fault = (m, a) => { if (m !== "sendTransaction" || !has(a[0], P, 12)) return undefined; raws.push(a[0].toString("hex")); if (no++) return undefined; throw new Error("Transaction simulation failed: Blockhash not found"); };
  s.to(70n); await w.run(k, 400_000, () => no > 0); const at = w.ms; await w.run(k, 10_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.ok(w.ms - at <= 2_000, `${w.ms - at} ms`); assert.equal(new Set(raws).size, raws.length);
});

test("A_SCAN somebody trades one contract every 9 s: the accounts of the dex are not listed more often than every 20 s", T, async () => {
  const s = await stage(1, 100n, 60), { w, k, l } = s, a = w.trader(500n * U), b = w.trader(500n * U); await w.run(k, 30_000); for (let i = 1; i <= 10; i++) w.later.push({ ms: w.ms + i * 9_000, f: () => void w.trade(l.market, i % 2 ? a : b, i % 2 ? b : a, U) });
  const c = calls(w, "getProgramAccounts"); await w.run(k, 95_000); assert.ok(calls(w, "getProgramAccounts") - c <= 6, `${calls(w, "getProgramAccounts") - c}`);
});

// ---- the third independent read (25 Dec)
/** a market on a Pyth price, which may jump as far as it likes */
const pyth = (w: SeatWorld, name: string, price = U) => { const f = w.feed(name, price); f.idx = w.feeds.filter((x) => !("push" in x)).length - 1; return f; };
/** `n` portfolios of a stranger near their margin with more at stake than ours, and no account at the address of their owners */
async function ghosts(s: Awaited<ReturnType<typeof stage>>, n: number) {
  const { w, k } = s, f = pyth(w, "X", 100n * U), m = w.launch(f); await w.run(k, 60_000, () => w.M(m.market).markPrice > 0n); const other = w.trader(100_000n * U);
  for (let i = 0; i < n; i++) { const t = w.trader((900n * U * 1_010n) / 10_000n); w.trade(m.market, t, other, 9n * U); w.set(t.kp.publicKey, Buffer.alloc(0), SystemProgram.programId, 0); } w.post(f, 96n * U); await w.run(k, 200_000, () => w.M(m.market).markPrice <= (9_605n * U) / 100n);
}

test("A_TURN 12 larger markets of a stranger that are always due do not keep a small one from moving", T, async (c) => {
  const s = await stage(5, 100n, 60), { w, k, all, l } = s, feeds = Array.from({ length: 12 }, (_, i) => pyth(w, `E${i}`)), m = feeds.map((x) => w.launch(x)); await w.run(k, 400_000, () => m.every((x) => w.M(x.market).markPrice > 0n)); for (const x of m) w.trade(x.market, w.trader(600n * U), w.trader(600n * U), 5_000n * U);
  let up = false; const jump = () => { up = !up; for (const x of feeds) { w.post(x, up ? (U * 104n) / 100n : U); void w.tell(x.key); } w.later.push({ ms: w.ms + 3_000, f: jump }); }; jump(); await w.run(k, 60_000); gate(w, 60); const t0 = w.ms, d0 = count(w, "percolator:12"), b0 = w.M(l.market).buffer; s.to(70n);
  await w.run(k, 300_000, () => !all.some((x) => open(w, x))); c.diagnostic(`closed after ${(w.ms - t0) / 1000} s, ${count(w, "percolator:12") - d0} by Op 12, the buffer paid $${Number(b0 - w.M(l.market).buffer) / 1e6}`); assert.ok(!all.some((x) => open(w, x))); assert.ok(w.ms - t0 <= 150_000, `${w.ms - t0} ms`);
});

test("A_NOBODY an owner without an account (every pool has one) is asked for once a minute, not in every round", T, async () => {
  const s = await stage(1, 1_000n), { w, k } = s, lp = w.P(s.p.lp as any).owner; assert.equal(w.get(lp), null); let n = 0; w.fault = (m, a) => { if (m === "getMultipleAccounts" && a[0].some((x: PublicKey) => x.equals(lp))) n++; return undefined; }; const r = k.stats.rounds; await w.run(k, 60_000); assert.ok(k.stats.rounds - r >= 15); assert.ok(n <= 2, `${n} times`);
});

test("A_GHOSTS after a restart 110 of those do not keep the keeper from learning who sits in our seats", T, async (c) => {
  const s = await stage(10, 200n), { w, all } = s; await ghosts(s, 110); const k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 60_000); assert.equal(all.filter((x) => k.seats.get({ key: x.pfl.toBase58(), owner: x.seat })).length, 10);
  s.to(70n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.equal(count(w, "percolator:12"), 0); c.diagnostic(`the buffer paid $${Number(s.had - w.M(s.l.market).buffer) / 1e6}`); assert.equal(w.M(s.l.market).buffer, s.had);
});

test("A_MUTE a node that does not say what became of a transaction is not asked in every round, and he is sent again all the same", T, async () => {
  const s = await stage(1, 5_000n, 60), { w, k, all: [him] } = s, send = w.accept.bind(w); let n = 0; w.accept = (raw: Buffer) => (has(raw, w.ids.risk_controller, 22) && ++n <= 6 ? `lost${n}` : send(raw)); w.fault = (m) => { if (m === "getSignatureStatuses") throw new Error("Method not found"); return undefined; };
  s.to(70n); await w.run(k, 400_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(n, 7); assert.ok(calls(w, "getSignatureStatuses") <= 6, `${calls(w, "getSignatureStatuses")}`); assert.equal(count(w, "percolator:12"), 0); assert.equal(w.M(s.l.market).buffer, s.had);
});

test("A_EARLY while the feed is better for him than the mark the program may leave him alone: that does not count, and he is asked for again every few seconds", T, async () => {
  const s = await stage(1, 1_000n), { w, k, all: [him] } = s, at: number[] = [], send = w.accept.bind(w); let on = false; (k as any).under = ((was) => (...a: any[]) => (on ? was(...a) : []))((k as any).under.bind(k)); s.to(87n); await w.run(k, 90_000, () => w.M(s.l.market).markPrice <= (U * 875n) / 1000n); on = true;
  k.prices.feeds.get = ((was) => (key: string) => { const f = was(key); return f && { ...f, price: U, limited: undefined }; })(k.prices.feeds.get.bind(k.prices.feeds)) as any; w.accept = (raw: Buffer) => { if (!has(raw, w.ids.risk_controller, 22)) return send(raw); at.push(w.slot); return `ok${at.length}`; };
  w.fault = (m, a) => (m === "getSignatureStatuses" ? { context: { slot: w.slot }, value: a[0].map(() => ({ slot: w.slot, confirmations: 1, err: null, confirmationStatus: "confirmed" })) } : undefined); await w.run(k, 60_000); const gaps = at.slice(1).map((x, i) => x - at[i]); assert.ok(gaps.length >= 6, gaps.join(" ")); assert.ok(Math.max(...gaps) <= 20, gaps.join(" ")); assert.ok(open(w, him));
});

test("A_BAD 40 seats that op 22 is refused for, each with more at stake: they use half of a round at most", T, async (c) => {
  const s = await stage(0, 0n, 60), { w, k } = s, bad = new Set(Array.from({ length: 40 }, () => s.sit(200n).pfl.toBase58())), all = Array.from({ length: 20 }, () => s.sit(90n)); let no = 0; await w.run(k, 90_000);
  w.fault = (m, a) => { if (m !== "sendTransaction" || !has(a[0], w.ids.risk_controller, 22) || !Transaction.from(a[0]).instructions.some((x) => x.keys.some((y) => bad.has(y.pubkey.toBase58())))) return undefined; no++; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x411"), { logs: [] }); };
  s.to(70n); const t0 = w.ms; await w.run(k, 600_000, () => !all.some((x) => open(w, x))); c.diagnostic(`closed after ${(w.ms - t0) / 1000} s, ${no} refused`); assert.ok(!all.some((x) => open(w, x))); assert.ok(no >= 20); assert.ok(w.ms - t0 <= 125_000, `${w.ms - t0} ms`);
});

test("A_HALF 100 seats that op 22 is refused for, each with more at stake than the ten good ones who come later: these are closed at once", T, async (c) => {
  const s = await stage(0, 0n, 600), { w, k, l } = s, bad = new Set(Array.from({ length: 100 }, () => s.sit(90n).pfl.toBase58())), all = Array.from({ length: 10 }, () => s.sit(9n, true, 2_600n)); let no = 0, at = 0; await w.run(k, 60_000);
  w.fault = (m, a) => { if (m !== "sendTransaction" || !has(a[0], w.ids.risk_controller, 22) || !Transaction.from(a[0]).instructions.some((x) => x.keys.some((y) => bad.has(y.pubkey.toBase58())))) return undefined; no++; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x411"), { logs: [] }); };
  const line = () => { const p = w.P(all[0]), m = w.M(l.market), x = p.legs[0]; if (!x) return 1; const pnl = (x.rawBasis * (m.markPrice - U)) / U, value = (x.rawBasis * m.markPrice) / U; return Number(p.capital + p.totalLockedMm + pnl) / Number(value); };
  s.to(80n); await w.run(k, 300_000, () => { if (!at && line() < 0.125) at = w.ms; return !all.some((x) => open(w, x)); }); c.diagnostic(`${no} refused; closed ${(w.ms - at) / 1000} s after they passed the line`); assert.ok(at); assert.ok(!all.some((x) => open(w, x))); assert.ok(no >= 100, `${no}`); assert.ok(w.ms - at <= 2_000, `${w.ms - at} ms`);
});
