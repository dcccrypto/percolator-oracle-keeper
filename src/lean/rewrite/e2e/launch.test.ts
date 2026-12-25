/**
 * The keeper of the public launch (launch.ts) on the real programs: launched markets on our own price feed, every position against one pool, 5x, terms and caps of the launch.
 * PAID = a paid node (600 requests a minute), FREE = the shared gateway (60). A `gate` refuses everything above that, as the node does.
 */
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { PushWorld, missingPush } from "./pushworld.js";
import { FR, U, core, test, type Launched, type Trader } from "./world.js";
import { gate } from "./limits.js";
import { CLOSINGS } from "../launch.js";

const skip = missingPush, PAID = { LEAN_RPC_PER_MIN: "600" }, FREE = { LEAN_RPC_PER_MIN: "60" }, T = { skip, timeout: 600_000 };
const mark = (w: PushWorld, l: Launched) => w.M(l.market).markPrice, sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0), open = (w: PushWorld, l: Launched, t: Trader) => w.P(t).legs.some((x) => x.market.equals(l.market) && x.rawBasis > 0n);
const closings = (w: PushWorld) => w.landed.filter((x) => x.ok && x.ops.includes("percolator:12")), dollars = (x: bigint) => Number(x) / 1e6;
/** three pushers post every 10 s (POST_MS); `told`: the websocket says so at once */
const posts = (w: PushWorld, ms: number, told = false, every = Number(process.env.POST_MS ?? 10_000)) => { for (let at = every; at < ms; at += every) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) if (f.live) { w.post(f, f.price); if (told) void w.tell(f.key); } } }); };
/** launched markets with a price and a buffer, and `n` longs of `usd` each at nearly 5x against the pool of each */
async function stage(markets: number, n: number, usd: bigint, o: { env?: Record<string, string>; told?: boolean; buffer?: bigint } = {}) {
  const w = new PushWorld(), feeds = Array.from({ length: markets }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ env: o.env ?? PAID, told: o.told ?? true }); await w.run(k, 5_000); const l = feeds.map((f) => w.launchUser(f));
  await w.run(k, 60_000, () => l.every((x) => mark(w, x) > 0n)); const pools = l.map(() => w.trader(100_000n * U)), all = l.map((x, i) => { w.buffer(x.market, o.buffer ?? 5_000n * U); return Array.from({ length: n }, () => { const t = w.trader((usd * U * 21n) / 100n); w.trade(x.market, t, pools[i], usd * U); return t; }); }); await w.run(k, 40_000); return { w, k, feeds, l, pools, all };
}
/** a Pyth price, which (unlike ours) may jump as far as it likes from one post to the next */
const pyth = (w: PushWorld, name: string, price = U) => { const f = w.feed(name, price); f.idx = w.feeds.filter((x) => !("push" in x)).length - 1; return f; };
type Stage = Awaited<ReturnType<typeof stage>>;
const fall = (s: Stage, to: bigint, told = true) => { for (const f of s.feeds) { s.w.post(f, to); if (told) void s.w.tell(f.key); } posts(s.w, 900_000, told); };
const buffers = (s: Stage) => s.l.reduce((n, x) => n + s.w.M(x.market).buffer, 0n), paid = (s: Stage, had: bigint) => dollars(had - buffers(s));

