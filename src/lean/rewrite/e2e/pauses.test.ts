/** A trader with a position on BTC and activity in launched markets: what fails there never delays, shrinks or stops what is done on BTC. (The first cases are those of the council's second review.) */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { FR, U, World, core, missing, mkt, type Feed, type Launched, type Trader } from "./world.js";
import type { Keeper } from "../keeper.js";
const only = process.env.CASE, T = (n: string, f: (c: any) => Promise<void>) => test(n, { skip: missing || (only && !n.startsWith(only) ? "not asked" : false), timeout: 1_500_000 }, f);
const ops = (w: World, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op)), keys = (t: Trader[]) => t.map((x) => x.pfl);
interface Stage { w: World; f: Feed[]; l: Launched[]; own: Trader[]; user: Trader[]; k: Keeper; maker: Trader }
async function stage(n = 2, u = 2): Promise<Stage> {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: n }, () => w.taker(50_000n * U)), user = Array.from({ length: u }, () => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U); return { w, f, l, own, user, k, maker: w.trader(1_000_000n * U) };
}
/** the longest pause of any kind of work on him */
const mark = (k: Keeper, t: Trader) => [...((k.work as any).marks as Map<string, any>)].filter(([x]) => x.startsWith(t.pfl.toBase58())).map(([, m]) => m).sort((a, b) => b.untilMs - a.untilMs)[0];

