/** Findings of the audit of 25 Dec 2026 against the launch keeper, each as a case that failed before its fix. */
import assert from "node:assert/strict";
import bs58 from "bs58";
import { SystemProgram, Transaction, type PublicKey } from "@solana/web3.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Seat } from "./seatworld.js";
import { FR, U, core, test, type Launched } from "./world.js";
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
  const k = w.launchKeeper({ env: { LEAN_MAX_MARKETS: "5", LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 120_000); assert.ok(k.served.has(s.l.market.toBase58())); assert.equal(k.cut, 1); const h = k.health(); assert.equal(h.code, 2); assert.ok(h.reasons.some((x) => x.startsWith("1 market(s) are not served, 0 of them with positions")), h.reasons.join()); assert.ok(w.lines.some((x) => x.includes("ALARM 1 market(s) are not served")));
  // two with positions and room for one: the larger one is served, and health knows what the other one has
  const f = w.pushFeed("B0", U), l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 130_000n * U), x = w.sit(p, 3_000n * U), r = w.fill(x, true, 5_000n * U); assert.ok(r.ok, `fill ${r.code}`);
  const one = w.launchKeeper({ env: { LEAN_MAX_MARKETS: "1", LEAN_RPC_PER_MIN: "600" } }); await w.run(one, 120_000); assert.deepEqual([...one.served.keys()], [l.market.toBase58()]); assert.ok(one.health().reasons.some((y) => /^\d+ market\(s\) are not served, 1 of them with positions/.test(y)), one.health().reasons.join());
});

test("A_SAME 250 small shorts below their margin, on the pool's own side, which has no money to take them over, so op 22 can do nothing: they are not read in every round for it", T, async () => {
  const s = await stage(1, 5_000n, 60), { w, k, p } = s; for (let i = 0; i < 250; i++) s.sit(10n, false); (k as any).stop = async () => {}; /* (its winners would be closed first) */ const a = w.get(p.lp.pfl)!, d = Buffer.from(a.data); d.writeBigUInt64LE(150n * U, core.PflOff.capital); w.set(p.lp.pfl, d, a.owner, a.lamports); await w.run(k, 60_000); s.to(112n); await w.run(k, 180_000, () => w.M(s.l.market).markPrice >= (U * 1_118n) / 1_000n);
  const c = calls(w, "getMultipleAccounts"), r = k.stats.rounds; await w.run(k, 30_000); const each = (calls(w, "getMultipleAccounts") - c) / (k.stats.rounds - r); assert.ok(each <= 1.5, `${each} reads a round`); assert.ok(w.P(s.p.lp).capital < 1_000n * U);
});

