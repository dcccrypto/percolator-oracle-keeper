/** Findings of the audit of 25 Dec 2026 against the launch keeper, each as a case that failed before its fix. */
import assert from "node:assert/strict";
import bs58 from "bs58";
import { SystemProgram, Transaction, type PublicKey } from "@solana/web3.js";
import { missingPush } from "./pushworld.js";
import { SeatWorld, type Seat } from "./seatworld.js";
import { U, test } from "./world.js";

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