/** the measured trader has BTC and a position in a user's market; `toggle`: every few seconds he moves a $2 position from one launched market to the next */
/** `same`: the price of the launched market comes back to exactly the same value again and again; else no value comes twice */
async function pause(c: any, toggle: boolean, same = false, crowd = 1_000) {
  const s = await stage(), { w, k } = s, btc = s.l[0].market, meme = w.feed("MEME", 100n * U), x = w.launch(meme), y = Array.from({ length: 6 }, () => w.launch(s.f[2])), z = w.launch(s.f[2]);
  await w.run(k, 60_000, () => [x, z, ...y].every((q) => w.M(q.market).markPrice > 0n)); let m!: Trader;
  for (let i = 0; i < crowd; i++) { if (i % 100 === 0) m = w.trader(5_000n * U); w.trade(z.market, w.trader(20n * U), m, U / 50n); }
  const v = w.trader(1_015n * U), other = w.trader(50_000n * U); w.trade(x.market, v, other, 10n * U); w.trade(btc, v, s.maker, 90n * U); w.trade(y[0].market, v, other, U / 50n); let at = 0, n = 0, best = 0; await w.run(k, 60_000);
  const step = () => { n++; w.post(meme, 100n * U - (BigInt(n % 6) * U) / 5n - (same ? 0n : BigInt(n) * 37n)); const q = mark(k, v); best = Math.max(best, q?.fails ?? 0); if (toggle) { const b = (at + 1) % y.length; w.trade(y[b].market, v, other, U / 50n); w.trade(y[at].market, other, v, U / 50n); at = b; } return (q?.fails ?? 0) >= 8; };
  const prep = await w.run(k, toggle ? 7_200_000 : 1_200_000, step), q = mark(k, v); c.diagnostic(`after ${prep / 1000} s: ${q?.fails ?? 0} refusals in a row (most ${best}), may be sent again in ${q ? Math.round((q.untilMs - w.ms) / 1000) : 0} s; ${q?.why ?? ""}`);
  const n12 = ops(w, "percolator:12").length, buf = w.M(btc).buffer, from = w.lines.length, t0 = w.ms; w.post(s.f[0], 86n * U); const why = new Map<string, number>();
  await w.run(k, 1_500_000, () => { const r = k.liquidator.risk.get(v.pfl.toBase58()); if (r) why.set(r.why, (why.get(r.why) ?? 0) + 1); return w.M(btc).markPrice === 86n * U; }); await w.run(k, 20_000);
  const lines = w.lines.slice(from).filter((l) => l.includes(v.pfl.toBase58())), r = { takeovers: lines.filter((l) => l.includes(" TAKEN OVER ")).length, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, liquidations: ops(w, "percolator:12").length - n12, btcBufferPaid: Number(buf - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName, fallSeconds: (w.ms - t0) / 1000, freeTakeover: k.liquidator.stats.freeTakeover, why: [...why].map(([a, b]) => `${b}x ${a.slice(0, 60)}`).slice(0, 6), health: k.health().code };
  c.diagnostic(JSON.stringify(r)); assert.equal(w.conserved(), 0n); return r;
}
T("PAUSECONTROL he holds the same and leaves it alone", async (c) => { const r = await pause(c, false); assert.ok(r.takeovers > 0); assert.equal(r.btcBufferPaid, 0); });
T("PAUSETOGGLE refusals of refreshes for a user's market do not keep his BTC position from being taken over", async (c) => { const r = await pause(c, true); assert.ok(r.takeovers > 0, "no takeover on BTC"); assert.equal(r.btcBufferPaid, 0); });
T("PAUSESAME he leaves it alone too, and the price of the launched market comes back to the same value", async (c) => { const r = await pause(c, false, true); assert.ok(r.takeovers > 0, "no takeover on BTC"); assert.equal(r.btcBufferPaid, 0); });

/** below LEAN_PAYER_CRIT_SOL nothing is paid for users' markets (REPORT-keeper.md, "Fees") */
T("LASTSOL the last SOL is not spent on a stranger's market that winds down, also when its holders have a little BTC", async (c) => {
  const s = await stage(), { w, k } = s, btc = s.l[0].market, meme = w.feed("MEME", 100n * U), x = w.launch(meme); await w.run(k, 30_000, () => w.M(x.market).markPrice > 0n);
  const other = w.trader(5_000n * U), plain = Array.from({ length: 12 }, () => w.trader(100n * U)), mixed = Array.from({ length: 12 }, () => w.trader(100n * U)); for (const t of [...plain, ...mixed]) w.trade(x.market, t, other, U / 10n); for (const t of mixed) w.trade(btc, t, s.maker, U / 50n);
  await w.run(k, 60_000); meme.live = false; await w.run(k, 330_000); w.must([core.startWindDown(w.ids.percolator, { market: x.market })]); w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, 5e7); await w.run(k, 1_000); const from = w.landed.length, sol = w.get(w.keeperKey.publicKey)!.lamports; await w.run(k, 300_000);
  const on = (t: Trader[]) => t.filter((q) => w.P(q).legs.some((l) => l.market.equals(x.market))).length, sent = w.landed.slice(from).filter((q) => q.ops.includes("percolator:13") && q.keys.includes(x.market.toBase58())).length;
  c.diagnostic(JSON.stringify({ clearTxOnTheStrangersMarket: sent, stillThere_withoutBtc: on(plain), stillThere_withBtc: on(mixed), lamportsSpent: sol - w.get(w.keeperKey.publicKey)!.lamports, purse: Math.round(k.userPurse.level) })); assert.equal(sent, 0, "paid with the last SOL");
});

/** `many` traders, each with BTC and a position in a launched market. `busy`: each moves a $2 position from one launched market to the next once in a round, between the keeper's read and its send
 *  (on a real node there are always some hundred ms between the two). 200 other portfolios. BTC falls once all of them are in a pause of more than 8 minutes, or after `ms` */