test("A_NULL an answer that is older than the position does not know its seat: it is asked again in the next round, not after a minute", T, async () => {
  const s = await stage(0, 0n), { w } = s, him = s.sit(1_000n), at = w.slot, k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); let done = false;
  w.fault = (m, a) => { if (m !== "getMultipleAccounts" || done || !a[0].some((x: PublicKey) => x.equals(him.seat))) return undefined; done = true; return { context: { slot: at - 5 }, value: a[0].map((x: PublicKey) => (x.equals(him.seat) ? null : w.get(x))) }; };
  await w.run(k, 30_000, () => done); assert.ok(done); await w.run(k, 1_500); assert.ok(k.seats.get({ key: him.pfl.toBase58(), owner: him.seat })); s.to(85n); await w.run(k, 100_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.equal(count(w, "percolator:12"), 0);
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
  s.to(70n); await w.run(k, 400_000, () => no > 0); const at = w.ms; await w.run(k, 10_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.ok(w.ms - at <= 2_000, `${w.ms - at} ms`); assert.equal(new Set(raws).size, raws.length); assert.ok(!w.lines.some((x) => /NOT SENT/.test(x)), "not left to the next round");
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
  let part = 0; s.to(70n); await w.run(k, 400_000, () => { part = Math.max(part, (k as any).asked.get(him.pfl.toBase58())?.part ?? 0); return !open(w, him); }); assert.ok(!open(w, him)); assert.equal(n, 7); assert.equal(part, 0, "no answer says nothing about the company he was in"); assert.ok(calls(w, "getSignatureStatuses") <= 3, `${calls(w, "getSignatureStatuses")}`); assert.equal(count(w, "percolator:12"), 0); assert.equal(w.M(s.l.market).buffer, s.had);
  const its = k as any; its.asked.set("somebody", { slot: w.slot - 20, n: 5, part: 0, sig: "s" }); await its.lost(w.slot); assert.equal(its.asked.get("somebody").n, 1, "nobody knows whether the program left him alone, so he does not wait longer and longer");
});

test("A_EARLY below the line at the mark, above the maintenance margin there, and not below the line at the feed's price, which is better for him: the program would leave him alone, so nothing is sent; once the feed says so too he is asked for at once", T, async () => {
  const s = await stage(1, 1_000n), { w, k, all: [him] } = s, at: number[] = [], send = w.accept.bind(w); let on = false, better = true; (k as any).under = ((was) => (...a: any[]) => (on ? was(...a) : []))((k as any).under.bind(k)); s.to(89n); await w.run(k, 90_000, () => w.M(s.l.market).markPrice <= (U * 895n) / 1000n); on = true;
  k.prices.feeds.get = ((was) => (key: string) => { const f = was(key); return f && better ? { ...f, price: U, limited: undefined } : f; })(k.prices.feeds.get.bind(k.prices.feeds)) as any; w.accept = (raw: Buffer) => { if (has(raw, w.ids.risk_controller, 22)) at.push(w.slot); return send(raw); };
  await w.run(k, 60_000); assert.equal(at.length, 0); better = false; const from = w.slot; await w.run(k, 60_000, () => !open(w, him)); assert.ok(!open(w, him)); assert.ok(at[0] - from <= 10, `${at[0] - from} slots`);
});

/** 60 or 150 markets with $5,000 on each side, both of them a stranger's, whose prices jump by 4 % every 3 s, and ours with five traders */
async function jumps(n: number) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "60", LEAN_MAX_MARKETS: "300" } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, 130_000n * U), all = Array.from({ length: 5 }, () => { const x = w.sit(p, (100n * U * 2_165n) / 10_000n); assert.ok(w.fill(x, true, 100n * U).ok); return x; });
  const feeds = Array.from({ length: 12 }, (_, i) => { const x = w.feed(`E${i}`, U); x.idx = i; return x; }), m = Array.from({ length: n }, (_, i) => w.launch(feeds[i % 12])); await w.run(k, 900_000, () => m.every((x) => w.M(x.market).markPrice > 0n)); for (const x of m) w.trade(x.market, w.trader(600n * U), w.trader(600n * U), 5_000n * U);
  let up = false; const jump = () => { up = !up; for (const x of feeds) w.post(x, up ? (U * 104n) / 100n : U); w.later.push({ ms: w.ms + 3_000, f: jump }); }; jump(); for (let at = 10_000; at < 900_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { w.post(f, f.price); void w.tell(f.key); } }); await w.run(k, 60_000); gate(w, 60);
  return { w, k, f, l, all, m };
}
for (const n of [60, 150]) test(`A_JUMPS_${n} markets of a stranger that are always due, ours less than a hundredth of all: its price moves first, because there the buffer would pay`, T, async (c) => {
  const { w, k, f, l, all } = await jumps(n);
  const t0 = w.ms, had = w.M(l.market).buffer; w.post(f, (U * 70n) / 100n); void w.tell(f.key); await w.run(k, 600_000, () => !all.some((x) => open(w, x))); c.diagnostic(`closed after ${(w.ms - t0) / 1000} s, mark ${w.M(l.market).markPrice}`); assert.ok(!all.some((x) => open(w, x))); assert.equal(w.M(l.market).buffer, had); assert.ok(w.ms - t0 <= 110_000, `${w.ms - t0} ms`);
});
test("A_REST less than three quarters of the budget are left: the rounds take as long as it needs to fill up again, but not when a buffer would soon pay", T, async (c) => {
  const s = await stage(1, 1_000n, 60), { w, k } = s, rounds = async () => { const n = k.stats.rounds; await w.run(k, 60_000); return k.stats.rounds - n; }, set = (o: object, name: string, get: () => unknown) => Object.defineProperty(o, name, { get, set: () => {}, configurable: true });
  set(k.chain, "perRound", () => 4); const full = await rounds(); set(k.chain.bucket, "fill", () => 0.5); const rest = await rounds(); set(k, "falls", () => true); const falls = await rounds(); c.diagnostic(`rounds in a minute: ${full} with a full budget, ${rest} at half, ${falls} at half while a price falls`); assert.ok(rest <= 12 && rest >= 8, `${rest}`); assert.ok(falls >= 16, `${falls}`); assert.ok(full >= 16, `${full}`);
});
test("A_SENT more markets are due than a round can send: only those that were sent have had their turn", T, async () => {
  const { w, k } = await jumps(24), sys = k as any, send = sys.cranks.send.bind(sys.cranks), crank = sys.crank.bind(k), wrong: string[] = []; let left = 0; sys.cranks.send = (i: unknown[], slot: number) => send(i, slot, 1);
  sys.crank = async (items: { key: string }[], slot: number, most: number) => { sys.turn.clear(); const n = await crank(items, slot, most); for (const i of items) { const sent = sys.cranks.sentAt(i.key) !== null; if (!sent) left++; if (sent !== sys.turn.has(i.key)) wrong.push(i.key); } return n; };
  await w.run(k, 30_000); assert.ok(left > 0); assert.deepEqual(wrong, []);
});
test("A_EQUAL twenty markets where a buffer would pay the same or nearly so, and places for six in a round: the largest go first, and each of them has its turn within ten rounds", T, async () => {
  const { k } = await jumps(1), sys = k as any, keys = Array.from({ length: 20 }, (_, i) => `m${i}`), items = keys.map((key) => ({ key, group: "positions" })), first = new Map<string, number>(); sys.owed = () => new Map(keys.map((x, i) => [x, BigInt(1_000 - i)])); for (const x of keys) sys.served.set(x, sys.served.values().next().value); sys.turn.clear();
  for (let n = 1; n <= 10; n++) { sys.stats.rounds = n; const go = sys.move(items, false).slice(0, 6).map((x: { key: string }) => x.key); assert.ok(go.includes("m0") && go.includes("m1"), `${n}: ${go}`); for (const x of go) { sys.turn.set(x, n); if (!first.has(x)) first.set(x, n); } } assert.equal(first.size, 20, `${[...first]}`);
});
test("A_WAIT the same 60 markets, and no buffer would pay: ours has its turn soon, and every one of the others too", T, async (c) => {
  const { w, k, f, l, m } = await jumps(60), t0 = w.ms, was = m.map((x) => w.M(x.market).markPrice), moved = new Set<number>(); let ours = 0; w.post(f, (U * 97n) / 100n); void w.tell(f.key);
  const look = () => { m.forEach((x, i) => { if (w.M(x.market).markPrice !== was[i]) moved.add(i); }); if (!ours && w.M(l.market).markPrice < U) ours = w.ms - t0; w.later.push({ ms: w.ms + 1_000, f: look }); }; look(); await w.run(k, 200_000, () => ours > 0 && moved.size === 60);
  c.diagnostic(`ours after ${ours / 1000} s, ${moved.size} of the others after ${(w.ms - t0) / 1000} s`); assert.ok(ours > 0 && ours <= 60_000, `${ours} ms`); assert.equal(moved.size, 60); assert.ok(w.ms - t0 <= 60_000, `${w.ms - t0} ms for all`);
});

