/**
 * What the public review of 25 Dec 2026 asked for. A crowd of markets without a pool hides no pool; health tells what is due and not done on chain, whatever the reason; transactions that get lost are offered at more;
 * op 23 goes before op 22; the record of a portfolio that is gone is cut; shorts under all margins of a creator; winners that are closed are not marked again.
 */
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { parseFeed } from "../vendor/companions/pushfeed.js";
import { deriveTakerRec, parseTakerRec } from "../vendor/companions/risk.js";
import { missingPush, USER_TERMS, type PushFeed } from "./pushworld.js";
import { LaunchKeeper } from "../launch.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { FR, U, core, test, type Launched } from "./world.js";

const T = { skip: missingPush, timeout: 900_000 }, open = (w: SeatWorld, s: Seat) => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n), usd = (x: bigint) => Number(x) / 1e6;
const money = (w: SeatWorld, s: { pfl: any }) => { const p = w.P(s as any); return usd(p.capital + p.totalLockedMm + p.legs.reduce((n, l) => n + l.posPnl + core.unsettledPnl(w.M(l.market), l), 0n)); };
const count = (w: SeatWorld, op: string) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === op).length, 0), size = (w: SeatWorld, s: Seat) => usd(w.P(s).legs.reduce((n, l) => n + l.rawBasis, 0n));
const seat = (w: SeatWorld, p: Pool, x: bigint, bps: bigint, buys = true) => { const s = w.sit(p, (x * U * bps) / 10_000n), r = w.fill(s, buys, x * U); assert.ok(r.ok, `fill ${r.code}`); return s; }, tell = (w: SeatWorld, f: PushFeed, price: bigint) => { w.post(f, price); void w.tell(f.key); };
const has = (w: SeatWorld, tx: Transaction, op: number) => tx.instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === op), fee = (tx: Transaction) => tx.instructions.filter((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 3).map((i) => Number(i.data.readBigUInt64LE(1)))[0] ?? 0;
/** one market, a pool of `pool` dollars, longs of `usd` with `bps` of margin; the pushers post every 10 s */
async function stage(sizes: bigint[], bps: bigint, pool = 130_000n, perMin = 1_500) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: String(perMin) } }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, pool * U), all = sizes.map((x) => seat(w, p, x, bps));
  for (let at = 10_000; at < 4_000_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { tell(w, f, f.price); } }); await w.run(k, 40_000); return { w, f, k, l, p, all, had: w.M(l.market).buffer };
}
type Health = ReturnType<Awaited<ReturnType<typeof stage>>["k"]["health"]>;

// ---- 1: a crowd of markets without a pool
for (const [M, calm] of [[0, false], [60, false], [200, false], [800, false], [800, true], [2_000, false], [2_000, true]] as [number, boolean][]) test(`R_BLIND_${M}${calm ? "_CALM" : ""} a stranger has ${M} markets without a pool: a pool that is made later is known in the next rounds${calm ? "" : ", and its traders are closed in time while the price falls by 30 %"}`, T, async (c) => {
  const w = new SeatWorld(), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "1500", LEAN_MAX_MARKETS: "2000" } }), junk = w.feed("J", U); junk.idx = 0; await w.run(k, 5_000); for (let i = 0; i < M; i++) { w.launch(junk); if (i % 20 === 19) w.pass(400); }
  if (M) await w.run(k, 1_200_000, () => k.served.size >= M && [...k.served.keys()].filter((x) => (k.markets.get(x)?.markPrice ?? 0n) > 0n).length >= M); await w.run(k, 60_000); const calls = k.chain.perMinute;
  const f = w.pushFeed("V", U), l = w.launchUser(f), key = l.market.toBase58(); await w.run(k, 120_000, () => w.M(l.market).markPrice > 0n); await w.run(k, 700_000 * Number(calm)); /* (a market that is not new any more: its pool comes late) */ const t0 = w.slot; w.buffer(l.market, 5_000n * U); const p = w.pool(l, 130_000n * U), all = Array.from({ length: 10 }, () => seat(w, p, 1_000n, 2_165n));
  const post = () => { tell(w, f, f.price); w.later.push({ ms: w.ms + 10_000, f: post }); }; post(); if (!calm) tell(w, f, (U * 70n) / 100n); let known = 0; const had = w.M(l.market).buffer; await w.run(k, 400_000, () => { if (!known && k.controllers.rcs.get(key)?.lp) known = w.slot; return calm ? known > 0 : !all.some((x) => open(w, x)); });
  const paid = usd(had - w.M(l.market).buffer); c.diagnostic(`${k.served.size} markets served with ${calls} requests a minute; the pool was known after ${known - t0} slots, all closed after ${w.slot - t0}; the buffer paid $${paid}`); assert.ok(known && known - t0 <= (calm ? 150 : 40), `${known - t0} slots`); assert.equal(paid, 0); if (!calm) { assert.ok(!all.some((x) => open(w, x))); assert.equal(count(w, "percolator:12"), 0); } assert.ok(calls <= 400, `${calls}`);
});

