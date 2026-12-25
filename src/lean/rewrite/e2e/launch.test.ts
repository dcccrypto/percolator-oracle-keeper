/**
 * The keeper of the public launch (launch.ts) on the real programs: launched markets on our own price feed, every position against one pool, 5x, terms and caps of the launch.
 * PAID = a paid node (600 requests a minute), FREE = the shared gateway (60). A `gate` refuses everything above that, as the node does.
 */
import assert from "node:assert/strict";
import { PushWorld, missingPush } from "./pushworld.js";
import { U, core, test, type Launched, type Trader } from "./world.js";
import { gate } from "./limits.js";
import { CLOSINGS } from "../launch.js";

const skip = missingPush, PAID = { LEAN_RPC_PER_MIN: "600" }, FREE = { LEAN_RPC_PER_MIN: "60" }, T = { skip, timeout: 600_000 };
const mark = (w: PushWorld, l: Launched) => w.M(l.market).markPrice, sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0), open = (w: PushWorld, l: Launched, t: Trader) => w.P(t).legs.some((x) => x.market.equals(l.market) && x.rawBasis > 0n);
const closings = (w: PushWorld) => w.landed.filter((x) => x.ok && x.ops.includes("percolator:12")), dollars = (x: bigint) => Number(x) / 1e6;
/** three pushers post every 10 s; `told`: the websocket says so at once */
const posts = (w: PushWorld, ms: number, told = false) => { for (let at = 10_000; at < ms; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) { w.post(f, f.price); if (told) void w.tell(f.key); } } }); };
/** launched markets with a price and a buffer, and `n` longs of `usd` each at nearly 5x against the pool of each */
async function stage(markets: number, n: number, usd: bigint, o: { env?: Record<string, string>; told?: boolean; buffer?: bigint } = {}) {
  const w = new PushWorld(), feeds = Array.from({ length: markets }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ env: o.env ?? PAID, told: o.told ?? true }); await w.run(k, 5_000); const l = feeds.map((f) => w.launchUser(f));
  await w.run(k, 60_000, () => l.every((x) => mark(w, x) > 0n)); const pools = l.map(() => w.trader(100_000n * U)), all = l.map((x, i) => { w.buffer(x.market, o.buffer ?? 5_000n * U); return Array.from({ length: n }, () => { const t = w.trader((usd * U * 21n) / 100n); w.trade(x.market, t, pools[i], usd * U); return t; }); }); await w.run(k, 40_000); return { w, k, feeds, l, pools, all };
}
type Stage = Awaited<ReturnType<typeof stage>>;
const fall = (s: Stage, to: bigint, told = true) => { for (const f of s.feeds) { s.w.post(f, to); if (told) void s.w.tell(f.key); } posts(s.w, 900_000, told); };
const buffers = (s: Stage) => s.l.reduce((n, x) => n + s.w.M(x.market).buffer, 0n), paid = (s: Stage, had: bigint) => dollars(had - buffers(s));

test("L_ONE a trader who breaks is closed, and the buffer pays little for him; one who is fine is left alone", T, async (c) => {
  const s = await stage(1, 1, 1_000n), { w, k, l: [l] } = s, rich = w.trader(900n * U); w.trade(l.market, rich, s.pools[0], 1_000n * U); const had = buffers(s); fall(s, (U * 70n) / 100n); await w.run(k, 400_000, () => !open(w, l, s.all[0][0])); c.diagnostic(`the buffer paid $${paid(s, had)}`);
  assert.ok(!open(w, l, s.all[0][0])); assert.ok(open(w, l, rich)); assert.ok(paid(s, had) <= 10, `$${paid(s, had)}`); assert.equal(w.conserved(), 0n); await w.run(k, 20_000); assert.equal(k.health().code, 0, k.health().reasons.join()); assert.equal(k.stats.failed, 0);
});

test(`L_FULL ${2 * CLOSINGS} break together: they are closed ${CLOSINGS} at a time`, T, async (c) => {
  const s = await stage(1, 2 * CLOSINGS, 100n), { w, k, l: [l] } = s; fall(s, (U * 70n) / 100n); await w.run(k, 400_000, () => w.M(l.market).oiLong === 0n); const x = closings(w); c.diagnostic(x.map((t) => `${t.ops.filter((o) => o === "percolator:12").length} in ${t.bytes} bytes, ${t.cu} units`).join("; "));
  assert.equal(w.M(l.market).oiLong, 0n); assert.ok(x.length <= 3, `${x.length} transactions`); assert.equal(w.landed.filter((t) => !t.ok).length, 0); assert.equal(w.conserved(), 0n);
});