test("A_CRUMBS with little of the budget left the prices of tiny markets still move, one transaction in a while", T, async () => {
  const { w, k, m } = await jumps(6), mine = k as any, items = m.map((x) => ({ key: x.market.toBase58(), group: "positions" })), moved = () => mine.move(items, false).length; mine.tiny = () => () => true; mine.owed = () => new Map(); assert.equal(moved(), 6, "enough budget");
  Object.defineProperty(k.chain.bucket, "fill", { get: () => 0.1 }); w.pass(60_000); assert.equal(moved(), 6, "the first one"); assert.equal(moved(), 0); w.pass(60_000); assert.equal(moved(), 6);
});

/** a list of seats that is exactly on the line: below it at the mark, above it at the feed's price, and the gap is too small for a crank */
test("A_EDGE 56 seats below the line at the mark and above it at the feed, less than a crank away: op 22 is not sent for them for ever", T, async (c) => {
  const s = await stage(0, 0n, 60), { w, k, f, l, to } = s, all = Array.from({ length: 56 }, () => s.sit(100n)); await w.run(k, 40_000); const eq = (x: Seat, at: bigint) => { const m = w.M(l.market), q = w.P(x); return q.capital + q.totalLockedMm + core.unsettledPnl(m, q.legs[0]) - (m.markPrice - at) * 100n; };
  to(95n); await w.run(k, 60_000); for (const x of all) { const d = 11_260_000n - eq(x, 900_000n); if (d > 0n) w.deposit(x.pfl, d); } await w.run(k, 60_000); to(90n); await w.run(k, 100_000); let turned = 0n;
  w.post(f, 899_200n); w.later.push({ ms: w.ms + 4_000, f: () => { w.send([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]); turned = w.M(l.market).markPrice; w.post(f, 900_000n); } }); await w.run(k, 10_000, () => turned > 0n); const a = count(w, "risk_controller:22"), n = w.calls.length; await w.run(k, 600_000);
  c.diagnostic(`mark ${turned}: ${count(w, "risk_controller:22") - a} sent, ${w.calls.length - n} requests in 10 minutes`); assert.equal(turned, 899_200n); assert.ok(all.every((x) => open(w, x))); assert.ok(count(w, "risk_controller:22") - a <= 10); assert.ok(w.calls.length - n <= 400);
});