test("L_ONE a trader who breaks is closed, and the buffer pays little for him; one who is fine is left alone", T, async (c) => {
  const s = await stage(1, 1, 1_000n), { w, k, l: [l] } = s, rich = w.trader(900n * U); w.trade(l.market, rich, s.pools[0], 1_000n * U); const had = buffers(s); fall(s, (U * 70n) / 100n); await w.run(k, 400_000, () => !open(w, l, s.all[0][0])); c.diagnostic(`the buffer paid $${paid(s, had)}`);
  assert.ok(!open(w, l, s.all[0][0])); assert.ok(open(w, l, rich)); assert.ok(paid(s, had) <= 10, `$${paid(s, had)}`); assert.equal(w.conserved(), 0n); await w.run(k, 20_000); assert.equal(k.stats.closed, 1); assert.equal(k.health().code, 0, k.health().reasons.join()); assert.equal(k.stats.failed, 0);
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
for (const [m, usd, perMin, most] of [[1, 1_000n, 60, 0.001], [3, 1_000n, 60, 0.003], [3, 200n, 60, 0.003], [1, 100n, 600, 0.002], [3, 200n, 600, 0.003]] as const) test(`L_CAPS_${m}_${usd}_${perMin} ${m} market(s) with $10,000 of longs each, $${usd} each, fall by 30 % together, and the node refuses everything above ${perMin} requests a minute`, T, async (c) => {
  const s = await stage(m, Number(10_000n / usd), usd, { env: { LEAN_RPC_PER_MIN: String(perMin) } }), { w, k } = s, no = gate(w, perMin), had = buffers(s), t0 = w.ms, c0 = w.calls.length; fall(s, (U * 70n) / 100n);
  await w.run(k, 900_000, () => s.l.every((x) => w.M(x.market).oiLong === 0n)); c.diagnostic(JSON.stringify({ seats: s.all.flat().length, seconds: (w.ms - t0) / 1000, transactions: closings(w).length, bufferPaid: paid(s, had), requestsAMinute: Math.round(((w.calls.length - c0) / (w.ms - t0)) * 60_000), refusedByNode: no() }));
  assert.ok(s.l.every((x) => w.M(x.market).oiLong === 0n && w.M(x.market).statusName === "Active")); assert.equal(w.conserved(), 0n); assert.ok(paid(s, had) <= most * 10_000 * m, `$${paid(s, had)}`);
});

test("L_PART parts of the read that fail again and again, and scans that fail, do not end the round: everybody the keeper knows is still closed", T, async () => {
  const s = await stage(3, 150, 40n), { w, k } = s; let n = 0, first = 0, lost = 0; const mine = (a: any[]) => a[0].some((x: any) => x.equals(w.keeperKey.publicKey)); w.fault = (m, a) => { if ((m === "getMultipleAccounts" && (mine(a) ? first++ % 5 === 0 : n++ % 2 && ++lost)) || m === "getProgramAccounts") throw new Error("503 Service Unavailable"); return undefined; };
  fall(s, (U * 70n) / 100n); await w.run(k, 600_000, () => s.l.every((x) => w.M(x.market).oiLong === 0n)); assert.ok(lost >= 4, `only ${lost} of ${n} parts failed`); assert.ok(s.l.every((x) => w.M(x.market).oiLong === 0n)); assert.equal(k.stats.failed, 0); assert.equal(w.conserved(), 0n);
});

test("L_LATE a part of the read that comes after its round is used in the next one, and nothing waits for it", T, async () => {
  const s = await stage(40, 2, 20n), { w, k } = s, all = s.all.flat(), mine = (a: any[]) => a[0].some((x: any) => x.equals(w.keeperKey.publicKey)); w.pass(60_000);
  s.l.forEach((l, i) => { w.post(s.feeds[i], (U * 88n) / 100n); w.must([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: s.feeds[i].key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]); }); await k.round(); w.pass(400);
  let late = 0; const at = w.slot, seen = () => all.filter((t) => k.book.rows.get(t.pfl.toBase58())!.slot === at).length;
  w.fault = (m, a) => { if (m !== "getMultipleAccounts" || mine(a)) return undefined; late++; const value = a[0].map((x: any) => w.get(x)), slot = w.slot; return new Promise((r) => setTimeout(() => r({ context: { slot }, value }), 2_500)); }; const t0 = performance.now(); await k.round(); assert.ok(performance.now() - t0 < 2_400, "it was waited for"); assert.ok(late > 0); const before = seen(); await new Promise((r) => setTimeout(r, 1_500));
  w.pass(400); w.fault = (m, a) => { if (m === "getMultipleAccounts" && !mine(a)) throw new Error("503"); return undefined; }; await k.round(); assert.ok(seen() > before, `${before}, then ${seen()}`); assert.equal(k.stats.failed, 0);
});

test("L_LOST two closings that the network drops are sent again without a pause", T, async (c) => {
  const s = await stage(1, 5, 1_000n), { w, k, l: [l] } = s, send = w.accept.bind(w); let lost = 0, from = 0;
  w.accept = (raw: Buffer) => { if (lost < 2 && Transaction.from(raw).instructions.some((x) => x.programId.equals(w.ids.percolator) && x.data[0] === 12)) { from ||= w.ms; return `lost${++lost}`; } return send(raw); };
  fall(s, (U * 70n) / 100n); await w.run(k, 400_000, () => w.M(l.market).oiLong === 0n); c.diagnostic(`closed ${(w.ms - from) / 1000} s after the first was lost`); assert.equal(lost, 2); assert.equal(w.M(l.market).oiLong, 0n); assert.ok(w.ms - from <= 14_000, `${w.ms - from} ms`); assert.equal(w.conserved(), 0n);
});

test("L_WAKE a price that is told ends the pause: the round that looks at the traders comes when the new mark shows", T, async () => {
  const s = await stage(1, 1, 100n), { w, k } = s; let woke = 0; k.wake = () => void woke++; w.post(s.feeds[0], (U * 97n) / 100n); w.pass(12_000); w.post(s.feeds[0], (U * 97n) / 100n); await w.tell(s.feeds[0].key); await new Promise((r) => setTimeout(r, 900)); assert.ok(k.stats.told > 0); assert.ok(woke > 0);
});

test("L_PACE a price that the feed only lets in step by step: once the mark is where the feed is, the loop waits for the next post at its normal pace", T, async () => {
  const s = await stage(1, 1, 100n), { w, k, l: [l] } = s; w.post(s.feeds[0], (U * 150n) / 100n); w.pass(10_000); w.post(s.feeds[0], (U * 150n) / 100n); let ms = 0; for (let i = 0; i < 6; i++) { ms = await k.round(); w.pass(2_000); } assert.ok(mark(w, l) > U); assert.ok(mark(w, l) < (U * 140n) / 100n, `${mark(w, l)}`); assert.ok(ms > 1_500, `the next round after ${ms} ms`);
});

test("L_HANG the second read of those who are to be closed does not answer: the closings go out all the same", T, async () => {
  const s = await stage(1, 150, 20n), { w, k, l: [l] } = s, mine = (a: any[]) => a[0].some((x: any) => x.equals(w.keeperKey.publicKey)); let hung = 0, longest = 0; w.fault = (m, a) => { if (m !== "getMultipleAccounts" || mine(a)) return undefined; hung++; return new Promise((r) => setTimeout(() => r({ context: { slot: w.slot }, value: a[0].map((x: any) => w.get(x)) }), 6_000)); };
  fall(s, (U * 70n) / 100n); const round = k.round.bind(k); k.round = async () => { const t = performance.now(), x = await round(); longest = Math.max(longest, performance.now() - t); return x; }; await w.run(k, 400_000, () => w.M(l.market).oiLong === 0n); assert.ok(hung > 0); assert.equal(w.M(l.market).oiLong, 0n); assert.ok(longest < 4_500, `a round took ${longest} ms`); assert.equal(w.conserved(), 0n);
});

test("L_EMPTY 30 markets without a position whose prices jump all the time do not use up what a market with positions needs", T, async (c) => {
  const s = await stage(1, 10, 1_000n, { env: FREE }), { w, k, l: [l] } = s, feeds = Array.from({ length: 30 }, (_, i) => pyth(w, `E${i}`)); await w.run(k, 60_000); const empty = feeds.map((f) => w.launch(f)); await w.run(k, 120_000, () => empty.every((x) => mark(w, x) > 0n)); assert.ok(empty.every((x) => mark(w, x) > 0n));
  const had = buffers(s), no = gate(w, 60), c0 = w.calls.length, t0 = w.ms; let up = false;
  const jump = () => { up = !up; for (const f of feeds) { w.post(f, up ? (U * 104n) / 100n : U); void w.tell(f.key); } w.later.push({ ms: w.ms + 3_000, f: jump }); }, post = () => { w.post(s.feeds[0], (U * 70n) / 100n); void w.tell(s.feeds[0].key); w.later.push({ ms: w.ms + 10_000, f: post }); }; jump(); post();
  await w.run(k, 400_000, () => w.M(l.market).oiLong === 0n); const rate = ((w.calls.length - c0) / (w.ms - t0)) * 60_000; c.diagnostic(`${Math.round(rate)} requests a minute, ${no()} refused by the node, closed after ${(w.ms - t0) / 1000} s, the buffer paid $${paid(s, had)}`);
  assert.equal(w.M(l.market).oiLong, 0n); assert.ok(paid(s, had) <= 50, `$${paid(s, had)}`); assert.ok(rate <= 90, `${rate} requests a minute`); assert.ok(no() <= 1, `${no()} refused by the node`); assert.equal(w.conserved(), 0n);
});

test("L_END a market that winds down: places are cleared, gains paid, and it is resolved and forgotten", T, async () => {
  const s = await stage(1, 6, 100n), { w, k, l: [l], all: [all] } = s; for (const f of s.feeds) { w.post(f, (U * 110n) / 100n); void w.tell(f.key); } await w.run(k, 120_000, () => mark(w, l) >= (U * 109n) / 100n); assert.ok(mark(w, l) >= (U * 109n) / 100n);
  // nobody posts any more: after its longest age the price is dead, and anybody may wind the market down
  for (let i = 0; i < 100 && w.M(l.market).statusName === "Active"; i++) { w.pass(60_000); w.send([core.startWindDown(w.ids.percolator, { market: l.market })]); } assert.equal(w.M(l.market).statusName, "WindDown"); assert.ok(k.served.has(l.market.toBase58()));
  await w.run(k, 1_200_000, () => !k.served.has(l.market.toBase58())); assert.equal(w.M(l.market).statusName, "Resolved"); for (const t of [...all, ...s.pools]) assert.equal(w.P(t).legs.length, 0); for (const t of all) assert.ok(w.P(t).capital > 30n * U, `${w.P(t).capital}: he had 21 and won 10`); assert.equal(w.conserved(), 0n); assert.equal(k.stats.failed, 0);
});

test("L_SILENT the pushers stop while a trader is broke: he waits, health says why, the loop does not run at its fastest for it, and he is closed when they come back", T, async () => {
  const s = await stage(1, 3, 100n), { w, k, l: [l], all: [all] } = s, f = s.feeds[0]; f.live = false; w.post(f, (U * 70n) / 100n); let on = true; const post = () => { if (!on) return; w.post(f, (U * 70n) / 100n); w.later.push({ ms: w.ms + 10_000, f: post }); }; post();
  // he breaks while no closing gets through; then the pushers go away until the mark itself is too old to close anybody at
  w.fault = (m, a) => { if (m === "sendTransaction" && Transaction.from(a[0]).instructions.some((x) => x.data[0] === 12)) throw new Error("fetch failed"); return undefined; }; await w.run(k, 400_000, () => mark(w, l) <= (U * 78n) / 100n); assert.ok(mark(w, l) <= (U * 78n) / 100n); on = false; w.pass(10_000); w.post(f, (U * 60n) / 100n); w.pass(400); w.post(f, (U * 60n) / 100n); for (let i = 0; i < 200; i++) w.pass(10_000); // (the last word of the pushers is a price where the mark never came)
  w.fault = () => undefined; const from = w.ms; await w.run(k, 60_000); const calls = sum(w.requests(w.ms - from)); assert.ok(calls <= 40, `${calls} requests a minute for a market whose pushers are silent`); assert.ok(open(w, l, all[0])); assert.match(k.health().reasons.join(), /price of .*(old|post)/); assert.match(k.health().reasons.join(), /3 broke for more than 30 s.*too old/); assert.equal(w.M(l.market).statusName, "Active", "our own market is never wound down");
  on = true; post(); await w.run(k, 400_000, () => !all.some((t) => open(w, l, t))); assert.ok(!all.some((t) => open(w, l, t))); assert.equal(w.conserved(), 0n); assert.equal(w.landed.filter((t) => !t.ok).length, 0);
});

test("L_SIZE more are broke than the node lets the keeper close at once: those with the most at stake go first", T, async () => {
  const s = await stage(1, 20, 20n, { env: FREE }), { w, k, l: [l] } = s, sit = (usd: bigint) => { const t = w.trader((usd * U * 21n) / 100n); w.trade(l.market, t, s.pools[0], usd * U); return t; }, large: Trader[] = []; for (let i = 0; i < 5; i++) { large.push(sit(1_000n)); await w.run(k, 30_000); for (let j = 0; j < 24; j++) sit(20n); await w.run(k, 30_000); } // (known to the keeper in this order)
  // everybody breaks while the keeper is away
  w.post(s.feeds[0], (U * 70n) / 100n); const crank = () => w.send([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: s.feeds[0].key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]); for (let i = 0; i < 400 && mark(w, l) > (U * 78n) / 100n; i++) { w.pass(2_000); if (i % 5 === 0) w.post(s.feeds[0], (U * 70n) / 100n); crank(); }
  gate(w, 60); await w.run(k, 200_000, () => w.M(l.market).oiLong === 0n); const first = closings(w)[0]; assert.ok(first); for (const t of large) assert.ok(first.keys.includes(t.pfl.toBase58()), "one of the largest was not in the first transaction"); assert.equal(w.M(l.market).oiLong, 0n); assert.equal(w.conserved(), 0n);
});

test("L_TOPUP many put money in just before they would be closed: they are read again before anything is sent, so no transaction is refused because of them", T, async () => {
  const s = await stage(1, 440, 20n), { w, k, l: [l], all: [all] } = s, saved = all.filter((_, i) => i % 5 === 0); let done = false; fall(s, (U * 70n) / 100n);
  await w.run(k, 400_000, () => { if (!done && mark(w, l) <= (U * 797n) / 1_000n) { done = true; for (const t of saved) w.deposit(t.pfl, 10n * U); } return done && !all.some((t) => !saved.includes(t) && open(w, l, t)); });
  assert.ok(done); assert.ok(saved.every((t) => open(w, l, t))); assert.ok(!all.some((t) => !saved.includes(t) && open(w, l, t))); assert.equal(k.closer.stats.refused, 0); assert.equal(w.conserved(), 0n);
});

test("L_PAUSE the guardian stops the relay of a market: whoever is broke there waits until it goes on, and health says so", T, async () => {
  const s = await stage(1, 2, 500n), { w, k, l: [l], all: [all] } = s, halt = (on: boolean) => w.must([FR.setHalt(w.ids.feed_relay, { cfg: l.relay, guardian: w.admin.publicKey, halt: on })]); fall(s, (U * 70n) / 100n); w.fault = (m, a) => { if (m === "sendTransaction" && Transaction.from(a[0]).instructions.some((i) => i.data[0] === 12)) throw new Error("fetch failed"); return undefined; };
  await w.run(k, 400_000, () => mark(w, l) <= (U * 78n) / 100n); halt(true); await w.run(k, 10_000); w.fault = () => undefined; await w.run(k, 60_000); assert.equal(closings(w).length, 0); assert.match(k.health().reasons.join(), /the guardian paused/); halt(false); await w.run(k, 60_000, () => !all.some((t) => open(w, l, t))); assert.ok(!all.some((t) => open(w, l, t))); assert.equal(w.conserved(), 0n);
});

test("L_FOREIGN a broke trader is not shielded by a dead market that is not of our launcher: that one is wound down in the same transaction, ours goes on", T, async () => {
  const s = await stage(1, 1, 2_000n), { w, k, l: [l], pools: [pool] } = s, P = w.ids.percolator, other = Keypair.generate(), oracle = w.owner;
  w.must(core.createMarketIxs(P, { dex: w.dex.publicKey, payer: w.admin.publicKey, market: other.publicKey, mint: w.mint, oracleAuth: oracle.publicKey, terms: { imBps: 1_000n, mmBps: 500n, liqFeeBps: 50n, tradeFeeBps: 0n, maxMoveBps: 10n, maxOi: 1_000_000n * U, maxStaleness: 200n, minMm: 1_000n, fundingCfg: 0n, maxFrontBps: 0n, rewardRecipient: w.admin.publicKey, insuranceAuth: null, bufferAuth: null, rentTo: w.admin.publicKey } }), [other]);
  const say = (p: bigint) => w.must([core.updateOracle(P, { market: other.publicKey, oracle: oracle.publicKey, price: p })], [oracle]); w.pass(800); say(100n * U); const t = w.trader(330n * U); w.trade(other.publicKey, t, pool, 10n * U); w.trade(l.market, t, pool, 1_000n * U); let p = 100n * U; for (let i = 0; i < 60; i++) { w.pass(800); p -= p / 1_000n; say(p); } // it falls by 6 %, then its owner goes away
  w.fault = (m, a) => { if (m === "sendTransaction") { const x = Transaction.from(a[0]).instructions.filter((i) => i.programId.equals(P)); if (x.length && x.every((i) => i.data[0] === 10)) throw new Error("fetch failed"); } return undefined; }; // (his losses are not booked one by one before)
  fall(s, (U * 60n) / 100n); await w.run(k, 900_000, () => !open(w, l, t)); assert.ok(!open(w, l, t), k.health().reasons.join()); assert.equal(w.M(l.market).statusName, "Active"); assert.equal(w.M(other.publicKey).statusName, "WindDown"); assert.equal(w.conserved(), 0n);
});

for (const bad of [false, true]) test(`L_SHARED_${bad} six broke traders with the same dead market in their way: it is wound down once, with the first of them, ${bad ? "also when the largest is refused every time" : "and nobody is refused for it"}`, T, async () => {
  const s = await stage(1, 1, 2_000n), { w, k, l: [l], pools: [pool] } = s, P = w.ids.percolator, other = Keypair.generate(), oracle = w.owner;
  w.must(core.createMarketIxs(P, { dex: w.dex.publicKey, payer: w.admin.publicKey, market: other.publicKey, mint: w.mint, oracleAuth: oracle.publicKey, terms: { imBps: 1_000n, mmBps: 500n, liqFeeBps: 50n, tradeFeeBps: 0n, maxMoveBps: 10n, maxOi: 1_000_000n * U, maxStaleness: 200n, minMm: 1_000n, fundingCfg: 0n, maxFrontBps: 0n, rewardRecipient: w.admin.publicKey, insuranceAuth: null, bufferAuth: null, rentTo: w.admin.publicKey } }), [other]);
  const say = (p: bigint) => w.must([core.updateOracle(P, { market: other.publicKey, oracle: oracle.publicKey, price: p })], [oracle]); w.pass(800); say(100n * U); const six = Array.from({ length: 6 }, (_, i) => { const t = w.trader((i || !bad ? 330n : 660n) * U); w.trade(other.publicKey, t, pool, 10n * U); w.trade(l.market, t, pool, (i || !bad ? 1_000n : 2_400n) * U); return t; }), rest = bad ? six.slice(1) : six, him = six[0].pfl.toBase58(); let p = 100n * U; for (let i = 0; i < 60; i++) { w.pass(800); p -= p / 1_000n; say(p); } // it falls by 6 %, then its owner goes away
  w.fault = (m, a) => { if (m === "sendTransaction") { const x = Transaction.from(a[0]).instructions.filter((i) => i.programId.equals(P)); if (x.length && x.every((i) => i.data[0] === 10)) throw new Error("fetch failed"); const at = Transaction.from(a[0]).instructions.findIndex((y) => y.programId.equals(P) && y.data[0] === 12 && y.keys.some((z) => z.pubkey.toBase58() === him)); if (bad && at >= 0) throw Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${at}: custom program error: 0x78`), { logs: [] }); } return undefined; }; // (his losses are not booked one by one before)
  fall(s, (U * 60n) / 100n); await w.run(k, 900_000, () => !rest.some((t) => open(w, l, t))); assert.ok(!rest.some((t) => open(w, l, t)), k.health().reasons.join()); assert.equal(w.M(other.publicKey).statusName, "WindDown"); assert.equal(w.M(l.market).statusName, "Active"); if (!bad) assert.equal(k.closer.stats.refused, 0); assert.equal(open(w, l, six[0]), bad); assert.equal(w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === "percolator:14").length, 0), 1); assert.equal(w.conserved(), 0n);
});

test("L_GAIN somebody's gain waits for the losses of others: these are booked, and he is paid", T, async () => {
  const s = await stage(1, 1, 100n), { w, k, l: [l] } = s, rich = w.trader(5_000n * U), won = w.trader(1_000n * U); w.trade(l.market, rich, won, 2_000n * U); for (const f of s.feeds) w.post(f, (U * 92n) / 100n); posts(w, 400_000); await w.run(k, 60_000, () => mark(w, l) <= (U * 921n) / 1_000n); await w.run(k, 80_000);
  const books = w.landed.filter((x) => x.ok && x.ops.length && x.ops.every((o) => o === "percolator:10")); assert.ok(books.some((x) => x.keys.includes(rich.pfl.toBase58()))); const was = w.P(won).capital + w.P(won).totalLockedMm;
  w.must([core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: won.pfl, markets: [l.market] })]); assert.ok(w.P(won).capital + w.P(won).totalLockedMm >= was + 150n * U, `${w.P(won).capital}`); assert.equal(w.conserved(), 0n);
});

test("L_DUTIES a side that is worth nothing is cleared so that people can open again; the pool's controller is cranked; fees are paid; nothing of it below the last SOL", T, async () => {
  const s = await stage(1, 30, 300n), { w, k, l: [l], pools: [pool] } = s, rc = w.controller(l, 10_000n * U, { lLaunch: 500n, lev: [500n, 500n, 500n] }); void rc; w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, 50_000_000); fall(s, (U * 70n) / 100n); await w.run(k, 2_000); const from = w.landed.length, done = (op: string) => w.landed.slice(from).filter((x) => x.ok && x.ops.includes(op)).length; await w.run(k, 400_000, () => w.M(l.market).oiLong === 0n && mark(w, l) <= (U * 701n) / 1_000n); await w.run(k, 60_000);
  assert.equal(w.M(l.market).oiLong, 0n, "closed also with little SOL"); assert.equal(done("percolator:13") + done("launcher:2") + done("risk_controller:3"), 0); assert.equal(k.health().code, 2); assert.ok(w.P(pool).legs.length > 0);
  w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, 5_000_000_000); await w.run(k, 60_000); assert.equal(done("percolator:13"), 1); assert.equal(w.P(pool).legs.length, 0); const t = w.trader(5_000n * U); w.trade(l.market, t, pool, 8_000n * U); await w.run(k, 700_000); assert.ok(done("launcher:2") >= 1, "fees"); assert.ok(w.landed.some((x) => x.ok && x.ops.some((o) => o.startsWith("risk_controller:"))), "controller"); assert.equal(w.landed.filter((x) => !x.ok).length, 0);
});

test("L_DRY without --live nothing is signed, and the log says what would be done", T, async () => {
  const w = new PushWorld(), f = w.pushFeed("T", U), k = w.launchKeeper({ live: false }); w.launchUser(f); await w.run(k, 60_000); assert.equal(w.signed.size, 0); assert.ok(w.lines.some((x) => /DRY would CRANK/.test(x))); assert.equal(k.health().mode, "dry");
});

/** a token account of our own */
const purse = (w: PushWorld) => { const k = Keypair.generate().publicKey, b = Buffer.alloc(165); w.mint.toBuffer().copy(b, 0); w.admin.publicKey.toBuffer().copy(b, 32); b[108] = 1; w.set(k, b, new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")); return k; };

test("L_CLOSED five who sold, took their money and closed their accounts, while no scan works: they do not keep a place among those who are to be closed", T, async () => {
  const s = await stage(1, 40, 50n), { w, k, l: [l], all: [all], pools: [pool] } = s, P = w.ids.percolator, five = Array.from({ length: 5 }, () => { const t = w.trader(210n * U); w.trade(l.market, t, pool, 1_000n * U); return t; }), rich = w.trader(2_000n * U); w.trade(l.market, rich, pool, 2_500n * U); await w.run(k, 40_000); w.fault = (m) => { if (m === "getProgramAccounts") throw new Error("503 Service Unavailable"); return undefined; }; fall(s, (U * 70n) / 100n); let left = false, at = 0;
  await w.run(k, 400_000, () => {
    if (!left && mark(w, l) <= (U * 805n) / 1_000n) { left = true; for (const t of five) { w.trade(l.market, pool, t, w.P(t).legs[0].rawBasis); w.must([core.withdrawCollateral(P, { dex: w.dex.publicKey, mint: w.mint, vault: w.vault, portfolio: t.pfl, owner: t.kp.publicKey, destToken: purse(w), amount: w.P(t).capital }), core.closeAccount(P, { portfolio: t.pfl, owner: t.kp.publicKey })], [t.kp]); } }
    if (!at && mark(w, l) <= (U * 79n) / 100n) at = w.ms; return !all.some((t) => open(w, l, t)); });
  assert.ok(left && at); assert.ok(!all.some((t) => open(w, l, t))); assert.ok(w.ms - at <= 5_000, `${w.ms - at} ms`); assert.ok(k.closer.stats.refused <= 5, `${k.closer.stats.refused}`); assert.equal(w.conserved(), 0n);
});

test("L_REFUSED the forty largest are refused every time, whatever the reason: they use half of a round at most, and all others are closed at once", T, async () => {
  const s = await stage(1, 60, 50n, { env: FREE }), { w, k, l: [l], all: [all], pools: [pool] } = s, forty = Array.from({ length: 40 }, () => { const t = w.trader(32n * U); w.trade(l.market, t, pool, 150n * U); return t; }), /* these go broke first */ more = all.forEach((t) => w.deposit(t.pfl, 3n * U)), bad = new Set(forty.map((t) => t.pfl.toBase58())); await w.run(k, 40_000); let refused = 0, at = 0;
  w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; const i = Transaction.from(a[0]).instructions.findIndex((x) => x.programId.equals(w.ids.percolator) && x.data[0] === 12 && x.keys.some((y) => bad.has(y.pubkey.toBase58()))); if (i >= 0) { refused++; throw Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${i}: custom program error: 0x74`), { logs: [] }); } return undefined; };
  void more; fall(s, (U * 60n) / 100n); await w.run(k, 600_000, () => { if (!at && mark(w, l) <= (U * 73n) / 100n) at = w.ms; return !all.some((t) => open(w, l, t)); }); assert.ok(at); assert.ok(!all.some((t) => open(w, l, t))); assert.ok(w.ms - at <= 15_000, `${w.ms - at} ms`); assert.ok(refused >= 20, `${refused} refused`); const n = refused; await w.run(k, 40_000); assert.ok(refused > n, "they are tried again"); assert.equal(k.health().code, 2); w.fault = () => undefined; await w.run(k, 200_000, () => !forty.some((t) => open(w, l, t))); assert.ok(!forty.some((t) => open(w, l, t))); assert.equal(w.conserved(), 0n);
});

