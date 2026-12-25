/**
 * The cases of the seats of councils r2 and r3 on #586 (24 Dec 2026), as they wrote them, with what must come out. One trader on BTC while its price falls 14 %, and around him: a crowd, somebody who makes one of
 * our transactions fail, winners on a stranger's market whose gains wait, a node that answers twice a second or loses requests. He must be taken over piece by piece, and the buffer of BTC pays nothing.
 */
import assert from "node:assert/strict";
import { SystemProgram } from "@solana/web3.js";
import { FR, U, World, core, mkt, test, type Launched, type Trader } from "./world.js";
import { keyOf } from "../core.js";
import { planTakeover } from "../fixtures/take.js";
import { FAR, check, inTrouble, slotsLeft } from "../plan.js";

const T = (n: string, f: (c: any) => Promise<void>) => test(n, { timeout: 1_500_000 }, f);
const ops = (w: World, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op)), keys = (t: Trader[]) => t.map((x) => x.pfl), tight = { imBps: 5_000n, mmBps: 4_950n };
const crankIx = (w: World, x: Launched) => FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: x.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator });

/** how many strangers there are in a crowd */ const N = Number(process.env.N ?? 300);
/** one trader with $4,060 and $36,000 of BTC; `dust` strangers with $1.12 and $10 of BTC each; `trip`: once, when he is first below his margin, he closes a $2 position on another market between the
 *  keeper's read and its transaction (125, "tried again in the next round"). BTC then falls 14 %, `step` a round (0 = at once, the relay's speed limit) */