test("L_SPOIL somebody who heals one broke seat of each closing, right before it lands, does not keep the others open", T, async (c) => {
  const s = await stage(1, 60, 100n), { w, k, l: [l], all: [all] } = s; let gifts = 0; const send = w.accept.bind(w); // he sees each closing on its way, for as long as his money lasts
  w.accept = (raw: Buffer) => {
    const sig = send(raw), hit = new Set(w.signed.get(sig)!.tx.instructions.filter((i) => i.programId.equals(w.ids.percolator) && i.data[0] === 12).flatMap((i) => i.keys.map((a) => a.pubkey.toBase58()))), t = all.find((x) => hit.has(x.pfl.toBase58())); if (t && gifts < 40) { gifts++; w.deposit(t.pfl, 5n * U); } return sig;
  };
  fall(s, (U * 70n) / 100n); let first = 0; await w.run(k, 600_000, () => { if (!first && gifts) first = w.ms; return w.M(l.market).oiLong === 0n; }); const waited = w.ms - first; c.diagnostic(`${gifts} gifts of $5; all closed ${waited / 1000} s after the first; ${w.landed.filter((t) => !t.ok).length} transactions failed`);
  assert.ok(gifts >= 10); assert.equal(w.M(l.market).oiLong, 0n); assert.ok(waited <= 200_000, `${waited} ms`); assert.equal(w.conserved(), 0n);
});

for (const [name, env, n, most, pace] of [["PAID", PAID, 40, 15_000, 660], ["FREE", FREE, 30, 60_000, 110]] as const) test(`L_MANY ${name} a burst of ${n} launches: each has its price within ${most / 1000} s without a list or a restart, and they stay inside the budget`, T, async (c) => {
  const w = new PushWorld(), feeds = Array.from({ length: n }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ env }); await w.run(k, 10_000); const all = feeds.map((f) => w.launchUser(f)); posts(w, 400_000);
  const first = await w.run(k, most, () => all.every((l) => mark(w, l) > 0n)); assert.ok(all.every((l) => mark(w, l) > 0n), `${all.filter((l) => mark(w, l) > 0n).length} of ${n} have a price`); assert.equal(k.cut, 0);
  await w.run(k, 60_000); const from = w.ms; await w.run(k, 60_000); const calls = sum(w.requests(w.ms - from)); for (const f of feeds) w.post(f, (U * 103n) / 100n);
  const near = () => all.every((l) => mark(w, l) * 1000n >= U * 1028n), follow = await w.run(k, 60_000, near); c.diagnostic(`${n} markets: all priced after ${first / 1000} s; ${calls} requests in a quiet minute; 3 % followed after ${follow / 1000} s`);
  assert.ok(near(), "a price that moved is followed"); assert.ok(calls <= pace, `${calls} requests a minute`); assert.equal(k.stats.failed, 0);
});

// markets, dollars each, requests a minute, most that the buffers may pay (share of the longs)
for (const [m, usd, perMin, most] of [[1, 1_000n, 60, 0.001], [3, 1_000n, 60, 0.01], [3, 200n, 60, 0.02], [1, 100n, 600, 0.002], [3, 200n, 600, 0.003]] as const) test(`L_CAPS_${m}_${usd}_${perMin} ${m} market(s) with $10,000 of longs each, $${usd} each, fall by 30 % together, and the node refuses everything above ${perMin} requests a minute`, T, async (c) => {
  const s = await stage(m, Number(10_000n / usd), usd, { env: { LEAN_RPC_PER_MIN: String(perMin) } }), { w, k } = s, no = gate(w, perMin), had = buffers(s), t0 = w.ms, c0 = w.calls.length; fall(s, (U * 70n) / 100n);
  await w.run(k, 900_000, () => s.l.every((x) => w.M(x.market).oiLong === 0n)); c.diagnostic(JSON.stringify({ seats: s.all.flat().length, seconds: (w.ms - t0) / 1000, transactions: closings(w).length, bufferPaid: paid(s, had), requestsAMinute: Math.round(((w.calls.length - c0) / (w.ms - t0)) * 60_000), refusedByNode: no() }));
  assert.ok(s.l.every((x) => w.M(x.market).oiLong === 0n && w.M(x.market).statusName === "Active")); assert.equal(w.conserved(), 0n); assert.ok(paid(s, had) <= most * 10_000 * m, `$${paid(s, had)}`);
});

test("L_PART parts of the read that fail again and again, and scans that fail, do not end the round: everybody the keeper knows is still closed", T, async () => {
  const s = await stage(3, 60, 100n), { w, k } = s; let n = 0; w.fault = (m, a) => { if ((m === "getMultipleAccounts" && !a[0].some((x: any) => x.equals(w.keeperKey.publicKey)) && n++ % 2) || m === "getProgramAccounts") throw new Error("503 Service Unavailable"); return undefined; };
  fall(s, (U * 70n) / 100n); await w.run(k, 600_000, () => s.l.every((x) => w.M(x.market).oiLong === 0n)); assert.ok(n > 5); assert.ok(s.l.every((x) => w.M(x.market).oiLong === 0n)); assert.equal(k.stats.failed, 0); assert.equal(w.conserved(), 0n);
});
void core;