test("L_WAVES a small node that refuses the closings gets two in a round, not all of them at once", T, async () => {
  const s = await stage(3, 50, 200n, { env: FREE }), { w, k } = s; let from = 0, now = 0, worst = 0; const round = k.round.bind(k); k.round = async () => { now = 0; const x = await round(); worst = Math.max(worst, now); return x; };
  w.fault = (m, a) => { if (m !== "sendTransaction" || !Transaction.from(a[0]).instructions.some((x) => x.programId.equals(w.ids.percolator) && x.data[0] === 12)) return undefined; from ||= w.ms; if (w.ms - from > 5_000) return undefined; now++; throw new Error("429 Too Many Requests"); };
  fall(s, (U * 70n) / 100n); await w.run(k, 400_000, () => s.l.every((x) => w.M(x.market).oiLong === 0n)); assert.ok(from); assert.equal(worst, 2); assert.ok(s.l.every((x) => w.M(x.market).oiLong === 0n)); assert.equal(w.conserved(), 0n);
});

test("L_OLDNODE a node that was restored from an old snapshot knows no market for more than two minutes: all are served again as soon as it is up to date", T, async () => {
  const s = await stage(1, 3, 100n), { w, k, all: [all], l: [l] } = s, mine = new Set([w.keeperKey.publicKey, w.launcherCfg.publicKey].map(String)), before = w.slot - 5_000; posts(w, 200_000);
  w.fault = (m, a) => { if (m === "getMultipleAccounts") return { context: { slot: before }, value: a[0].map((x: PublicKey) => (mine.has(String(x)) || String(x).startsWith("Sysvar") ? w.get(x) : null)) }; if (m === "getProgramAccounts") throw new Error("503"); return undefined; };
  await w.run(k, 135_000); w.fault = () => undefined; await w.run(k, 30_000); assert.equal(k.served.size, 1); fall(s, (U * 70n) / 100n); await w.run(k, 400_000, () => !all.some((t) => open(w, l, t))); assert.ok(!all.some((t) => open(w, l, t)));
});