/** how: 'own' = he closes his $2 position on SOL; 'user' = the same on a launched market; 'gift' = he does nothing, a STRANGER deposits a few dollars into his portfolio in that moment (Op 4 takes any depositor) */
async function whale(c: any, dust: number, trip: boolean, slow = 0, how: 'own' | 'user' | 'gift' = 'own', size = 1n, noise = false, lag = 0) {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = [0, 1].map(() => w.taker(50_000n * U * (size > 1n ? 8n : 1n))), user = [0, 1].map(() => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: own.map((t) => t.pfl), userTakers: user.map((t) => t.pfl) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const extra = how === 'user' ? w.launch(f[2]) : l[2]; if (how === 'user') await w.run(k, 60_000, () => w.M(extra.market).markPrice > 0n);
  const btc = l[0].market, maker = w.trader(1_000_000n * U * size), v = w.trader(4_060n * U * size); if (how !== 'gift') w.trade(extra.market, v, maker, U / 50n); w.trade(btc, v, maker, 360n * U * size); let gift = 0n;
  const ds: Trader[] = []; for (let i = 0; i < dust; i++) { const d = w.trader(1_120_000n); w.trade(btc, d, maker, U / 10n); ds.push(d); }
  await w.run(k, 90_000); const V = v.pfl.toBase58(); let tripped = false;
  w.fault = (m) => { if (trip && !tripped && (m === "simulateTransaction" || m === "sendTransaction") && k.liquidator.risk.has(V)) { if (how === 'gift') { gift = 2n * U * size; w.deposit(v.pfl, gift); tripped = true; } else tripped = w.send(w.tradeIxs(extra.market, maker, v, U / 50n), [v.kp, maker.kp]).ok; } return undefined; };
  if (lag) w.lag = lag; const from = w.lines.length, buf = w.M(btc).buffer, t0 = w.ms, why = new Map<string, number>(); let rounds = 0, price = 100n * U; if (!slow) w.post(f[0], 86n * U);
  await w.run(k, 3_000_000, () => { rounds++; if (slow && price > 86n * U) { price -= noise && rounds % 4 === 0 ? -BigInt(slow) : BigInt(slow); w.post(f[0], price); } const r = k.liquidator.risk.get(V); if (r) { const y = r.why.replace(/[0-9]+/g, "#").slice(0, 70); why.set(y, (why.get(y) ?? 0) + 1); } return w.M(btc).markPrice <= 86n * U || w.M(btc).status !== core.STATUS.ACTIVE; });
  const fall = (w.ms - t0) / 1000; await w.run(k, 30_000);
  const mine = w.lines.slice(from), r = { how, size: Number(size), noise, gift: Number(gift) / 1e6, dust, trip: tripped, slow, fallSeconds: fall, rounds, takeoversOfHim: mine.filter((x) => x.includes(" TAKEN OVER ") && x.includes(V)).length, takeoversOfDust: mine.filter((x) => x.includes(" TAKEN OVER ") && !x.includes(V)).length, failedOnChain: mine.filter((x) => x.includes("FAILED on chain")).length, refusedInSim: mine.filter((x) => x.includes("REFUSED takeover")).length,
    hisLeft: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, liquidations: ops(w, "percolator:12").length, btcBufferPaid: Number(buf - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName, freeTakeover: Number(k.liquidator.stats.freeTakeover) / 1e6, why: [...why].map(([a, b]) => `${b}x ${a}`), conserved: String(w.conserved()) };
  c.diagnostic(JSON.stringify(r)); assert.equal(r.conserved, "0"); assert.ok(r.takeoversOfHim >= r.fallSeconds / 33, `he was taken over ${r.takeoversOfHim} times`); /* once at least in half of the time from the margin to broke (67 s) */ assert.equal(r.liquidations, 0); assert.equal(r.btcBufferPaid, 0, "the buffer of BTC paid"); assert.equal(r.btc, "Active"); assert.ok(r.hisLeft > 200 * r.size, `he keeps ${r.hisLeft}`);
  for (const x of mine.filter((y) => y.includes(V) && /REFUSED|FAILED|LIQUIDATE|ALARM/.test(y)).slice(0, 6)) c.diagnostic(x.slice(0, 260));
}
/** a trader with $9,000 of BTC and a small position on a launched market, whose lock is the first to be short: a takeover on the user's market and one on BTC are open at once. `lag` slots until something lands */
async function double(c: any, meme$: bigint, lag: number) {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = [0, 1].map(() => w.taker(50_000n * U)), user = [0, 1].map(() => w.taker(50_000n * U)), meme = w.feed("MEME", 100n * U), x = w.launch(meme);
  const k = w.keeper({ official: Object.fromEntries(l.map((q) => [q.feed.name, q])), takers: own.map((t) => t.pfl), userTakers: user.map((t) => t.pfl) }); await w.run(k, 60_000, () => w.M(x.market).markPrice > 0n); await w.run(k, 10_000); for (const q of [...l, x]) w.buffer(q.market, 1_000n * U);
  const btc = l[0].market, maker = w.trader(1_000_000n * U), v = w.trader(1_015n * U); w.trade(btc, v, maker, 90n * U); if (meme$ > 0n) w.trade(x.market, v, maker, (meme$ * U) / 100n); await w.run(k, 60_000); w.lag = lag; const V = v.pfl.toBase58(), from = w.lines.length, buf = w.M(btc).buffer; let gap = 0, since = -1, least = FAR;
  w.post(f[0], 88n * U); await w.run(k, 3_000_000, () => { const q = check(w.P(v), new Map([...k.markets, ...[...l, x].map((y) => [y.market.toBase58(), w.M(y.market)] as const)]), BigInt(w.slot)); if (inTrouble(q)) least = Math.min(least, q.state === "broke" ? 0 : slotsLeft(q.after ?? q.p, k.markets, (y) => y === btc.toBase58())); const r = k.liquidator.risk.get(V); if (r?.own && /on its way/.test(r.why)) { if (since < 0) since = w.ms; gap = Math.max(gap, w.ms - since); } else since = -1; return w.M(btc).markPrice <= 88n * U || w.M(btc).status !== core.STATUS.ACTIVE; }); await w.run(k, 30_000);
  const mine = w.lines.slice(from).filter((q) => q.includes(V)); c.diagnostic(JSON.stringify({ meme$: Number(meme$), lag, takenBtc: mine.filter((q) => q.includes("TAKEN OVER BTC")).length, takenUser: mine.filter((q) => q.includes("TAKEN OVER") && !q.includes("TAKEN OVER BTC")).length, failed: mine.filter((q) => q.includes("FAILED on chain")).length, refused: mine.filter((q) => q.includes("REFUSED takeover")).length, longestHoldOwnMs: gap, leastSlotsLeft: least, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, liquidations: ops(w, "percolator:12").length, btcBufferPaid: Number(buf - w.M(btc).buffer) / 1e6, conserved: String(w.conserved()) }));
  assert.equal(w.conserved(), 0n); assert.equal(w.M(btc).buffer, buf, "the buffer of BTC paid"); assert.equal(ops(w, "percolator:12").length, 0); assert.ok(mine.filter((q) => q.includes("TAKEN OVER BTC")).length > 20); assert.ok(least >= 100, `he had only ${least} slots left`); assert.ok(Number(w.P(v).capital + w.P(v).totalLockedMm) >= 85e6, "he keeps his margin");
  for (const q of mine.filter((y) => /REFUSED|FAILED/.test(y)).slice(0, 4)) c.diagnostic(q.slice(0, 240));
}
async function wave(c: any, o: { dust: boolean; n: number; markets?: number; crit?: boolean; fall?: boolean; gate?: number }) {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = [0, 1].map(() => w.taker(50_000n * U)), user = [0, 1].map(() => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U); const maker = w.trader(1_000_000n * U), btc = l[0].market;
  const meme = w.feed("MEME", 100n * U), xs = Array.from({ length: o.markets ?? 6 }, () => w.launch(meme, { terms: tight })); await w.run(k, 60_000, () => xs.every((x) => w.M(x.market).markPrice > 0n));
  const loser = w.trader(500_000n * U), ws = Array.from({ length: o.n }, (_, i) => { const t = w.trader(5_300_000n); w.trade(xs[i % xs.length].market, t, loser, U / 10n); if (o.dust) w.trade(btc, t, maker, U / 50n); return t; });
  const v = w.trader(1_000n * U); w.trade(btc, v, maker, 90n * U); await w.run(k, 300_000);
  if (o.crit) w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, 5e7); await w.run(k, 5_000);
  let tokens = 20, at = w.ms, no = 0; if (o.gate) w.fault = () => { tokens = Math.min(20, tokens + ((w.ms - at) / 1000) * o.gate!); at = w.ms; if (tokens < 1) { no++; throw new Error("429 Too Many Requests"); } tokens--; return undefined; };
  const sol = w.get(w.keeperKey.publicKey)!.lamports, from = w.landed.length, l0 = w.lines.length, t0 = w.ms, c0 = w.calls.length, buf = w.M(btc).buffer, set = new Set(ws.map((t) => t.pfl.toBase58())); let low = 1, most = 0, went = !o.fall, r0 = k.stats.rounds;
  const inRound = new Map<number, number>(); if (o.fall) w.post(f[0], 86n * U);
  await w.run(k, o.fall ? 1_500_000 : 240_000, () => {
    if (!went && k.liquidator.risk.has(v.pfl.toBase58())) went = true;
    if (went && w.M(xs[0].market).markPrice < 108n * U) { w.post(meme, 108n * U); for (const x of xs) w.send([crankIx(w, x)]); }
    low = Math.min(low, k.chain.own.fill); most = Math.max(most, k.liquidator.stats.held); return !!o.fall && w.M(btc).markPrice === 86n * U; });
  const saves = w.landed.slice(from).filter((x) => x.ops.every((q) => q === "percolator:10") && x.keys.some((q) => set.has(q))), lines = w.lines.slice(l0), mine = lines.filter((x) => x.includes(v.pfl.toBase58()));
  for (const x of saves) inRound.set(x.slot, (inRound.get(x.slot) ?? 0) + 1);
  const r = { dust: o.dust, seconds: (w.ms - t0) / 1000, rounds: k.stats.rounds - r0, refreshTxForTheStranger: saves.length, mostInOneSlot: Math.max(0, ...inRound.values()), traders: new Set(saves.flatMap((x) => x.keys.filter((q) => set.has(q)))).size, lamports: sol - w.get(w.keeperKey.publicKey)!.lamports, requests: w.calls.length - c0, refusedByGateway: no, lowestOwnFill: +low.toFixed(2), purse: Math.round(k.userPurse.level), mostHeld: most, meme: Number(w.M(xs[0].market).markPrice) / 1e6, saveLines: lines.filter((x) => x.includes("SEND REFRESH") && x.includes("owe its gain")).length,
    ...(o.fall ? { takeovers: mine.filter((x) => x.includes(" TAKEN OVER ")).length, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, liquidated: mine.filter((x) => x.includes("LIQUIDATE")).length, btcBufferPaid: Number(buf - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName, roundsFailed: k.stats.failed } : {}) };
  c.diagnostic(JSON.stringify(r)); for (const x of lines.filter((y) => /SEND REFRESH/.test(y)).slice(0, 2)) c.diagnostic(x.slice(0, 260)); assert.equal(w.conserved(), 0n); return r;
}
async function queue(c: any, crowd: "none" | "btc" | "user", n: number, moves: boolean | "stranger", size = 1n, cents = 101n) {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: 6 }, () => w.taker(50_000n * U)), user = [0, 1].map(() => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U); const maker = w.trader(1_000_000n * U), btc = l[0].market;
  const meme = w.feed("MEME", 100n * U), x = w.launch(meme, { terms: tight }), y = w.launch(f[2]); await w.run(k, 60_000, () => [x, y].every((q) => w.M(q.market).markPrice > 0n)); const other = w.trader(100_000n * U), set = new Set<string>();
  if (crowd !== "none") for (let i = 0; i < n; i++) { const t = w.trader(crowd === "btc" ? cents * 10_000n : 6_020_000n); if (crowd === "user") w.trade(x.market, t, other, U / 10n); w.trade(btc, t, maker, U / 10n); set.add(t.pfl.toBase58()); }
  const v = w.trader(1_000n * U * size), name = v.pfl.toBase58(); w.trade(btc, v, maker, 90n * U * size); w.trade(y.market, v, other, U / 50n); await w.run(k, 60_000);
  let moved: string | null = null; const str = moves === "stranger" ? w.trader(20_000n * U) : null;
  /** a stranger takes over all that is needed, as anybody may (Op 15), just before we do */ const first = () => { const L = w.P(v), T = w.P(str!), mk = new Map([...new Set([...L.legs, ...T.legs].map(mkt))].map((q) => [q, w.M(keyOf(q))])), p = planTakeover(L, btc.toBase58(), T, mk, BigInt(w.slot)); if (!p.ok) return { ok: false, code: p.why as any };
    return w.send([...p.refresh.map((q) => core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: q.who === "loser" ? v.pfl : str!.pfl, markets: q.markets.map((z) => z.market) })), core.takeover(w.ids.percolator, { dex: w.dex.publicKey, loserPortfolio: v.pfl, takerPortfolio: str!.pfl, taker: str!.kp.publicKey, markets: p.passed.map((z) => z.market), market: btc, contracts: p.ask })], [str!.kp]); }; w.fault = (method, a) => { // one time only, and it is a real trade
    if (!moves || moved || !w.takes(method, a).some((q) => q.victim === name)) return undefined;
    const r = str ? first() : w.send(w.tradeIxs(y.market, other, v, U / 50n), [v.kp, other.kp]); moved = `${r.ok ? "closed" : `refused ${r.code}`} in slot ${w.slot}`; return undefined; };
  const buf = w.M(btc).buffer, from = w.lines.length, t0 = w.ms, why = new Map<string, number>(); let since: number | null = null, longest = 0; w.post(f[0], 86n * U);
  await w.run(k, 1_500_000, () => { const q = k.liquidator.risk.get(name); if (q) { longest = Math.max(longest, w.ms - q.sinceMs); const s = q.why.replace(/\(.*?\)/g, "").slice(0, 60); why.set(s, (why.get(s) ?? 0) + 1); } return w.M(btc).markPrice === 86n * U || w.M(btc).status !== 0; }); const fallSeconds = (w.ms - t0) / 1000; await w.run(k, 20_000);
  const lines = w.lines.slice(from), mine = lines.filter((q) => q.includes(name)), r = { crowd, n: crowd === "none" ? 0 : n, moves: moved, fallSeconds, takeoversOfHim: mine.filter((q) => q.includes(" TAKEN OVER ")).length, takeoversOfTheCrowd: lines.filter((q) => q.includes(" TAKEN OVER ")).length - mine.filter((q) => q.includes(" TAKEN OVER ")).length, refusedTakeovers: lines.filter((q) => q.includes("REFUSED takeover")).length, longestInTrouble: longest / 1000, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, closed: lines.filter((q) => q.includes("LIQUIDATE") && q.includes(name.slice(0, 6))).length, btcBufferPaid: Number(buf - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName, btcMark: Number(w.M(btc).markPrice) / 1e6, why: [...why].map(([q, i]) => `${i}x ${q}`) };
  c.diagnostic(JSON.stringify(r)); for (const q of [...lines.filter((z) => z.includes("REFUSED takeover")).slice(0, 2), ...lines.filter((z) => z.includes("LIQUIDATE") && z.includes(name.slice(0, 6))), ...lines.filter((z) => /ALARM closing/.test(z)).slice(0, 2)]) c.diagnostic(q.slice(0, 420)); assert.equal(w.conserved(), 0n);
  assert.ok(r.takeoversOfHim > 1, "he was not taken over"); assert.equal(r.btcBufferPaid, 0, "the buffer of BTC paid"); assert.equal(r.btc, "Active");
}
/** convener of r3: every read fails with chance `P` (a crowded gateway, same seed), with `N` launched markets of a stranger that hold small positions. How long does BTC need for 5 %? */
async function parts(c: any, N: number, P: number): Promise<{ seconds: number; failed: number }> {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: [w.taker(50_000n * U).pfl], userTakers: [0, 1].map(() => w.taker(50_000n * U).pfl) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U); const s = { w, k, f, l, maker: w.trader(1_000_000n * U) };
  const meme = w.feed("MEME", 100n * U), own = Array.from({ length: N }, () => w.launch(meme)); await w.run(k, 600_000, () => N > 0 && own.every((x) => w.M(x.market).markPrice > 0n));
  let a!: Trader, b!: Trader; own.forEach((x, i) => { if (!w.M(x.market).markPrice) w.must([crankIx(w, x)]); if (i % 8 === 0) { a = w.trader(200n * U); b = w.trader(200n * U); } w.trade(x.market, a, b, U / 20n); });
  const v = w.trader(1_000n * U); w.trade(s.l[0].market, v, s.maker, 20n * U); await w.run(k, 60_000);
  let seed = 12345, asked = 0, failed = 0; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  w.fault = (m) => { if (m !== "getMultipleAccounts") return undefined; asked++; if (rnd() >= P) return undefined; failed++; return Promise.reject(new Error("429 Too Many Requests")); };
  w.post(s.f[0], 95n * U); const t0 = w.ms, r0 = k.stats.rounds, f0 = k.stats.failed; await w.run(k, 1_800_000, () => w.M(s.l[0].market).markPrice === 95n * U);
  const seconds = (w.ms - t0) / 1000; c.diagnostic(JSON.stringify({ N, P, secondsForBtc5pct: (w.ms - t0) / 1000, btcMark: Number(w.M(s.l[0].market).markPrice) / 1e6, rounds: k.stats.rounds - r0, roundsFailed: k.stats.failed - f0, readRequests: asked, readRequestsFailed: failed }));
  assert.equal(w.M(s.l[0].market).markPrice, 95n * U); return { seconds, failed: k.stats.failed - f0 };
}