test("R_COST 800 markets without a pool cost two requests in a round, not sixteen, and the market that has a pool is in every one", T, async (c) => {
  const w = new SeatWorld(), k = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "1500", LEAN_MAX_MARKETS: "2000" } }), junk = w.feed("J", U); junk.idx = 0; await w.run(k, 5_000); for (let i = 0; i < 800; i++) { w.launch(junk); if (i % 20 === 19) w.pass(400); } await w.run(k, 600_000, () => k.served.size >= 800 && k.markets.size >= 800); await w.run(k, 200_000);
  const f = w.pushFeed("V", U), l = w.launchUser(f), key = l.market.toBase58(); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.pool(l, 60_000n * U); const t0 = w.ms; await w.run(k, 300_000, () => k.controllers.pools.has(key)); c.diagnostic(`the pool, without a position yet, was known after ${(w.ms - t0) / 1000} s`); assert.ok(k.controllers.pools.has(key)); const part = k.chain.part.bind(k.chain); let asked = 0, rounds = 0, seen = 0; const all = new Set<string>(), round = new Set<string>();
  (k.chain as any).part = (keys: any[]) => { asked += keys.length; for (const x of keys) { all.add(x.toBase58()); round.add(x.toBase58()); } return part(keys); }; await w.run(k, 200_000, () => { rounds++; if (round.has(key)) seen++; round.clear(); return false; }); const n = [...k.served.keys()].filter((x) => all.has(x)).length; c.diagnostic(`${(asked / rounds).toFixed(0)} accounts in a round; ${n} of ${k.served.size} markets were read in ${rounds} rounds`); assert.ok(asked / rounds <= 230, `${asked / rounds}`); assert.equal(seen, rounds); assert.equal(n, k.served.size, "and each of them has its turn");
});