test("L_BACK a node that is up to date does not know a market for more than two minutes: the next scan that has its record brings it back", T, async () => {
  const s = await stage(1, 1, 100n), { w, k, l: [l] } = s, gone = l.market.toBase58(); posts(w, 900_000); w.fault = (m, a) => (m === "getMultipleAccounts" ? { context: { slot: w.slot }, value: a[0].map((x: PublicKey) => (String(x) === gone ? null : w.get(x))) } : undefined);
  await w.run(k, 135_000); assert.equal(k.served.size, 0); w.fault = () => undefined; await w.run(k, 320_000, () => k.served.size === 1); assert.equal(k.served.size, 1);
});

test("L_SHIELD a broke trader is not shielded by a dead market of our launcher that is not served (its guardian is himself)", T, async () => {
  const s = await stage(1, 1, 100n), { w, k, l: [l], pools: [pool] } = s, P = w.ids, him = Keypair.generate(), bf = pyth(w, "B", 100n * U), b = w.launch(bf, { guardian: him.publicKey }), crank = () => w.send([FR.crank(P.feed_relay, { cfg: b.relay, market: b.market, source: bf.key, relayPda: FR.deriveRelayPda(P.feed_relay, b.relay)[0], percolator: P.percolator })]);
  w.pass(800); crank(); assert.ok(mark(w, b) > 0n); await w.run(k, 60_000); assert.ok(!k.served.has(b.market.toBase58())); assert.ok(k.registry.launches.has(b.market.toBase58())); crank(); const t = w.trader(330n * U); w.trade(b.market, t, pool, 10n * U); w.trade(l.market, t, pool, 1_000n * U); w.post(bf, 94n * U); for (let i = 0; i < 200 && mark(w, b) > 94_100_000n; i++) { w.pass(800); crank(); } bf.live = false; w.must([FR.setHalt(P.feed_relay, { cfg: b.relay, guardian: him.publicKey, halt: true })], [him]);
  w.fault = (m, a) => { if (m === "sendTransaction") { const x = Transaction.from(a[0]).instructions.filter((i) => i.programId.equals(P.percolator)); if (x.length && x.every((i) => i.data[0] === 10)) throw new Error("fetch failed"); } return undefined; }; // (his losses are not booked one by one before)
  await w.run(k, 60_000); w.pass(200_000); fall(s, (U * 60n) / 100n); let end = 0; await w.run(k, 900_000, () => { if (!end && w.M(b.market).statusName === "WindDown") end = w.slot; return !open(w, l, t); }); assert.ok(!open(w, l, t), k.health().reasons.join()); assert.ok(end - Number(w.M(b.market).lastOracleSlot) > 2 * 600, "it was wound down too soon"); assert.equal(w.M(l.market).statusName, "Active"); assert.equal(w.M(b.market).statusName, "WindDown"); assert.equal(w.conserved(), 0n);
});