const cases = (how: "own" | "user" | "gift", name: string, crowds: number[], trips: boolean[], slow = 0, size = 1n, noise = false, lag = 0, text = "") => { for (const d of crowds) for (const t of trips) T(`${name}${d}${trips.length > 1 && t ? "TRIP" : ""}${lag ? `L${lag}` : ""} ${text}`, (c) => whale(c, d, t, slow, how, size, noise, lag)); };
cases("own", "WHALE", [0, 12, 40], [false, true], 0, 1n, false, 0, "a fall at the speed limit, he moves once"); cases("own", "SLOW", [0, 40], [false, true], 30_000, 1n, false, 0, "3 bps a round, he moves once");
cases("user", "USER", [0, 12], [true], 0, 1n, false, 0, "he closes a small position on a launched market"); cases("gift", "GIFT", [0, 12], [true], 0, 1n, false, 0, "a stranger pays into his portfolio"); cases("gift", "END", [0, 12], [true], 0, 40n, false, 0, "the same with 40 times the size");
cases("gift", "NOISE", [0, 12, 40], [true], 50_000, 1n, true, 0, "three steps down, one up, a stranger pays in"); cases("own", "NOISY", [0, 12, 40], [true], 50_000, 1n, true, 0, "three steps down, one up, his own refusal");
for (const g of [2, 6]) cases("gift", "NATURAL", [0, 12], [false], 0, 1n, false, g, "nobody interferes, landing takes a while"); for (const g of [1, 4]) cases("gift", "WOBBLE", [0, 40], [false], 50_000, 1n, true, g, "nobody interferes, a price that wobbles");
for (const [m, g] of [[0n, 1], [30n, 1], [30n, 4], [300n, 4]] as const) T(`DOUBLE${m}L${g} a takeover on a user's market and one on BTC`, (c) => double(c, m, g));