// ---- 2: health tells what is due and not done
/** what happens to transactions, from the moment the price falls; the answer is how to end it */
const FAULTS: Record<string, (w: SeatWorld, hit: () => void) => void> = {
  "503": (w, hit) => { w.fault = (m) => { if (m === "sendTransaction") { hit(); throw new Error("503 Service Unavailable"); } return undefined; }; },
  "429": (w, hit) => { w.fault = (m) => { if (m === "sendTransaction") { hit(); throw new Error("429 Too Many Requests"); } return undefined; }; },
  LOST: (w, hit) => { let n = 0; w.accept = () => { hit(); return `gone${n++}`; }; },
  OP22: (w, hit) => { w.fault = (m, a) => { if (m === "sendTransaction" && has(w, Transaction.from(a[0]), 22)) { hit(); throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x3e7. "), { logs: [] }); } return undefined; }; },
};
for (const [kind, others] of [["503", false], ["429", false], ["LOST", false], ["OP22", false], ["503", true], ["LOST", true]] as [string, boolean][]) test(`R_HEALTH_${kind}${others ? "_CRANKED" : ""} ${others ? "somebody else moves the mark and " : ""}nothing of ours works (${kind}): code 2 within 15 s after the first thing is due, it names the work, and it ends with the fault`, T, async (c) => {
  const s = await stage(Array(10).fill(1_000n), 2_165n), { w, k, l, all, f } = s; assert.equal(k.health().code, 0, k.health().reasons.join()); let from = 0; const send = w.accept, late: number[] = []; let said: Health | null = null; FAULTS[kind](w, () => undefined);
  tell(w, f, (U * (kind === "OP22" ? 88n : 70n)) / 100n); /** the first moment at which the chain shows that something is due: the mark is 1 % behind the price that the relay would take, or the seats are below their line (12.5 % left of 20.5 at 5x: a mark of 0.9086) */ const due = () => { const m = Number(w.M(l.market).markPrice), lim = Number(parseFeed(w.get(f.key)!.data).limPrice); return m < 0.9086 * 1e6 || (!others && kind !== "OP22" && Math.abs(m - lim) >= m / 100); }; const crank = () => { if (!others) return; w.send([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]); w.later.push({ ms: w.ms + 4_000, f: crank }); }; crank();
  // health is asked in every slot, as whoever watches it would
  const watch = () => { if (!from && due()) from = w.ms; const h = k.health(); if (from && h.code === 2 && !said) { said = h; late.push(w.ms - from); } if (!late.length) w.later.push({ ms: w.ms + 400, f: watch }); }; watch(); await w.run(k, 400_000, () => said !== null); const h = said as Health | null; c.diagnostic(`code 2 after ${late[0]} ms: ${h?.reasons.slice(0, 3).join(" | ")}`);
  assert.ok(h, k.health().reasons.join()); assert.ok(late[0] <= 15_000, `${late[0]} ms`); assert.equal(h.code, 2); const kinds = new Set(h.undone.work.map((x) => x.what.split("/")[0])); assert.ok(kinds.has(kind === "OP22" || others ? "under" : "mark") || kinds.has("mark"), [...kinds].join()); assert.ok(h.undone.work.every((x) => x.market === l.market.toBase58() && x.slots >= 20)); if (kind === "503" || kind === "429") assert.match(h.reasons.join(), new RegExp(`nothing was taken for .*${kind}`));
  await w.run(k, 60_000); if (others) assert.ok(k.health().undone.work.some((x) => x.what.startsWith("under/")), "the seats below the line are named"); w.fault = () => undefined; w.accept = send; await w.run(k, 300_000, () => !all.some((x) => open(w, x)) || (kind === "OP22" && k.health().code === 0)); await w.run(k, 60_000); if (kind !== "OP22") assert.ok(!all.some((x) => open(w, x))); assert.deepEqual(k.health().undone, { code: 0, slots: 0, count: 0, work: [] });
});

test("R_HEALTH_OK the same fall with a node that works: everything that is due is done in time, and health never says otherwise; every urgent transaction offers a priority fee", T, async (c) => {
  const s = await stage(Array(20).fill(500n), 2_165n), { w, k, f, all } = s, codes = new Set<number>(); assert.equal(k.health().code, 0, k.health().reasons.join()); tell(w, f, (U * 70n) / 100n); const from = w.landed.length; await w.run(k, 400_000, () => { codes.add(k.health().undone.code); return !all.some((x) => open(w, x)); }); await w.run(k, 30_000, () => { codes.add(k.health().undone.code); return false; });
  assert.ok(!all.some((x) => open(w, x))); assert.deepEqual([...codes], [0]); assert.equal(k.health().fees.lost, 0); const mine = [...w.signed.values()].map((x) => x.tx).filter((t) => t.feePayer!.equals(k.chain.o.payer.publicKey)), urgent = mine.filter((t) => has(w, t, 22)); c.diagnostic(`${w.landed.length - from} transactions, ${urgent.length} with op 22`); assert.ok(urgent.length > 0); assert.ok(urgent.every((t) => fee(t) === k.chain.fees.first)); assert.equal(usd(s.had - w.M(s.l.market).buffer), 0);
});

test("R_HEALTH_SMALL work that is about next to nothing is told, but it is no reason to stop anything: anybody can have hundreds of tiny seats", T, async () => {
  const s = await stage([5n], 2_165n), { w, k, f } = s, big = seat(w, s.p, 1_000n, 9_000n); await w.run(k, 20_000); FAULTS.OP22(w, () => undefined); tell(w, f, 87n * U / 100n); await w.run(k, 120_000); assert.ok(open(w, big)); const h = k.health(); assert.equal(h.undone.code, 0); assert.equal(h.code, 1, h.reasons.join()); assert.match(h.reasons.join(), /NOT DONE for \d+ s: 1 below the line.*next to nothing is at stake/);
});

// ---- 3: transactions that do not land
/** LiteSVM has no blocks: here a transaction that writes the pool and offers less than `rival` never lands, as when somebody else fills what one account may use in a block and pays that much */
for (const rival of [0, 5_001, 60_000, 900_000, Infinity]) test(`R_FEE_${rival} somebody pays ${rival} micro-lamports a unit to keep everything that writes our pool out: ${rival === Infinity ? "nothing helps, and health says it" : "the offer climbs until it is taken, and the pool loses about what it loses without him"}`, T, async (c) => {
  const s = await stage([1_500n, 1_500n, 1_500n], 9_000n, 50_000n), { w, k, p, all, f } = s, had = money(w, p.lp), offers = new Set<number>(), send = w.accept.bind(w); let lost = 0, told = 0;
  w.accept = (raw: Buffer) => { const tx = Transaction.from(raw); if (!tx.instructions.some((i) => i.keys.some((x) => x.isWritable && x.pubkey.equals(p.cfg)))) return send(raw); if ([16, 21, 22, 23].some((op) => has(w, tx, op))) offers.add(fee(tx)); /* (the pool's own crank can wait, and offers nothing until something was lost) */ return fee(tx) >= rival ? send(raw) : `lost${lost++}`; };
  tell(w, f, 10n * U); let at = 0, h: Health | null = null; await w.run(k, 1_500_000, () => { if (!at && k.winners.over.size) at = w.slot; const x = k.health(); if (x.code === 2 && x.undone?.work.some((y) => y.what.startsWith("winner/")) && !h) { h = x; told = w.slot; } return !all.some((x) => open(w, x)) || w.M(s.l.market).markPrice >= (99n * U) / 10n || (rival === Infinity && w.slot - at > 400 && at > 0); });
  const kept = money(w, p.lp) / had, most = k.chain.fees.most; c.diagnostic(`the pool kept ${(100 * kept).toFixed(1)} % at a mark of ${usd(w.M(s.l.market).markPrice)}; ${lost} lost; closed ${w.slot - at} slots after the line; offers ${[...offers].sort((a, b) => a - b).join(" ")}`); assert.ok([...offers].every((x) => x > 0 && x <= most), [...offers].join());
  if (rival === Infinity) { assert.ok(offers.has(most)); const x = h as Health | null; assert.ok(x && x.code === 2); assert.ok(told - at <= 40, `${told - at} slots`); assert.match(k.health().reasons.join(), /transactions get lost: 1 market\(s\) with a higher priority fee/); assert.equal(k.health().fees.raised[0].fee, most); return; }
  assert.ok(!all.some((x) => open(w, x))); assert.ok(kept >= (rival > 100_000 ? 0.55 : 0.68), `${kept}`); if (!rival) assert.deepEqual([...offers], [k.chain.fees.first]);
});

test("R_FEE_NO_ANSWER the node does not say what became of transactions that landed: that is no loss, and the fee stays; it is asked again, and what it does not know then was lost", T, async (c) => {
  const s = await stage([500n], 9_000n), { w, k, l } = s, market = l.market.toBase58(), first = k.chain.fees.first, asks = () => w.calls.filter((x) => x.method === "getSignatureStatuses").length, sigs = w.landed.filter((x) => x.ok).slice(-1).map((x) => (x as any).sig as string).filter(Boolean); let down = true; w.fault = (m) => { if (down && m === "getSignatureStatuses") throw new Error("503 Service Unavailable"); return undefined; };
  k.chain.unsure.set("nobody knows it", { market, slot: w.slot }); for (const x of sigs) k.chain.unsure.set(x, { market, slot: w.slot }); const n = asks(); await w.run(k, 20_000); assert.ok(asks() > n); assert.equal(k.chain.fees.lost, 0); assert.equal(k.chain.fees.tip([market]), first); down = false; await w.run(k, 30_000, () => k.chain.fees.lost > 0); c.diagnostic(`${asks() - n} questions`); assert.equal(k.chain.fees.lost, 1); assert.equal(k.chain.fees.tip([market]), 4 * first); assert.equal(k.chain.unsure.size, 0);
  down = true; k.chain.unsure.set("nor this", { market, slot: w.slot }); await w.run(k, 90_000); assert.equal(k.chain.fees.lost, 1); assert.equal(k.chain.unsure.size, 0, "forgotten after 150 slots");
});

test("R_FEE22_WELL op 22 for him got lost, and then the price made him well again: that it was lost still counts", T, async () => {
  const s = await stage([500n], 9_000n), { w, k, l, all: [him] } = s, its = k as any, key = him.pfl.toBase58(), at = w.slot; assert.equal(k.chain.fees.lost, 0); its.asked.set(key, { slot: at - 2, n: 1, part: 0, sig: "nobody knows it" }); await w.run(k, 3_000, () => !its.asked.has(key)); assert.ok(!its.asked.has(key)); assert.equal(k.chain.unsure.size, 1); await k.round(); assert.ok(w.slot - at < 6, `${w.slot - at}`); assert.equal(k.chain.fees.lost, 0, "too early to ask"); await w.run(k, 20_000, () => k.chain.fees.lost > 0); assert.equal(k.chain.fees.lost, 1); assert.equal(k.chain.fees.tip([l.market.toBase58()]), 4 * k.chain.fees.first); assert.equal(k.chain.unsure.size, 0);
});

test("R_FEE22 the same for op 22: those below their line are closed at a higher offer before they are broke", T, async (c) => {
  const s = await stage(Array(10).fill(500n), 2_165n), { w, k, all, f } = s, send = w.accept.bind(w), offers = new Set<number>(); let lost = 0; w.accept = (raw: Buffer) => { const tx = Transaction.from(raw); if (!has(w, tx, 22)) return send(raw); offers.add(fee(tx)); return fee(tx) >= 60_000 ? send(raw) : `lost${lost++}`; };
  tell(w, f, (U * 70n) / 100n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); c.diagnostic(`${lost} lost, offers ${[...offers].join(" ")}, ${count(w, "percolator:12")} closed broke, the buffer paid $${usd(s.had - w.M(s.l.market).buffer)}`); assert.ok(!all.some((x) => open(w, x))); assert.ok(offers.has(80_000)); assert.equal(count(w, "percolator:12"), 0); assert.equal(usd(s.had - w.M(s.l.market).buffer), 0);
});

test("R_SHUT the program refuses op 22 for the whole pool for a moment (its price was too old): it is asked again after 3 s, not after a long pause", T, async (c) => {
  const s = await stage(Array(10).fill(500n), 2_165n), { w, k, all, f } = s; let no = 0, until = 0, at = 0; w.fault = (m, a) => { if (m === "sendTransaction" && has(w, Transaction.from(a[0]), 22)) { until ||= w.ms + 5_000; if (w.ms < until) { no++; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x6a. "), { logs: [] }); } at ||= w.ms; } return undefined; };
  tell(w, f, (U * 88n) / 100n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); c.diagnostic(`${no} refused, asked again ${at - until} ms after the program was well`); assert.ok(no >= 1); assert.ok(at - until <= 6_000, `${at - until}`); assert.ok(!all.some((x) => open(w, x))); assert.equal(count(w, "percolator:12"), 0);
});

test("R_LATE every second closing is answered after 2.9 s: the round does not wait for these answers, and nobody is sent for twice", T, async (c) => {
  const s = await stage(Array(28).fill(100n), 2_165n), { w, k, all, f } = s; let n = 0, late = 0, longest = 0; const asked = new Map<string, number>(); w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; const tx = Transaction.from(a[0]); if (!has(w, tx, 22)) return undefined; for (const x of all) if (tx.instructions.some((i) => i.keys.some((y) => y.pubkey.equals(x.pfl)))) asked.set(x.pfl.toBase58(), (asked.get(x.pfl.toBase58()) ?? 0) + 1); if (n++ % 2) return undefined; late++; const sig = w.accept(a[0]); return new Promise((r) => setTimeout(() => r(sig), 2_900)); };
  const round = k.round.bind(k); k.round = async () => { const t = performance.now(), x = await round(); longest = Math.max(longest, performance.now() - t); return x; }; tell(w, f, (U * 88n) / 100n); await w.run(k, 400_000, () => !all.some((x) => open(w, x))); await k.quiet(); c.diagnostic(`${late} of ${n} answers came late, the longest round took ${longest.toFixed(0)} ms`); assert.ok(late > 0); assert.ok(!all.some((x) => open(w, x))); assert.ok(longest < 2_500, `${longest} ms`); assert.ok([...asked.values()].every((x) => x === 1), [...asked.values()].join()); assert.equal(count(w, "percolator:12"), 0);
});

test("R_UNSEEN the node refused to read somebody again who was asked for: most likely he is closed, so he is asked for again only once he was read, or after 40 slots; before the read he is on the list of those to read (the bench's row with 2 requests a second shows what it is for)", T, async () => {
  const s = await stage([500n], 2_165n), { w, k, all: [him], f } = s, its = k as any, key = him.pfl.toBase58(), under = its.under; its.under = () => []; tell(w, f, (U * 88n) / 100n); await w.run(k, 90_000, () => its.trouble(BigInt(w.slot) + 1n, its.here()).length > 0); its.under = under; await k.round();
  const slot = w.slot, all = its.trouble(BigInt(slot) + 1n, its.here()), n = (sure: boolean) => under.call(k, all, slot, 10, sure).length, row = k.book.rows.get(key)!; assert.equal(all.length, 1); its.asked.clear(); assert.equal(n(true), 1, "he was never asked for");
  const ask = (ago: number, read: number) => { its.asked.set(key, { slot: slot - ago, n: 1, part: 0 }); row.slot = slot - read; }; ask(12, 12); assert.equal(n(false), 1, "to be read"); assert.equal(n(true), 0, "not read since"); ask(12, 1); assert.equal(n(true), 1, "read since, and still open"); ask(39, 39); assert.equal(n(true), 0); ask(40, 40); assert.equal(n(true), 1, "not for ever");
});

// ---- the programs' review: op 23 before op 22; records
/** N longs of $9,500 and N shorts of $10,000 together in a pool of $50,000; nobody is closed while the price runs to 6.1 times: then the longs are worth more than the pool, and the shorts are below their line */
async function both(N = 5) {
  const s = await stage([], 0n, 50_000n), { w, k, l, p, f } = s, shorts = Array.from({ length: N }, () => { seat(w, p, BigInt(Math.floor(9_500 / N)), 20_000n); return seat(w, p, BigInt(Math.floor(10_000 / N)), 57_500n, false); }), its = k as any, was = [its.stop, its.under]; its.stop = async () => []; its.under = () => []; await w.run(k, 40_000); tell(w, f, (U * 61n) / 10n);
  await w.run(k, 1_500_000, () => w.M(l.market).markPrice >= (U * 605n) / 100n); const lines = shorts.filter((x) => open(w, x)).length; return { ...s, shorts, lines, go: () => { its.stop = was[0]; its.under = was[1]; its.winners.wideAt?.clear(); /* (the ten slots for op 23 begin now: nothing was sent before) */ } };
}
test("R_ORDER a side is worth more than the pool while the seats of the other side are below their line: seats are closed against each other first, and the pool does not take the place of those who are closed", T, async (c) => {
  const s = await both(), { w, k, l, p, shorts } = s; let holds = 0; assert.equal(s.lines, 5); s.go(); const from = w.landed.length; await w.run(k, 60_000, () => { const x = w.P(p.lp).legs.reduce((n, y) => n + usd(y.rawBasis), 0) * usd(w.M(l.market).markPrice); holds = Math.max(holds, x / money(w, p.lp)); return false; });
  const order = w.landed.slice(from).filter((x) => x.ok).flatMap((x) => x.ops).filter((o) => o === "risk_controller:23" || o === "risk_controller:22"); c.diagnostic(`${order.filter((o) => o.endsWith("23")).length} op 23, ${order.filter((o) => o.endsWith("22")).length} op 22, the first ${order[0]}; the pool held ${(100 * holds).toFixed(1)} % of its money at most; ${shorts.filter((x) => open(w, x)).length} shorts are left`); assert.equal(order[0], "risk_controller:23"); assert.ok(holds <= 0.56, `${holds}`); assert.equal(w.conserved(), 0n); assert.equal(w.M(l.market).statusName, "Active");
});

for (const N of [20, 80]) test(`R_ORDER_MANY_${N} the same with ${N} small seats on each side: op 22 waits as long as pairs are closed`, T, async (c) => {
  const s = await both(N), { w, k, l, p, shorts } = s; let holds = 0; assert.equal(s.lines, N); s.go(); await w.run(k, 60_000, () => { const x = w.P(p.lp).legs.reduce((n, y) => n + usd(y.rawBasis), 0) * usd(w.M(l.market).markPrice); holds = Math.max(holds, x / money(w, p.lp)); return false; });
  c.diagnostic(`${count(w, "risk_controller:23")} op 23, ${count(w, "risk_controller:22")} op 22; the pool held ${(100 * holds).toFixed(1)} % of its money at most; ${shorts.filter((x) => open(w, x)).length} shorts are left`); assert.ok(holds <= 0.56, `${holds}`); assert.ok(count(w, "risk_controller:22") > 0); assert.equal(w.conserved(), 0n); assert.equal(w.M(l.market).statusName, "Active");
});

test("R_ORDER_AGAIN somebody opens again and again what op 23 closes: op 22 waits for 60 slots, not for ever", T, async () => {
  const x = (await both()).k.winners as any, m = { oiLong: 1_000n, oiShort: 1_000n }, list = [{ x: { market: "a", priced: 1n << 60n }, m, two: 1n }], at = new Map([["a", [{ size: 1n }, { size: -1n }]]]), see = (slot: number, oi: bigint) => { m.oiLong = oi; x.wide23(list, at, slot); return x.first23("a", slot); }; x.wideAt.clear();
  assert.ok(see(100, 1_000n)); assert.ok(see(109, 1_000n)); assert.ok(!see(110, 1_000n), "no pair in ten slots"); assert.ok(see(111, 900n), "one was closed"); assert.ok(see(120, 880n)); assert.ok(see(125, 999n)); for (let i = 126; i < 160; i += 2) see(i, 999n - BigInt(i)); assert.ok(see(159, 700n)); assert.ok(!see(160, 500n), "60 slots in all"); assert.ok(!see(170, 300n)); list[0].two = 0n; assert.ok(!see(171, 300n)); list[0].two = 1n; assert.ok(see(172, 300n), "a new case");
});

test("R_ORDER_REFUSED no pair can be closed, whatever the reason: those below their line wait for 10 slots, not for ever", T, async (c) => {
  const s = await both(), { w, k, shorts } = s; w.fault = (m, a) => { if (m !== "sendTransaction" && m !== "simulateTransaction") return undefined; const t = a[0], tx = Buffer.isBuffer(t) ? Transaction.from(t) : null; if (!tx || !has(w, tx, 23)) return undefined; throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x41f"), { logs: [] }); };
  s.go(); const at = w.slot; await w.run(k, 60_000, () => count(w, "risk_controller:22") > 0); c.diagnostic(`op 22 after ${w.slot - at} slots, ${count(w, "risk_controller:23")} op 23`); assert.ok(count(w, "risk_controller:22") > 0); assert.ok(w.slot - at >= 10 && w.slot - at <= 40, `${w.slot - at}`); assert.equal(count(w, "risk_controller:23"), 0); assert.ok(shorts.length === 5);
});

test("R_RECORD a seat was closed and its account is gone: no list of accounts shows it, but its record says that it is open until op 6, and the pool's owner can not take his money: the keeper cuts it", T, async (c) => {
  const s = await stage([500n, 500n], 9_000n), { w, k, p, all: [him] } = s, at = deriveTakerRec(w.ids.risk_controller, p.cfg, him.pfl)[0], mag = () => parseTakerRec(w.get(at)!.data).mag; assert.ok(mag() > 0n); const rec = w.get(at)!, data = Buffer.from(rec.data);
  { const r = w.fill(him, false, 500n * U, true); assert.ok(r.ok, `${r.code}`); } w.set(at, data, rec.owner, rec.lamports); assert.ok(mag() > 0n); w.set(him.pfl, Buffer.alloc(0), Keypair.generate().publicKey, 0); const t0 = w.ms; await w.run(k, 100_000, () => !!k.book.rows.get(him.pfl.toBase58())?.none); assert.ok(k.book.rows.get(him.pfl.toBase58())?.none, "he is known to be gone"); k.controllers.scanResult([{ pubkey: at, data }], k.book); assert.equal((k.controllers as any).stale.length, 1, "what is remembered of him does not speak for his record"); await w.run(k, 700_000, () => mag() === 0n); c.diagnostic(`cut after ${(w.ms - t0) / 1000} s`); assert.equal(mag(), 0n); assert.ok(count(w, "risk_controller:6") >= 1); assert.equal(w.landed.filter((x) => !x.ok).length, 0);
});

// ---- 5: shorts, whatever margins the creator chose
for (const [im, mm] of [[2_000n, 1_000n], [4_000n, 2_000n], [5_000n, 2_500n], [8_000n, 4_000n], [5_000n, 1_000n], [9_900n, 4_950n]]) test(`R_SHORT_${im}_${mm} a short in a market with ${im} / ${mm} bps of margin is closed about when anybody could have closed him`, T, async (c) => {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "1500" } }); await w.run(k, 5_000); const l: Launched = w.launch(f, { terms: { ...USER_TERMS, imBps: im, mmBps: mm }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U);
  const lev = 1_000_000n / im, p = w.pool(l, 130_000n * U, { lLaunch: lev, lev: [lev, lev, lev] }), him = seat(w, p, 500n, im + 150n, false); for (let at = 10_000; at < 3_000_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { tell(w, f, f.price); } }); await w.run(k, 40_000); tell(w, f, 2n * U);
  // his line: margin at the mark = mm + (im - mm) / 4
  const money0 = money(w, him) + 500, line = (Number(mm) + Number(im - mm) / 4) / 10_000, due = money0 / (500 * (1 + line)); let last = 0; await w.run(k, 1_500_000, () => { if (open(w, him)) last = usd(w.M(l.market).markPrice); return !open(w, him); }); c.diagnostic(`due at ${due.toFixed(3)}, closed at ${last}`); assert.ok(!open(w, him)); assert.ok(last <= due * 1.035, `${last} for ${due}`); assert.equal(count(w, "percolator:12"), 0);
});

// ---- 6: whoever was closed is not marked again
test("R_FILLED many winners: each is marked once and filled once, and nothing is refused", T, async (c) => {
  const s = await stage(Array(60).fill(75n), 9_000n, 50_000n), { w, k, f, all } = s; let twice = 0; const send = w.accept.bind(w); w.accept = (raw: Buffer) => { const tx = Transaction.from(raw); for (const i of tx.instructions) if (i.programId.equals(w.ids.risk_controller) && i.data[0] === 21) { const x = all.find((y) => y.pfl.equals(i.keys[4].pubkey)); if (x && !open(w, x)) twice++; } return send(raw); };
  tell(w, f, 5n * U); await w.run(k, 1_500_000, () => !all.some((x) => open(w, x))); await w.run(k, 60_000); const b = k.winners.o.batch.stats; c.diagnostic(`${count(w, "risk_controller:21")} marks, ${count(w, "risk_controller:16")} fills, ${twice} marks for closed seats, ${b.refused} refused`); assert.ok(!all.some((x) => open(w, x))); assert.equal(twice, 0); assert.equal(b.refused, 0); assert.ok(count(w, "risk_controller:21") <= 64);
});

// ---- two keepers, each with its own key and its own requests, on two hosts
for (const [name, to, bps, size] of [["FALL", 70n, 2_165n, 200n], ["WINNERS", 500n, 9_000n, 75n]] as [string, bigint, bigint, bigint][]) test(`R_TWO_${name} two keepers do the same work at the same time, and one of them goes away in the middle: everything is done once, and the second one costs nobody anything but fees`, T, async (c) => {
  const s = await stage(Array(28).fill(size), bps, name === "FALL" ? 130_000n : 25_000n), { w, k, all, f, l } = s, key = Keypair.generate(); w.set(key.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000_000); const k2 = new LaunchKeeper({ ...(k as any).o, payer: key, watch: null }); await w.run(k2, 40_000); let alive = true, rounds = 0;
  const both = { round: async () => { rounds++; const x = await Promise.all([alive ? k.round() : 9_000, k2.round()]); return Math.min(...x); }, quiet: async () => { await k.quiet(); await k2.quiet(); } }, from = w.landed.length, had = w.M(l.market).buffer; tell(w, f, (U * to) / 100n);
  await w.run(both, 1_500_000, () => { if (alive && all.filter((x) => !open(w, x)).length >= 7) alive = false; return !all.some((x) => open(w, x)); }); await w.run(both, 60_000); const mine = w.landed.slice(from), closed = mine.filter((x) => x.ok).length, failed = mine.filter((x) => !x.ok);
  const n = (b: LaunchKeeper) => `${b.stats.under} op 22, ${b.winners.o.batch.stats.sent} sent for winners, ${b.winners.o.batch.stats.refused} refused`; c.diagnostic(`${rounds} rounds; ${closed} landed, ${failed.length} failed on chain; first: ${n(k)}; second: ${n(k2)}; ${count(w, "percolator:12")} closed broke; the buffer paid $${usd(had - w.M(l.market).buffer)}`);
  assert.ok(!alive); assert.ok(!all.some((x) => open(w, x))); assert.equal(count(w, "percolator:12"), 0); assert.equal(had, w.M(l.market).buffer); assert.equal(w.conserved(), 0n); assert.equal(k2.health().undone.code, 0, k2.health().reasons.join()); assert.equal(k2.chain.fees.lost, 0);
});