async function crew(c: any, many: number, busy: boolean, ms = 3_600_000, size = 1n) {
  const s = await stage(), { w, k } = s, btc = s.l[0].market, meme = w.feed("MEME", 100n * U), x = w.launch(meme), y = Array.from({ length: 6 }, () => w.launch(s.f[2])); await w.run(k, 60_000, () => [x, ...y].every((q) => w.M(q.market).markPrice > 0n));
  let m!: Trader; for (let i = 0; i < 200; i++) { if (i % 100 === 0) m = w.trader(5_000n * U); w.trade(y[0].market, w.trader(20n * U), m, U / 50n); }
  const other = w.trader(500_000n * U), vs = Array.from({ length: many }, () => { const v = w.trader(1_015n * U * size); w.trade(x.market, v, other, 10n * U * size); w.trade(btc, v, s.maker, 90n * U * size); w.trade(y[0].market, v, other, U / 50n); return v; }), at = vs.map(() => 0); let round = -1, n = 0, moving = busy, failed = 0;
  const move = () => { if (!moving || round === k.stats.rounds) return; round = k.stats.rounds; vs.forEach((v, i) => { const b = (at[i] + 1) % y.length, p = w.send(w.tradeIxs(y[b].market, v, other, U / 50n), [v.kp, other.kp]); if (!p.ok) { failed++; return; } if (!w.send(w.tradeIxs(y[at[i]].market, other, v, U / 50n), [v.kp, other.kp]).ok) failed++; at[i] = b; }); };
  w.fault = (method) => { if (method === "sendTransaction" || method === "simulateTransaction") move(); return undefined; };
  const left = (v: Trader) => Math.round(((mark(k, v)?.untilMs ?? 0) - w.ms) / 1000); let blocked = 0, rounds = 0;
  const prep = await w.run(k, ms, () => { n++; rounds++; if (vs.some((v) => left(v) > 0)) blocked++; w.post(meme, 100n * U - (BigInt(n % 6) * U) / 5n - BigInt(n) * 37n); return busy && vs.every((v) => left(v) > 480); });
  c.diagnostic(`BTC starts to fall after ${prep / 1000} s; refusals ${vs.map((v) => mark(k, v)?.fails ?? 0)}, pauses left ${vs.map(left)} s; in a pause in ${blocked} of ${rounds} rounds; ${mark(k, vs[0])?.why ?? ""}; moves refused ${failed}`); moving = false;
  const n12 = ops(w, "percolator:12").length, buf = w.M(btc).buffer, from = w.lines.length, t0 = w.ms, why = new Map<string, number>(); w.post(s.f[0], 86n * U);
  await w.run(k, 1_500_000, () => { for (const v of vs) { const r = k.liquidator.risk.get(v.pfl.toBase58()); if (r) why.set(r.why, (why.get(r.why) ?? 0) + 1); } return w.M(btc).markPrice === 86n * U || w.M(btc).status !== core.STATUS.ACTIVE; }); await w.run(k, 20_000);
  const mine = w.lines.slice(from).filter((l) => vs.some((v) => l.includes(v.pfl.toBase58()))), r = { takeovers: mine.filter((l) => l.includes(" TAKEN OVER ")).length, left: vs.map((v) => Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6), liquidations: ops(w, "percolator:12").length - n12, btcBufferPaid: Number(buf - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName, btcMark: Number(w.M(btc).markPrice) / 1e6, fallSeconds: (w.ms - t0) / 1000, freeTakeover: k.liquidator.stats.freeTakeover, why: [...why].map(([a, b]) => `${b}x ${a.slice(0, 60)}`).slice(0, 6) };
  c.diagnostic(JSON.stringify(r)); for (const l of w.lines.slice(from).filter((q) => /ALARM closing/.test(q)).slice(0, 2)) c.diagnostic(l.slice(0, 250)); assert.equal(w.conserved(), 0n); return r;
}
for (const many of [1, 4]) for (const busy of [false, true]) T(`CREW${many}${busy ? "BUSY" : "CONTROL"} ${many} trader(s)${busy ? " who keep moving a small position in launched markets" : ""}: taken over on BTC, its buffer pays nothing`, async (c) => { const r = await crew(c, many, busy, busy ? 3_600_000 : 900_000); assert.ok(r.takeovers > 0, "no takeover on BTC"); assert.equal(r.btcBufferPaid, 0); assert.equal(r.btc, "Active"); });
for (const busy of [false, true]) T(`BIG${busy ? "BUSY" : "CONTROL"} one trader with $4,060 and 10 times that on BTC${busy ? " who keeps moving a small position in launched markets" : ""}: BTC stays active`, async (c) => { const r = await crew(c, 1, busy, busy ? 3_600_000 : 900_000, 4n); assert.equal(r.btc, "Active"); assert.equal(r.btcBufferPaid, 0); assert.ok(r.takeovers > 0); });

/** he goes on through the whole fall: our read is older than his portfolio in two of three rounds */
T("NEVERSTOP a trader who changes his list of markets in two of three rounds, before and during the fall, is still taken over", async (c) => {
  const s = await stage(), { w, k } = s, btc = s.l[0].market, y = Array.from({ length: 6 }, () => w.launch(s.f[2])); await w.run(k, 60_000, () => y.every((q) => w.M(q.market).markPrice > 0n));
  const other = w.trader(50_000n * U), v = w.trader(1_015n * U); w.trade(btc, v, s.maker, 90n * U); w.trade(y[0].market, v, other, U / 50n); let at = 0, round = -1, moves = 0, refused = 0;
  w.fault = (method) => { if ((method === "sendTransaction" || method === "simulateTransaction") && round !== k.stats.rounds && k.stats.rounds % 3 !== 0) { round = k.stats.rounds; const b = (at + 1) % y.length; if (w.send(w.tradeIxs(y[b].market, v, other, U / 50n), [v.kp, other.kp]).ok && w.send(w.tradeIxs(y[at].market, other, v, U / 50n), [v.kp, other.kp]).ok) moves++; else refused++; at = b; } return undefined; };
  await w.run(k, 900_000); const buf = w.M(btc).buffer, m0 = moves; w.post(s.f[0], 86n * U); await w.run(k, 1_500_000, () => w.M(btc).markPrice === 86n * U || w.M(btc).status !== core.STATUS.ACTIVE); await w.run(k, 20_000);
  const took = w.lines.filter((l) => l.includes(" TAKEN OVER BTC") && l.includes(v.pfl.toBase58())).length, r = { took, movesInTheFall: moves - m0, refused, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, btcBufferPaid: Number(buf - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName }; c.diagnostic(JSON.stringify({ ...r, m0 }));
  assert.ok(m0 > 20 && refused > 20, "the case: he moves before the fall and goes on trying; the program lets nobody open a position below the initial margin"); assert.ok(took > 0); assert.equal(r.btcBufferPaid, 0); assert.equal(r.btc, "Active"); assert.equal(w.conserved(), 0n);
});

/** a trader with a position on BTC and one on a launched market, which falls first */
async function both(o: { user?: (method: string, tx: string) => unknown } = {}) {
  const s = await stage(), { w, k } = s, btc = s.l[0].market, meme = w.feed("MEME", 100n * U), x = w.launch(meme); await w.run(k, 60_000, () => w.M(x.market).markPrice > 0n); w.buffer(x.market, 200n * U);
  const v = w.trader(1_015n * U); w.trade(x.market, v, w.trader(50_000n * U), 40n * U); w.trade(btc, v, s.maker, 45n * U); await w.run(k, 20_000); return { ...s, btc, meme, x, v, at: () => k.liquidator.risk.get(v.pfl.toBase58()) };
}
const onBtc = (w: World, v: Trader) => w.lines.filter((l) => l.includes(" TAKEN OVER BTC") && l.includes(v.pfl.toBase58())).length;

T("HELD a takeover on a user's market whose fate nobody knows does not hold back the takeover of his BTC position", async (c) => {
  const { w, k, btc, meme, x, v, f } = await both(), user = () => k.outbox.open().filter((r) => r.market === x.market.toBase58()); let dropped = 0;
  w.fault = (method, a) => { if (method !== "sendTransaction") return undefined; const r = k.outbox.open().find((q) => q.market === x.market.toBase58() && q.raw === Buffer.from(a[0]).toString("base64")); if (!r) return undefined; dropped++; return r.sig; }; // the node takes it, and it never lands
  w.post(meme, 84n * U); await w.run(k, 900_000, () => user().length > 0); assert.ok(user().length > 0, "the case: a takeover on the user's market is open"); const t0 = w.ms, before = onBtc(w, v);
  w.post(f[0], 88n * U); await w.run(k, 40_000, () => onBtc(w, v) > before); c.diagnostic(`BTC taken after ${(w.ms - t0) / 1000} s with ${user().length} open on the user's market, ${dropped} sends lost`); assert.ok(user().length > 0, "the case: it is still open"); assert.ok(onBtc(w, v) > before, w.lines.slice(-4).join("\n")); assert.equal(w.conserved(), 0n); void btc;
});

T("COUNT takeovers refused on a user's market make those on BTC neither smaller nor later, and old trouble there does not make the rounds slow when BTC falls", async (c) => {
  const { w, k, meme, x, v, f, at } = await both(); let refused = 0;
  w.fault = (method, a) => { if (method !== "simulateTransaction") return undefined; const m = a[0]?.message, names = m?.staticAccountKeys?.some((q: any) => q.equals(x.market)), code = names && m.compiledInstructions.some((i: any) => m.staticAccountKeys[i.programIdIndex].equals(w.ids.percolator) && i.data[0] === 15) && !m.staticAccountKeys.some((q: any) => s0.has(q.toBase58())); if (!code) return undefined; refused++; return { context: { slot: w.slot }, value: { err: { InstructionError: [m.compiledInstructions.length - 1, { Custom: 107 }] }, logs: [] } }; };
  const s0 = new Set(k.outbox.open().map((r) => r.taker)); for (const t of (k as any).takers) if (!(k as any).liquidator.o.userTakers.has(t.toBase58())) s0.add(t.toBase58());
  w.post(meme, 84n * U); await w.run(k, 900_000, () => refused >= 4); assert.ok(refused >= 4, `the case: ${refused} refusals`); await w.run(k, 40_000); const p = v.pfl.toBase58(), counts = ["refused", "tight"].flatMap((m) => [...((k.liquidator as any)[m] ?? []) as Map<string, number>]).filter(([q]) => q === p || q === `${p}:0`).map(([, n]) => n);
  c.diagnostic(`counted against his turn and his takeovers on BTC: ${counts.join() || "nothing"}`); assert.deepEqual(counts, []); const was = at(); let hot: boolean | null = null; w.post(f[0], 88n * U); await w.run(k, 900_000, () => { const r = at(); if (r?.own && hot === null) hot = k.liquidator.hot; return onBtc(w, v) > 0; });
  c.diagnostic(`${refused} refusals; in trouble before: ${was ? Math.round((w.ms - was.sinceMs) / 1000) : 0} s; hot in the first round of BTC's trouble: ${hot}`); assert.notEqual(hot, false); assert.ok(onBtc(w, v) > 0); assert.equal(w.conserved(), 0n);
});

T("HELDREFRESH a takeover on a user's market whose fate nobody knows, of a trader who has paid in since, does not hold back the refresh of what he owes on BTC", async (c) => {
  const { w, k, btc, meme, x, v, f, at } = await both(), user = () => k.outbox.open().filter((r) => r.market === x.market.toBase58()), done = () => w.lines.filter((l) => l.includes(`REFRESH ${v.pfl.toBase58().slice(0, 6)}`)).length;
  w.fault = (method, a) => { if (method !== "sendTransaction") return undefined; const r = k.outbox.open().find((q) => q.market === x.market.toBase58() && q.raw === Buffer.from(a[0]).toString("base64")); return r ? r.sig : undefined; };
  w.post(meme, 84n * U); await w.run(k, 900_000, () => user().length > 0); assert.ok(user().length > 0, "the case: a takeover on the user's market is open"); w.deposit(v.pfl, 3_000n * U); w.post(meme, w.M(x.market).markPrice); const t0 = w.ms, before = done(); w.post(f[0], 92n * U);
  await w.run(k, 60_000, () => done() > before || !user().length); c.diagnostic(`refreshed after ${(w.ms - t0) / 1000} s with ${user().length} open; buffer of BTC ${w.M(btc).buffer}`); assert.ok(done() > before, "no refresh while it was open"); assert.ok(!at(), "the case: he is above his margin"); assert.ok(user().length > 0, "the case: it is still open"); assert.equal(w.conserved(), 0n);
});

/** `many`: a stranger launches a market every two seconds and a position changes in one of his markets all the time */
async function requests(c: any, many: boolean): Promise<number> {
  const s = await stage(), { w, k } = s, meme = w.feed("MEME", 100n * U), x = w.launch(meme), a = w.trader(5_000n * U), b = w.trader(5_000n * U); await w.run(k, 60_000, () => w.M(x.market).markPrice > 0n); for (const l of s.l) w.trade(l.market, w.trader(5_000n * U), s.maker, U); await w.run(k, 300_000);
  let low = 1, n = 0, at = w.ms; await w.run(k, 600_000, () => { low = Math.min(low, k.chain.own.fill); if (many && w.ms - at >= 2_000) { at = w.ms; if (n++ < 200) w.launch(meme); w.trade(x.market, n % 2 ? a : b, n % 2 ? b : a, U / 10n); } return false; });
  c.diagnostic(`${n} launches; requests a minute at the end ${k.chain.perMinute}; the share left for our own markets never fell below ${low.toFixed(2)}, all together ${k.chain.bucket.fill.toFixed(2)}`); return low;
}
T("REQUESTS a stranger who launches and trades all the time does not use up the requests of our own markets", async (c) => { const alone = await requests(c, false), busy = await requests(c, true); assert.ok(busy >= Math.min(0.5, alone - 0.1), `${busy} against ${alone}`); });

T("SAVED a gain in a user's market that saved him a moment ago does not cost him the save by his gain on ours", async (c) => {
  const s = await stage(2, 2), { w, k, f, l } = s, meme = w.feed("MEME", 100n * U), x = w.launch(meme); await w.run(k, 60_000, () => w.M(x.market).markPrice > 0n); w.buffer(x.market, 200n * U);
  const v = w.trader(2_400n * U), name = v.pfl.toBase58(), lines = (t: string) => w.lines.filter((q) => q.includes(t) && q.includes(name.slice(0, 6))).length; w.trade(l[0].market, v, s.maker, 90n * U); w.trade(l[1].market, v, w.trader(3_000n * U), 90n * U); w.trade(x.market, v, w.trader(3_000n * U), 45n * U); await w.run(k, 20_000);
  w.post(meme, 102n * U); w.post(f[0], 80n * U); await w.run(k, 900_000, () => lines("that owe its gain") > 0 || lines("TAKEOVER") > 0); assert.equal(lines("TAKEOVER"), 0); assert.ok(lines("that owe its gain") > 0, "the case: saved by the gain in the user's market"); const t0 = w.ms, n = lines("that owe its gain");
  w.post(meme, w.M(x.market).markPrice); w.post(f[1], 130n * U); await w.run(k, 55_000, () => lines("that owe its gain") > n || lines("TAKEOVER") > 0); c.diagnostic(`${(w.ms - t0) / 1000} s later: ${lines("that owe its gain") - n} more saves, ${lines("TAKEOVER")} takeovers`);
  assert.equal(lines("TAKEOVER"), 0, w.lines.slice(-6).join("\n")); assert.ok(lines("that owe its gain") > n, "the case: he needs the gain on ours within the minute"); assert.equal(w.conserved(), 0n);
});