for (const dust of [false, true]) { const d = dust ? "DUST" : "PLAIN", o = { dust, n: N };
  T(`WAVE_${d} winners in a stranger's market${dust ? " who have $2 of BTC" : ""}: their refreshes stay within the share of users' markets`, async (c) => { const r = await wave(c, o); assert.ok(r.mostInOneSlot <= 4, `${r.mostInOneSlot} in one slot`); });
  T(`CRIT_${d} the same with less than LEAN_PAYER_CRIT_SOL`, async (c) => { const r = await wave(c, { ...o, crit: true }); assert.equal(r.refreshTxForTheStranger, 0, "paid with the last SOL"); });
  T(`FALL_${d} the same while BTC falls by 14 %`, async (c) => well(await wave(c, { ...o, fall: true })));
  T(`GATE_${d} the same with a gateway of 2 requests a second`, async (c) => { const r = await wave(c, { ...o, fall: true, gate: 2 }); well(r); assert.ok(r.seconds <= 850, `${r.seconds} s`); assert.ok(r.requests <= 2_200, `${r.requests} requests`); });
}
const well = (r: any) => { assert.equal(r.liquidated, 0); assert.equal(r.btcBufferPaid, 0); assert.equal(r.btc, "Active"); assert.ok(r.takeovers >= r.seconds / 33, `${r.takeovers} takeovers of him in ${r.seconds} s`); assert.ok(r.mostInOneSlot <= 4, `${r.mostInOneSlot} in one slot`); };