test("A_BAD 40 seats that op 22 is refused for, each with more at stake: they use half of a round at most", T, async (c) => {
  const s = await stage(0, 0n, 60), { w, k } = s, bad = new Set(Array.from({ length: 40 }, () => s.sit(200n).pfl.toBase58())), all = Array.from({ length: 20 }, () => s.sit(90n)); let no = 0; await w.run(k, 90_000);
  w.fault = (m, a) => { if (m !== "sendTransaction" || !has(a[0], w.ids.risk_controller, 22) || !Transaction.from(a[0]).instructions.some((x) => x.keys.some((y) => bad.has(y.pubkey.toBase58())))) return undefined; no++; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x411"), { logs: [] }); };
  s.to(70n); const t0 = w.ms; await w.run(k, 600_000, () => !all.some((x) => open(w, x))); c.diagnostic(`closed after ${(w.ms - t0) / 1000} s, ${no} refused`); assert.ok(!all.some((x) => open(w, x))); assert.ok(no >= 20); assert.ok(w.ms - t0 <= 125_000, `${w.ms - t0} ms`);
});

test("A_AGAIN one seat that op 22 is refused for twice, alone: he is asked for in each of the next rounds, and closed in the third", T, async (c) => {
  const s = await stage(1, 1_000n), { w, k, all: [him] } = s, at: number[] = []; w.fault = (m, a) => { if (m !== "sendTransaction" || !has(a[0], w.ids.risk_controller, 22)) return undefined; at.push(w.slot); if (at.length > 2) return undefined; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x411"), { logs: [] }); };
  s.to(70n); await w.run(k, 300_000, () => !open(w, him)); c.diagnostic(`asked in slots ${at.map((x) => x - at[0]).join(" ")}`); assert.ok(!open(w, him)); assert.equal(at.length, 3); assert.ok(at[2] - at[0] <= 10, `${at[2] - at[0]} slots`); assert.equal(w.M(s.l.market).buffer, s.had);
});

test("A_HALF 240 seats that op 22 is refused for, each with more at stake than the ten good ones who come later: these are closed at once", T, async (c) => {
  const s = await stage(0, 0n, 600), { w, k, l } = s, bad = new Set(Array.from({ length: 240 }, () => s.sit(40n).pfl.toBase58())), all = Array.from({ length: 10 }, () => s.sit(9n, true, 2_600n)); let no = 0, at = 0; await w.run(k, 60_000);
  w.fault = (m, a) => { if (m !== "sendTransaction" || !has(a[0], w.ids.risk_controller, 22) || !Transaction.from(a[0]).instructions.some((x) => x.keys.some((y) => bad.has(y.pubkey.toBase58())))) return undefined; no++; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x411"), { logs: [] }); };
  const line = () => { const p = w.P(all[0]), m = w.M(l.market), x = p.legs[0]; if (!x) return 1; const pnl = (x.rawBasis * (m.markPrice - U)) / U, value = (x.rawBasis * m.markPrice) / U; return Number(p.capital + p.totalLockedMm + pnl) / Number(value); };
  s.to(80n); await w.run(k, 300_000, () => { if (!at && line() < 0.125) at = w.ms; return !all.some((x) => open(w, x)); }); c.diagnostic(`${no} refused; closed ${(w.ms - at) / 1000} s after they passed the line`); assert.ok(at); assert.ok(!all.some((x) => open(w, x))); assert.ok(no >= 100, `${no}`); assert.ok(w.ms - at <= 2_000, `${w.ms - at} ms`);
});

// ---- lists with holes (measured on devnet, 25 Dec: 4 of 95 accounts missing in 4 of 10 answers, the same bank, no error)
/** `cut` = who is left out of the list with this number (portfolios only) */
const holes = (w: SeatWorld, cut: (n: number, all: string[]) => readonly string[]) => { const o = { lists: 0 }; w.list = (rows) => { if (!rows.length || !rows[0].account.owner.equals(w.ids.percolator)) return rows; const no = new Set(cut(o.lists++, rows.map((x) => x.pubkey.toBase58()))); return rows.filter((x) => !no.has(x.pubkey.toBase58())); }; return o; };

test("A_LIST no list ever shows four of the traders again, and other four are missing each time: all of them are closed in the fall, and the buffer pays nothing", T, async () => {
  const s = await stage(60, 150n), { w, k, all } = s, four = all.slice(0, 4).map((x) => x.pfl.toBase58()), o = holes(w, (n, l) => [...four, ...Array.from({ length: 4 }, (_, i) => l[(n * 7 + i * 13) % l.length])]);
  await w.run(k, 200_000); assert.ok(o.lists >= 3, `${o.lists} lists`); for (const x of all) assert.ok(k.book.rows.has(x.pfl.toBase58())); s.to(70n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.equal(w.M(s.l.market).buffer, s.had); assert.equal(count(w, "percolator:12"), 0);
});

test("A_NEW the first two lists after a trade do not show who opened: the market counts more than the book knows, and the next lists come soon", T, async (c) => {
  const s = await stage(3, 100n), { w, k } = s; await w.run(k, 70_000); let him = ""; const o = holes(w, (n) => (n < 2 ? [him] : [])), seat = s.sit(1_000n); him = seat.pfl.toBase58(); const from = w.ms; o.lists = 0; await w.run(k, 200_000, () => k.book.rows.has(him));
  c.diagnostic(`known after ${(w.ms - from) / 1000} s and ${o.lists} lists`); assert.ok(o.lists >= 3); assert.ok(w.ms - from <= 55_000, `${w.ms - from} ms`); assert.equal(k.book.gaps.length, 0);
});

test("A_DROPPED two of three price updates are lost on the way: the mark is not left standing for longer than a few seconds", T, async (c) => {
  const s = await stage(1, 5_000n), { w, k, all: [him] } = s, send = w.accept.bind(w); let n = 0; w.accept = (raw: Buffer) => (has(raw, w.ids.feed_relay, 3) && ++n % 3 ? `gone${n}` : send(raw)); s.to(95n); const from = w.ms; await w.run(k, 200_000, () => w.M(s.l.market).markPrice <= (U * 951n) / 1000n);
  c.diagnostic(`${n} sent, ${(w.ms - from) / 1000} s`); assert.ok(n >= 3, `${n}`); assert.ok(w.ms - from <= 75_000, `${w.ms - from} ms`); assert.ok(open(w, him));
});

for (const [perMin, told] of [[240, true], [600, true], [600, false]] as const) test(`A_SIXTY_${perMin}_${told} 60 markets, 20 of them with positions, all prices move 0.3 % together: every mark is there within 5 s`, T, async (c) => {
  const w = new SeatWorld(), feeds = Array.from({ length: 60 }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ told, env: { LEAN_RPC_PER_MIN: String(perMin) } }); await w.run(k, 5_000); const l = feeds.map((f) => w.launchUser(f)); await w.run(k, 200_000, () => l.every((x) => w.M(x.market).markPrice > 0n));
  assert.equal(k.cut, 0); for (const x of l.slice(0, 20)) { w.buffer(x.market, 5_000n * U); const p = w.pool(x, 130_000n * U), s = w.sit(p, 100n * U); assert.ok(w.fill(s, true, 400n * U).ok); } await w.run(k, 60_000);
  for (const up of [1_003n, 1_006n]) { while (w.slot % 50 < 8 || w.slot % 50 > 40) w.pass(400); const to = (U * up) / 1_000n; for (const f of feeds) { f.each = [to, null, null]; w.post(f, to); } w.pass(2_000); /* (the feed itself moves at most 0.067 % a slot from its last aggregate: with the second pusher five slots later it shows all of it) */
    const from = w.ms, sent = w.landed.length; for (const f of feeds) { f.each = [null, to, to]; w.post(f, to); f.each = undefined; if (told) void w.tell(f.key); } assert.equal(feeds.filter((f) => w.feedOf(f).limPrice !== to).length, 0); const late = () => l.filter((x) => { const m = w.M(x.market).markPrice; return m < to - 100n || m > to + 100n; }); await w.run(k, 20_000, () => !late().length); c.diagnostic(`${late().length} late after ${(w.ms - from) / 1000} s, ${w.landed.length - sent} transactions, bucket ${k.chain.bucket.fill.toFixed(2)}`); assert.ok(w.ms - from <= 5_000, `${w.ms - from} ms`); await w.run(k, 30_000); }
});

test("A_SAFE more seats than this keeper can close in time when all fall together: health says so before it happens", T, async () => {
  const s = await stage(40, 200n), { w, k } = s, says = () => k.health().reasons.filter((x) => x.startsWith("more seats than")); assert.equal(says().length, 0); assert.equal(k.health().code, 0, k.health().reasons.join());
  (k as any).o.cfg.perMin = 10; assert.equal(k.health().code, 2); assert.deepEqual(says().map((x) => x.split(".")[0]), ["more seats than this keeper can close in time when all fall together: 6 transactions, 5 with 10 requests a minute"]);
  const p = s.p; for (let i = 0; i < 30; i++) { const x = w.sit(p, 2n * U); assert.ok(w.fill(x, true, 5n * U).ok); } await w.run(k, 60_000); assert.match(says()[0]!, /: 6 transactions/, "dust does not count");
});

test("A_GONE a node says once, with a new bank, that a large seat does not exist, just before he passes his line: he is asked for again at once, not when his turn among 300 others comes", T, async (c) => {
  const s = await stage(1, 5_000n, 60), { w, k, l, all: [him] } = s; for (let i = 0; i < 300; i++) s.sit(10n); await w.run(k, 90_000); let said = 0;
  w.fault = (m, a) => { if (m !== "getMultipleAccounts" || said || w.M(l.market).markPrice > (U * 93n) / 100n || !a[0].some((x: PublicKey) => x.equals(him.pfl))) return undefined; said = w.ms; return { context: { slot: w.slot }, value: a[0].map((x: PublicKey) => (x.equals(him.pfl) ? null : w.get(x))) }; };
  s.to(60n); await w.run(k, 400_000, () => said > 0); const n = k.stats.rounds; await w.run(k, 60_000, () => !k.book.rows.get(him.pfl.toBase58())!.none); assert.ok(k.stats.rounds - n <= 2, `${k.stats.rounds - n} rounds`); await w.run(k, 400_000, () => !open(w, him)); c.diagnostic(`closed ${(w.ms - said) / 1000} s after that answer`); assert.ok(!open(w, him)); assert.equal(w.M(l.market).buffer, s.had);
});

test("A_DRAIN a buffer that loses 3 % and a wallet with nothing locked: health and the log say so, and the keeper does what it did before; an alarm that fails does not end a round", T, async () => {
  const s = await stage(2, 1_000n), { w, k, l, all: [him] } = s; assert.equal(k.health().code, 0, k.health().reasons.join()); const sent = k.closer.stats.sent, edit = (at: PublicKey, f: (d: Buffer) => void) => { const a = w.get(at)!, d = Buffer.from(a.data); f(d); w.set(at, d, a.owner, a.lamports); }, m = w.M(l.market);
  const at = Buffer.from(w.get(l.market)!.data).indexOf((() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(m.buffer); return b; })()); assert.ok(at > 0); edit(l.market, (d) => d.writeBigUInt64LE((m.buffer * 97n) / 100n, at)); assert.equal(w.M(l.market).buffer, (m.buffer * 97n) / 100n); await w.run(k, 10_000); const h = k.health(); assert.equal(h.code, 2); assert.ok(h.reasons.some((x) => x.startsWith("the loss buffer of ")), h.reasons.join()); assert.ok(w.lines.some((x) => x.includes("ALARM the loss buffer of ")));
  const key = him.pfl.toBase58(), put = k.book.put.bind(k.book); (k.book as any).put = (x: string, a: any, bank: number) => { const r = put(x, a, bank); if (x === key && r) for (const g of r.p.legs) (g as any).lockedMm = 0n; return r; }; await w.run(k, 90_000); assert.ok(k.health().reasons.some((x) => x.startsWith(`${key} has $`)), k.health().reasons.join()); assert.equal(k.closer.stats.sent, sent); assert.ok(open(w, him));
  (k as any).drains.look = () => { throw new Error("no"); }; const n = k.stats.rounds, bad = k.stats.failed; await w.run(k, 20_000); assert.ok(k.stats.rounds > n); assert.equal(k.stats.failed, bad);
});

test("A_SHORT a stranger launches 120 markets with terms by which a price is renewed every two minutes: that does not use up a budget of 60 requests a minute", T, async (c) => {
  const s = await stage(1, 5_000n, 60), { w, k, l, all: [him] } = s, e = w.feed("E0", U), more: Launched[] = []; e.idx = 0; for (let i = 0; i < 120; i++) { more.push(w.launch(e)); w.pass(400); if (i % 20 === 19) await w.run(k, 20_000); }
  await w.run(k, 400_000, () => more.every((x) => w.M(x.market).markPrice > 0n)); assert.ok(more.every((x) => w.M(x.market).markPrice > 0n)); await w.run(k, 60_000); let fill = 0; for (let i = 0; i < 60; i++) { await w.run(k, 2_000); fill += k.chain.bucket.fill / 60; }
  const no = gate(w, 60), at = w.ms; s.to(70n); await w.run(k, 400_000, () => !open(w, him)); c.diagnostic(`${(100 * fill).toFixed(0)} % of the budget was there on average; closed after ${(w.ms - at) / 1000} s, ${no()} refused, buffer paid $${Number(s.had - w.M(l.market).buffer) / 1e6}`); assert.ok(!open(w, him)); assert.equal(w.M(l.market).buffer, s.had); assert.ok(fill >= 0.6, `${fill}`);
});

test("A_IDLE 120 markets without a position: keeping their prices young does not use up a budget of 60 requests a minute, and somebody who falls is closed all the same", T, async (c) => {
  const s = await stage(1, 5_000n, 60), { w, k, f, l, all: [him] } = s, more: ReturnType<typeof w.launchUser>[] = [];
  for (let i = 0; i < 120; i++) { more.push(w.launchUser(f)); w.pass(400); if (i % 20 === 19) await w.run(k, 20_000); }
  await w.run(k, 400_000, () => more.every((x) => w.M(x.market).markPrice > 0n)); assert.ok(more.every((x) => w.M(x.market).markPrice > 0n)); await w.run(k, 60_000);
  const n = w.calls.length, sent = calls(w, "sendTransaction"), t0 = w.ms; let old = 0;
  await w.run(k, 180_000, () => { old = Math.max(old, ...more.map((x) => w.slot - Number(w.M(x.market).lastOracleSlot))); return false; }); const min = (w.ms - t0) / 60_000;
  c.diagnostic(`${Math.round((w.calls.length - n) / min)} requests a minute, ${Math.round((calls(w, "sendTransaction") - sent) / min)} transactions; budget left ${k.chain.bucket.fill.toFixed(2)}, oldest price ${old} slots of ${w.M(l.market).maxStaleness}`);
  assert.ok((w.calls.length - n) / min <= 60); assert.ok(k.chain.bucket.fill >= 0.75); assert.ok(old < Number(w.M(l.market).maxStaleness));
  const no = gate(w, 60), at = w.ms; s.to(70n); await w.run(k, 400_000, () => !open(w, him));
  c.diagnostic(`closed after ${(w.ms - at) / 1000} s, ${no()} refused, buffer paid $${Number(s.had - w.M(l.market).buffer) / 1e6}`); assert.ok(!open(w, him)); assert.equal(w.M(l.market).buffer, s.had);
});