test("L_WIDE 12 markets with $2 positions whose feed is not sure of its price: nothing is asked for them", T, async (c) => {
  const s = await stage(1, 1, 100n, { env: FREE }), { w, k } = s, f = pyth(w, "X", 100n * U), m = Array.from({ length: 12 }, () => w.launch(f)), two = [w.trader(1_000n * U), w.trader(1_000n * U), w.trader(1_000n * U), w.trader(1_000n * U)]; await w.run(k, 90_000, () => m.every((x) => mark(w, x) > 0n)); posts(w, 400_000);
  m.forEach((x, i) => { w.pass(400); w.send([FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator })]); w.trade(x.market, two[i % 2], two[2 + (i % 2)], (2n * U) / 100n); });
  f.live = false; const go = () => { w.post(f, 103n * U); const d = w.get(f.key)!.data; d.writeBigUInt64LE((f.price * 300n) / 10_000n, 81); w.set(f.key, d, w.pythOwner, 5_000_000); w.later.push({ ms: w.ms + 10_000, f: go }); }; go(); await w.run(k, 60_000); const from = w.ms, no = k.cranks.stats.refused; await w.run(k, 60_000); const calls = sum(w.requests(w.ms - from)); c.diagnostic(`${calls} requests in a quiet minute`); assert.equal(k.cranks.stats.refused, no); assert.ok(calls <= 40, `${calls}`); assert.match(k.health().reasons.join(), /not sure enough/);
});