T("Q_NONE_MOVE nobody else, one refusal", (c) => queue(c, "none", 0, true));
T("Q_BTC_STILL a crowd on BTC, no refusal", (c) => queue(c, "btc", N, false));
T("Q_BTC_MOVE a crowd on BTC, one refusal", (c) => queue(c, "btc", N, true));
T("Q_USER_STILL a crowd with BTC and a stranger's market, no refusal", (c) => queue(c, "user", N, false));
T("Q_USER_MOVE a crowd with BTC and a stranger's market, one refusal", (c) => queue(c, "user", N, true));
T("Q_USER_MOVE_BIG the same, he has $4,000", (c) => queue(c, "user", N, true, 4n));
T("Q_NONE_STRANGER nobody else, a stranger takes a piece of him over just before us, once", (c) => queue(c, "none", 0, "stranger"));
T("Q_BTC_STRANGER the same with a crowd on BTC", (c) => queue(c, "btc", N, "stranger"));
T("Q_NONE_MOVE_BIG nobody else, one refusal, he has $4,000", (c) => queue(c, "none", 0, true, 4n));
// (with 900 of them, all broke at the same time, the buffer pays about $84 for the crowd's own debts, with and without a refusal of his; he is taken over 73 times and keeps $200)
T("Q_BTC_STILL_BIG a crowd on BTC that goes broke when he does, no refusal, he has $4,000", (c) => queue(c, "btc", N, false, 4n, 111n));
T("Q_BTC_MOVE_BIG the same, one refusal", (c) => queue(c, "btc", N, true, 4n, 111n));
T("Q_NONE_STRANGER_BIG nobody else, a stranger takes a piece of him over just before us, once, he has $4,000", (c) => queue(c, "none", 0, "stranger", 4n));
T("Q_BTC_STRANGER_BIG the same with a crowd on BTC", (c) => queue(c, "btc", N, "stranger", 4n, 111n));
T("Q_USER_STILL_BIG he has $4,000, no refusal", (c) => queue(c, "user", N, false, 4n));

T("PARTS every fifth read fails: BTC follows its feed next to 190 launched markets as fast as alone, and a round fails only when the first request failed twice", async (c) => {
  const alone = await parts(c, 0, 0), a = await parts(c, 0, 0.2), b = await parts(c, 190, 0.2); assert.ok(b.seconds <= alone.seconds * 1.15, `${b.seconds} s against ${alone.seconds}`); assert.ok(a.failed <= 8 && b.failed <= 8, `${a.failed} and ${b.failed} rounds`);
});