test("L_DRIP a launch whose relay is never made does not keep the loop at its fastest", T, async (c) => {
  const s = await stage(1, 1, 100n), { w, k } = s; posts(w, 600_000); await w.run(k, 60_000); const x = w.launchIxs(s.feeds[0]); w.must(x.first, x.signers); await w.run(k, 25_000); const from = w.ms; await w.run(k, 60_000); const calls = sum(w.requests(w.ms - from)); c.diagnostic(`${calls} requests a minute`); assert.ok(calls <= 32, `${calls}`);
});

/** small numbers from a seed */
const dice = (seed: number) => { let x = seed * 2_654_435_761 + 1; return (n: number) => { x = (x ^ (x << 13)) >>> 0; x = (x ^ (x >>> 17)) >>> 0; x = (x ^ (x << 5)) >>> 0; return x % n; }; };
const SEEDS = (process.env.SEEDS ?? "1,2,3,4,5,6").split(",").map(Number);
for (const seed of SEEDS) test(`L_RANDOM_${seed} crowds, gifts, strangers' portfolios, 429s and lost transactions at random: whoever is broke is closed, by size, and no dollar is lost`, T, async (c) => {
  const d = dice(seed), markets = 1 + d(4), free = d(2) === 0, w = new PushWorld(), feeds = Array.from({ length: markets }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.launchKeeper({ env: free ? FREE : PAID, told: d(2) === 0 }); await w.run(k, 5_000); const l = feeds.map((f) => w.launchUser(f)); await w.run(k, 60_000, () => l.every((x) => mark(w, x) > 0n));
  const all: { t: Trader; l: Launched; usd: bigint }[] = []; for (const x of l) { const pool = w.trader(100_000n * U); w.buffer(x.market, 8_000n * U); let left = 10_000n; while (left >= 5n) { const usd = [5n, 10n, 50n, 200n, 1_000n, 3_000n][d(6)]; if (usd > left || all.length > 90 * markets) break; const t = w.trader((usd * U * BigInt(205 + d(150))) / 1_000n), long = d(5) > 0; w.trade(x.market, long ? t : pool, long ? pool : t, usd * U); all.push({ t, l: x, usd }); left -= usd; } }
  await w.run(k, 40_000); if (free && d(2)) gate(w, 60 + d(60)); const down = 55 + d(30); for (const f of feeds) w.post(f, (U * BigInt(down)) / 100n); posts(w, 2_000_000, true); let gifts = 0, lost = 0; const send = w.accept.bind(w);
  w.accept = (raw: Buffer) => { if (d(12) === 0) return `lost${++lost}`; const sig = send(raw); if (d(3) === 0) { const x = all[d(all.length)]; if (w.P(x.t).legs.length) { gifts++; w.deposit(x.t.pfl, BigInt(1 + d(4_000_000))); } } return sig; };
  const had = l.reduce((n, x) => n + w.M(x.market).buffer, 0n), debt = (x: { t: Trader }) => { const p = w.P(x.t), r = core.simulateRefresh(p, new Map(l.map((m) => [m.market.toBase58(), w.M(m.market)])), BigInt(w.slot)); return !r.ok && r.code === 107; };
  // the longest that anybody stays broke, in rounds of the same length whoever he is
  const since = new Map<Trader, number>(); let worst = 0; await w.run(k, 700_000, () => { for (const x of all) if (w.P(x.t).legs.length && debt(x)) { const a = since.get(x.t) ?? w.ms; since.set(x.t, a); worst = Math.max(worst, w.ms - a); } else since.delete(x.t); return l.every((x) => mark(w, x) <= (U * BigInt(down)) / 100n + 1_000n) && !all.some((x) => w.P(x.t).legs.length && debt(x)); });
  c.diagnostic(JSON.stringify({ markets, node: free ? "free" : "paid", seats: all.length, down, gifts, lost, longestBroke: worst / 1000, bufferPaid: dollars(had - l.reduce((n, x) => n + w.M(x.market).buffer, 0n)), closed: closings(w).length })); assert.ok(!all.some((x) => w.P(x.t).legs.length && debt(x)), "somebody is still broke"); assert.equal(w.conserved(), 0n); const cost = dollars(had - l.reduce((n, x) => n + w.M(x.market).buffer, 0n)); assert.ok(cost <= 200 * markets, `the buffers paid $${cost}`); assert.ok(worst <= (free ? 60_000 : 25_000), `${worst} ms`);
});
