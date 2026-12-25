/**
 * What strangers do (their markets, prices, portfolios, dust, the order of their launches, a pause of their markets) must not change what the keeper does for the traders in the markets of the manifest.
 * Every case is measured on the same trader: 10 times long on BTC with $1,000, while the price falls by 14 %. Alone (CONTROL) he is taken over piece by piece, keeps about $50, and the buffer pays nothing.
 * PLACES, STALE, PAUSE and CUT are the cases of the council of 24 Dec (r1, F1 and F2).
 */
import assert from "node:assert/strict";
import { SystemProgram } from "@solana/web3.js";
import { FR, U, World, core, test, mkt, type Feed, type Launched, type Trader } from "./world.js";
import type { Keeper } from "../keeper.js";
import { check } from "../plan.js";

const T = (n: string, f: (c: any) => Promise<void>) => test(n, { timeout: 900_000 }, f);
const ops = (w: World, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op)), keys = (t: Trader[]) => t.map((x) => x.pfl);
/** a stranger's market in which a small position is soon below its margin */
const tight = { imBps: 5_000n, mmBps: 4_950n };
const crankIx = (w: World, x: Launched) => FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: x.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator });
const halt = (w: World, x: Launched, on = true) => w.must([FR.setHalt(w.ids.feed_relay, { cfg: x.relay, guardian: w.owner.publicKey, halt: on })], [w.owner]);
const open = (w: World, t: Trader) => w.P(t).legs.filter((x) => x.rawBasis > 0n), age = (w: World, x: Launched) => BigInt(w.slot) - w.M(x.market).lastOracleSlot;

interface Stage { w: World; f: Feed[]; l: Launched[]; own: Trader[]; user: Trader[]; k: Keeper; maker: Trader }
/** BTC, ETH and SOL with their buffers, `n` takeover portfolios for them and `u` for the markets of users */
async function stage(n = 2, u = 2, w = new World(), env: Record<string, string> = {}): Promise<Stage> {
  const f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: n }, () => w.taker(50_000n * U)), user = Array.from({ length: u }, () => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user), env }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U); return { w, f, l, own, user, k, maker: w.trader(1_000_000n * U) };
}
/** `n` markets of a stranger on `feed`, in each of them one small long of his just at its initial margin */
async function dust(s: Stage, n: number, feed = s.f[0], relay: Partial<FR.InitRelayParams> = {}): Promise<Launched[]> {
  const { w, k } = s, own = Array.from({ length: n }, () => w.launch(feed, { terms: tight, relay })); let maker!: Trader; await w.run(k, 120_000, () => own.every((x) => w.M(x.market).markPrice > 0n));
  own.forEach((x, i) => { if (i % 8 === 0) maker = w.trader(100n * U); w.trade(x.market, w.trader(5_010_000n), maker, U / 10n); }); return own;
}
interface Result { takeovers: number; left: number; liquidations: number; buffer: number; status: string; seconds: number; longest: number }
/** `n` traders of a stranger's market, all just below their margin when the guardian pauses it: they are in trouble for good, and nobody can help them */
async function stuck(s: Stage, n: number, pause = true): Promise<Launched> {
  const { w, k } = s, x = w.launch(s.f[1], { terms: tight }); await w.run(k, 20_000); let maker!: Trader; for (let i = 0; i < n; i++) { if (i % 100 === 0) maker = w.trader(2_000n * U); w.trade(x.market, w.trader(5_010_000n), maker, U / 10n); }
  w.post(s.f[1], 97_500_000n); for (let i = 0; i < 60 && w.M(x.market).markPrice > 98_500_000n; i++) { w.pass(800); w.must([crankIx(w, x)]); } if (pause) halt(w, x); w.fault = (m, a) => (m === "sendTransaction" && w.takes(m, [a[0]]).length ? "taken" : undefined); await w.run(k, 60_000); w.fault = () => undefined; /* (nobody is taken over before the keeper has seen the pause) */ assert.ok(k.liquidator.risk.size >= (n * 9) / 10, `the case: ${k.liquidator.risk.size} in trouble`); return x;
}
/** the trader who is measured */
async function fall(s: Stage, c: any, pct = 86n, ms = 1_500_000): Promise<Result> {
  const { w, k } = s, v = w.trader(1_000n * U), btc = s.l[0].market; w.trade(btc, v, s.maker, 90n * U); const n = ops(w, "percolator:12").length, buf = w.M(btc).buffer, base = s.f[0].price, to = (base * pct) / 100n, t0 = w.ms, from = w.lines.length;
  let late = 0, longest = 0; w.post(s.f[0], to); await w.run(k, ms, () => { const t = k.liquidator.risk.get(v.pfl.toBase58()); late = t ? w.ms - t.sinceMs : 0; longest = Math.max(longest, late); return w.M(btc).markPrice === to; }); const seconds = (w.ms - t0) / 1000; await w.run(k, 20_000);
  const m = w.M(btc), lines = w.lines.slice(from).filter((x) => x.includes(v.pfl.toBase58())), r = { takeovers: lines.filter((x) => x.includes(" TAKEN OVER ")).length, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, liquidations: ops(w, "percolator:12").length - n, buffer: Number(buf - m.buffer) / 1e6, status: m.statusName, seconds, longest: longest / 1000 };
  c.diagnostic(JSON.stringify(r)); for (const x of lines.filter((y) => /AT RISK/.test(y)).slice(-2)) c.diagnostic(x.slice(0, 300)); return r;
}
const saved = (r: Result) => { assert.ok(r.takeovers > 0, "no takeover on BTC"); assert.equal(r.liquidations, 0); assert.equal(r.buffer, 0); assert.equal(r.status, "Active"); assert.ok(r.left > 45, `he keeps ${r.left}`); };
/** no takeover portfolio of the manifest's markets has anything of a user's market */
const clean = (s: Stage) => { const mine = new Set(s.l.map((x) => x.market.toBase58())); for (const t of s.own) for (const x of s.w.P(t).legs) assert.ok(mine.has(mkt(x)), "a stranger's position is in a portfolio of our own markets"); assert.equal(s.w.conserved(), 0n); };

T("CONTROL nobody else is there", async (c) => { const s = await stage(); saved(await fall(s, c)); clean(s); });

T("PLACES a stranger's dust in 16 markets", async (c) => { const s = await stage(); await dust(s, 16); s.w.post(s.f[0], 97_500_000n); await s.w.run(s.k, 600_000, () => [...s.own, ...s.user].every((x) => s.w.P(x).legs.length === 8)); saved(await fall(s, c)); clean(s); });

T("STALE markets of a stranger whose price he alone kept alive, until we held his positions", async (c) => {
  // a pushed price is 3 s old when it lands, and these relays take nothing older than 1 s; the stranger posts a newer one himself
  const w = new World(), post = w.post.bind(w); w.post = (f: Feed, price: bigint, own?: boolean) => { post(f, price); const x = w.get(f.key)!; x.data.writeBigInt64LE(w.unix - (own ? 0n : 3n), 93); w.set(f.key, x.data, x.owner, x.lamports); };
  const s = await stage(2, 2, w), own = [0, 1].map(() => w.launch(s.f[0], { terms: tight, relay: { maxSourceAge: 1n } })), alive = () => { (w.post as any)(s.f[0], s.f[0].price, true); for (const x of own) w.send([crankIx(w, x)]); };
  await w.run(s.k, 60_000, () => { alive(); return own.every((x) => w.M(x.market).markPrice > 0n && s.k.served.has(x.market.toBase58())); }); const maker = w.trader(100n * U); for (const x of own) w.trade(x.market, w.trader(5_010_000n), maker, U / 10n);
  w.post(s.f[0], 97_500_000n); await w.run(s.k, 200_000, () => { alive(); return s.own.every((x) => w.P(x).legs.length > 0); }); await w.run(s.k, 300_000); assert.ok(own.every((x) => age(w, x) > 600n)); saved(await fall(s, c)); clean(s);
});

T("PAUSE the guardian pauses two markets of a stranger in which we hold positions", async (c) => {
  const s = await stage(), { w } = s, own = await dust(s, 2); w.post(s.f[0], 97_500_000n); await w.run(s.k, 200_000, () => own.every((x) => [...s.own, ...s.user].some((t) => open(w, t).some((l) => l.market.equals(x.market)))));
  assert.ok(own.every((x) => [...s.own, ...s.user].some((t) => open(w, t).some((l) => l.market.equals(x.market)))), "the case: we hold something in both"); for (const x of own) halt(w, x); await w.run(s.k, 300_000); assert.ok(own.every((x) => age(w, x) > 600n)); saved(await fall(s, c)); clean(s);
});

T("MIXED a trader in BTC and in a paused market of a stranger: his BTC position is taken over by the portfolios of BTC, the other one by nobody's of ours", async (c) => {
  const s = await stage(), { w, k } = s, x = w.launch(s.f[1]); await w.run(k, 20_000); const t = w.trader(1_100n * U); w.trade(x.market, t, w.trader(5_000n * U), 10n * U); w.trade(s.l[0].market, t, s.maker, 85n * U); await w.run(k, 10_000); halt(w, x); await w.run(k, 330_000); assert.ok(age(w, x) > 600n, "the case: his other market has an old price");
  w.post(s.f[0], 88_000_000n); await w.run(k, 900_000, () => w.M(s.l[0].market).markPrice === 88_000_000n); await w.run(k, 20_000); const took = w.lines.filter((y) => y.includes("TAKEN OVER BTC") && y.includes(t.pfl.toBase58())).length; c.diagnostic(`${took} takeovers`); assert.ok(took > 0, w.lines.slice(-5).join("\n"));
  assert.equal(ops(w, "percolator:12").length, 0); assert.equal(open(w, t).filter((l) => l.market.equals(x.market)).length, 1); clean(s);
});

T("MIXED2 a trader in BTC and in a user's market who loses on both: each of his positions goes to a portfolio of its own class", async (c) => {
  const s = await stage(), { w, k } = s, x = w.launch(s.f[1]), btc = s.l[0].market; await w.run(k, 20_000); w.buffer(x.market, 100n * U); const t = w.trader(1_000n * U); w.trade(x.market, t, w.trader(5_000n * U), 9n * U); w.trade(btc, t, s.maker, 80n * U); w.post(s.f[0], 88n * U);
  await w.run(k, 900_000, () => ops(w, "percolator:15").length > 1); w.post(s.f[0], w.M(btc).markPrice); w.post(s.f[1], 99n * U); await w.run(k, 200_000); const took = w.lines.filter((y) => y.includes(" TAKEN OVER ") && y.includes(t.pfl.toBase58())), on = (n: string) => took.filter((y) => y.includes(`TAKEN OVER ${n}`)).length; c.diagnostic(`BTC ${on("BTC")}, user's market ${on(x.market.toBase58().slice(0, 8))}`);
  assert.ok(on("BTC") > 0); assert.ok(on(x.market.toBase58().slice(0, 8)) > 0); assert.equal(ops(w, "percolator:12").length, 0); assert.ok(s.user.some((u) => open(w, u).some((l) => l.market.equals(x.market)))); assert.ok(s.user.every((u) => open(w, u).every((l) => !l.market.equals(btc)))); clean(s);
});

T("BEFORE a portfolio that holds a user's position from before the change: it gets no further one, the clean one is used, and the health file says it", async (c) => {
  const s = await stage(), { w, k } = s, x = w.launch(s.f[1]), y = w.launch(s.f[1], { terms: tight }), z = w.trader(20n * U); await w.run(k, 20_000); w.trade(x.market, s.own[0], w.trader(100n * U), U / 10n); w.trade(y.market, w.trader(5_010_000n), z, U / 10n);
  await w.run(k, 20_000); halt(w, x); w.post(s.f[1], 97_500_000n); await w.run(k, 330_000); assert.ok(age(w, x) > 600n); saved(await fall(s, c)); assert.equal(open(w, s.own[0]).length, 1); assert.ok(open(w, s.own[1]).every((l) => l.market.equals(s.l[0].market))); assert.match(k.health().reasons.join(), /holds a position in a user's market/);
});

T("SIDES two small longs in trouble in the same second do not use up both portfolios of BTC: a short is still taken over later", async () => {
  const s = await stage(), { w, k } = s, btc = s.l[0].market; for (let i = 0; i < 2; i++) w.trade(btc, w.trader(1_010_000n), s.maker, U / 10n); w.post(s.f[0], 94_000_000n); await w.run(k, 400_000, () => w.M(btc).markPrice === 94_000_000n); await w.run(k, 30_000);
  const short = w.trader(1_000n * U); w.trade(btc, s.maker, short, 95n * U); w.post(s.f[0], 108_000_000n); await w.run(k, 1_500_000, () => w.M(btc).markPrice === 108_000_000n); await w.run(k, 20_000);
  assert.ok(w.lines.some((x) => x.includes("TAKEN OVER BTC short") && x.includes(short.pfl.toBase58())), w.lines.filter((x) => x.includes("AT RISK")).slice(-2).join("\n")); assert.equal(ops(w, "percolator:12").length, 0); clean(s);
});

T("OURS one of our own markets is paused while its positions are in our portfolios: with a portfolio for each market and side the BTC trader is still taken over", async (c) => {
  const s = await stage(6), { w, k } = s, sol = s.l[2].market; w.trade(sol, w.trader(100n * U), s.maker, 9n * U); w.trade(sol, s.maker, w.trader(100n * U), 9n * U); w.post(s.f[2], 93_500_000n); await w.run(k, 400_000, () => w.M(sol).markPrice === 93_500_000n); w.post(s.f[2], 107_000_000n); await w.run(k, 600_000, () => w.M(sol).markPrice === 107_000_000n); await w.run(k, 10_000);
  assert.equal(s.own.filter((t) => open(w, t).some((l) => l.market.equals(sol))).length, 2, "the case: we hold both sides"); halt(w, s.l[2]); await w.run(k, 330_000); assert.ok(age(w, s.l[2]) > 600n); saved(await fall(s, c)); clean(s);
});

/** a trader on both: his debts on BTC and on a stranger's market grow within the same seconds, while others crank, then that market is paused */
async function shield(s: Stage, theirs = 18n, ours = 70n, on = 2, x = s.w.launch(s.f[1])): Promise<{ v: Trader; x: Launched }> {
  const { w, k } = s, btc = s.l[0].market; await w.run(k, 20_000); const v = w.trader(1_000n * U); w.trade(x.market, v, w.trader(50_000n * U), theirs * U); w.trade(btc, v, s.maker, ours * U); await w.run(k, 30_000);
  w.post(s.f[1], 80n * U); w.post(s.f[0], 80n * U); const both = () => new Map([x.market, btc].map((m) => [m.toBase58(), w.M(m)])); for (let i = 0; i < 400; i++) { const c = check(w.P(v), both(), BigInt(w.slot)); if (c.state === "broke" && c.risk.length === on) break; w.pass(800); w.must([crankIx(w, x)]); w.must([crankIx(w, s.l[0])]); }
  assert.equal(check(w.P(v), both(), BigInt(w.slot)).risk.length, on, "the case: where he owes more than he has"); halt(w, x); return { v, x };
}
for (const old of [false, true]) T(`SHIELD${old ? "2" : ""} a trader who is broke on BTC and on a stranger's paused market${old ? ", whose price is too old by now" : ""}: his debt on BTC is closed all the same`, async (c) => {
  const s = await stage(0, 0), { w, k } = s, btc = s.l[0].market, { v } = await shield(s); if (old) for (let i = 0; i < 330; i++) { w.pass(800); if (i % 100 === 0) w.must([crankIx(w, s.l[0])]); }
  await w.run(k, 60_000, () => ops(w, "percolator:12").length > 0); c.diagnostic(`buffer paid ${1_000 - Number(w.M(btc).buffer) / 1e6}; ${w.lines.filter((y) => /AT RISK|ALARM|LIQUIDATE/.test(y)).slice(-2).join(" || ").slice(0, 600)}`);
  assert.equal(ops(w, "percolator:12").length, 1); assert.equal(open(w, v).length, 0); assert.equal(w.M(btc).statusName, "Active"); assert.equal(ops(w, "percolator:14").length, old ? 1 : 0); assert.equal(w.conserved(), 0n);
});

T("SHIELD3 a trader with a loss on BTC who is broke on a stranger's market whose price is too old: he is closed, so that the winners on BTC can be paid", async () => {
  const s = await stage(0, 0), { w, k } = s, btc = s.l[0].market, { v } = await shield(s, 75n, 10n, 1); for (let i = 0; i < 330; i++) { w.pass(800); if (i % 100 === 0) w.must([crankIx(w, s.l[0])]); }
  const pool = w.M(btc).realizedPool; await w.run(k, 60_000, () => ops(w, "percolator:12").length > 0); assert.equal(ops(w, "percolator:12").length, 1, w.lines.slice(-4).join("\n")); assert.ok(w.M(btc).realizedPool > pool, "his loss on BTC was not collected"); assert.equal(w.M(btc).buffer, 1_000n * U); assert.equal(w.M(btc).statusName, "Active"); assert.equal(w.conserved(), 0n);
});

T("CUT 200 markets of a stranger with $2 of positions each: BTC, ETH and SOL are still served", async () => {
  const s = await stage(1), { w, k } = s, own = Array.from({ length: 200 }, () => w.launch(s.f[1])); await w.run(k, 900_000, () => own.every((x) => w.M(x.market).markPrice > 0n)); let a!: Trader, b!: Trader;
  own.forEach((x, i) => { if (!w.M(x.market).markPrice) w.must([crankIx(w, x)]); if (i % 8 === 0) { a = w.trader(20n * U); b = w.trader(20n * U); } w.trade(x.market, a, b, U / 50n); }); await w.run(k, 600_000); assert.equal(k.cut, 3); for (const x of s.l) { assert.ok(k.served.has(x.market.toBase58()), `${x.feed.name} is not served`); assert.ok(age(w, x) <= 600n); }
});
for (const n of [150, 200]) T(`CUT${n} BTC with $100 of positions next to ${n} launched markets with $200 each: its price follows the feed, its users can close, and nobody can end it`, async (c) => {
  const w = new World(), btc = w.feed("BTC", 100n * U), off = w.launch(btc), k = w.keeper({ official: { BTC: off }, takers: [w.taker(50_000n * U).pfl] }), maker = w.trader(100_000n * U), user = w.trader(100n * U); await w.run(k, 20_000); w.buffer(off.market, 1_000n * U); w.trade(off.market, user, maker, U); await w.run(k, 20_000);
  const own = Array.from({ length: n }, () => w.launch(btc)); await w.run(k, 240_000); let a!: Trader, b!: Trader; own.forEach((x, i) => { if (i % 8 === 0) { a = w.trader(2_000n * U); b = w.trader(2_000n * U); } if (!w.M(x.market).markPrice) w.must([crankIx(w, x)]); w.trade(x.market, a, b, 2n * U); });
  await w.run(k, 60_000); w.post(btc, 97n * U); await w.run(k, 600_000); assert.ok(k.served.has(off.market.toBase58()), "BTC is not served"); assert.equal(w.M(off.market).markPrice, 97n * U); assert.ok(age(w, off) <= 600n, `${age(w, off)} slots old`);
  const bob = w.trader(1_000n * U), r = w.send(w.tradeIxs(off.market, bob, user, U / 2n), [user.kp, bob.kp]); assert.ok(r.ok, `the user cannot close: ${r.code}`); const end = w.send([core.startWindDown(w.ids.percolator, { market: off.market })]); assert.equal(end.ok, false, "a stranger ended BTC"); assert.equal(w.M(off.market).statusName, "Active"); c.diagnostic(`served ${k.served.size}, cut ${k.cut}`);
});

T("SEEN a pause of BTC and its end are seen within seconds, however many markets others launched", async (c) => {
  const s = await stage(1), { w, k } = s; for (let i = 0; i < 400; i++) w.launch(s.f[1]); await w.run(k, 300_000); const t = w.trader(1_000n * U); w.trade(s.l[0].market, t, s.maker, 10n * U); await w.run(k, 30_000);
  const wait = async (on: boolean) => { halt(w, s.l[0], on); const t0 = w.ms; await w.run(k, 400_000, () => k.served.get(s.l[0].market.toBase58())?.halted === on); return (w.ms - t0) / 1000; }, a = await wait(true); await w.run(k, 30_000); const b = await wait(false); c.diagnostic(`pause seen after ${a} s, its end after ${b} s`); assert.ok(a <= 20, `${a} s`); assert.ok(b <= 15, `${b} s`);
});
T("START a keeper that starts with a failed read serves our own markets first, not 300 launched ones", async (c) => {
  const s = await stage(1), { w } = s; for (let i = 0; i < 300; i++) w.launch(s.f[1]); const k = w.keeper({ official: Object.fromEntries(s.l.map((x) => [x.feed.name, x])), takers: keys(s.own) }); let n = 0, slow = w.frozen(); void slow; w.fault = (m, a) => (m === "getMultipleAccounts" && n++ < 1 ? { context: { slot: w.slot - 40 }, value: a[0].map((x: any) => (w.launched.some((y) => y.relay.equals(x)) ? null : w.get(x))) } : undefined);
  const t0 = w.ms; await w.run(k, 300_000, () => s.l.every((x) => k.served.has(x.market.toBase58()))); c.diagnostic(`${(w.ms - t0) / 1000} s`); assert.ok(w.ms - t0 <= 15_000);
});

T("CROWD 700 portfolios of a stranger that nobody can help (their market is paused): the BTC trader is acted on as fast as without them", async (c) => {
  const s = await stage(); await stuck(s, 700);
  const r = await fall(s, c); c.diagnostic(`${JSON.stringify(s.w.requests(60_000))}, budget ${Math.round(s.k.chain.bucket.fill * 100)} %`); saved(r); assert.ok(r.seconds <= 770, `the price needed ${r.seconds} s`); assert.ok(r.longest <= 12, `he waited ${r.longest} s`); assert.equal(s.w.conserved(), 0n);
});

T("POISON 190 markets of a stranger with positions, whose price cranks are all refused: BTC follows its feed as fast as without them", async (c) => {
  const seconds: number[] = []; for (const n of [0, 190]) {
    const s = await stage(1), { w, k } = s, meme = w.feed("MEME", 100n * U), own = Array.from({ length: n }, () => w.launch(meme, { relay: { maxConfBps: 50n } })); await w.run(k, 600_000, () => n > 0 && own.every((x) => w.M(x.market).markPrice > 0n)); let a!: Trader, b!: Trader; own.forEach((x, i) => { if (!w.M(x.market).markPrice) w.must([crankIx(w, x)]); if (i % 8 === 0) { a = w.trader(200n * U); b = w.trader(200n * U); } w.trade(x.market, a, b, U / 20n); });
    const v = w.trader(1_000n * U); w.trade(s.l[0].market, v, s.maker, 20n * U); await w.run(k, 60_000); const unsure = () => { w.post(meme, 80n * U); const x = w.get(meme.key)!; x.data.writeBigUInt64LE(U, 81); w.set(meme.key, x.data, x.owner, x.lamports); }; meme.live = false; unsure();
    w.post(s.f[0], 95n * U); const t0 = w.ms, r0 = k.stats.rounds; let i = 0; await w.run(k, 900_000, () => { if (++i % 10 === 0) unsure(); return w.M(s.l[0].market).markPrice === 95n * U; }); const sec = (w.ms - t0) / 1000; seconds.push(sec); c.diagnostic(`${n} markets: 5 % in ${sec} s, ${k.stats.rounds - r0} rounds, ${JSON.stringify(w.requests(60_000))}, budget ${Math.round(k.chain.bucket.fill * 100)} %`); assert.equal(w.M(s.l[0].market).markPrice, 95n * U);
  } assert.ok(seconds[1] <= seconds[0] * 1.25, seconds.join(" against "));
});

T("HOT one trader of a stranger's market whom nobody can help does not use up the request budget, nor turn the health code to 2; the losers of BTC are refreshed", async (c) => {
  const s = await stage(1, 1, undefined, { LEAN_USER_CAP_USD: "0" }), { w, k } = s; await stuck(s, 1, false); await w.run(k, 600_000);
  const n = Object.values(w.requests(300_000)).reduce((a, b) => a + b, 0) / 5; c.diagnostic(`${n} requests/min, budget ${Math.round(k.chain.bucket.fill * 100)} %, health ${k.health().code} ${k.health().reasons.join(" / ").slice(0, 300)}`); assert.ok(n <= 50, `${n} requests/min`); assert.ok(k.chain.bucket.fill >= 0.35); assert.ok(k.health().code < 2);
  const loser = w.trader(1_000n * U), winner = w.trader(1_000n * U); w.trade(s.l[0].market, loser, winner, 40n * U); w.post(s.f[0], 98n * U); const before = w.P(loser).capital + w.P(loser).totalLockedMm; await w.run(k, 240_000, () => w.P(loser).capital + w.P(loser).totalLockedMm < before - 60n * U); assert.ok(w.P(loser).capital + w.P(loser).totalLockedMm < before - 60n * U, "the loss on BTC was not booked, so its gains cannot be paid"); assert.equal(w.conserved(), 0n);
});

T("OURS a market of the manifest that is not served for a while is never wound down, and is served again", async () => { // regression: a wrong guardian (or a bad read) took it off the list for good, and then it counted as nobody's
  const s = await stage(0, 0), { w, k } = s, [btc, eth] = s.l, { v } = await shield(s, 18n, 70n, 2, eth); halt(w, eth, false); const rc = w.get(eth.relay)!, was = Buffer.from(rc.data); rc.data.fill(7, 168, 200); w.set(eth.relay, rc.data, rc.owner, rc.lamports);
  for (let i = 0; i < 330; i++) { w.pass(800); if (i % 100 === 0) w.must([crankIx(w, btc)]); } assert.ok(age(w, eth) > 600n, "the case: its price is too old"); await w.run(k, 60_000); assert.ok(!k.served.has(eth.market.toBase58()), "the case");
  assert.equal(w.M(eth.market).statusName, "Active", "ETH was wound down"); assert.equal(ops(w, "percolator:14").length, 0); assert.ok(k.liquidator.stats.broke > 0, "the case: he waits");
  w.set(eth.relay, was, rc.owner, rc.lamports); await w.run(k, 120_000, () => ops(w, "percolator:12").length > 0); assert.ok(k.served.has(eth.market.toBase58()), "served again"); assert.equal(open(w, v).length, 0, "and he is closed"); assert.equal(w.M(eth.market).statusName, "Active");
});
T("OLDFEED nothing is bought in a user's market whose feed has stopped, also while its last mark still counts as young", async () => { // regression: the mark was compared with a feed price of the same age
  const s = await stage(1, 1), { w, k } = s, x = w.launch(s.f[1], { terms: tight }); await w.run(k, 20_000); const v = w.trader(5_010_000n); w.trade(x.market, v, w.trader(100n * U), U / 10n);
  w.post(s.f[1], 97_500_000n); while (w.M(x.market).markPrice > 98_500_000n) { w.pass(800); w.must([crankIx(w, x)]); } s.f[1].live = false; w.pass(75_000); assert.ok(age(w, x) < 600n, "the case: the mark is young");
  await w.run(k, 40_000); assert.equal(ops(w, "percolator:15").length, 0, w.lines.slice(-6).join("\n")); assert.match(k.liquidator.risk.get(v.pfl.toBase58())?.why ?? "", /no young price/);
  s.f[1].live = true; w.post(s.f[1], 97_500_000n); await w.run(k, 60_000, () => ops(w, "percolator:15").length > 0); assert.ok(ops(w, "percolator:15").length > 0, "with a price he is taken over");
});
T("CONTROLLERS of users' markets are not cranked with the last SOL, and those of our own go on", async () => { // regression: their cranks did not ask for the purse of users, nor for the SOL
  const s = await stage(1, 1), { w, k } = s, x = w.launch(s.f[1]); await w.run(k, 20_000); w.controller(s.l[0], 10_000n * U); w.controller(x, 10_000n * U);
  const cranks = (l: Launched) => w.landed.filter((q) => q.ok && q.ops.includes("risk_controller:2") && q.keys.includes(l.market.toBase58())).length; const sol = (n: number) => w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, n); sol(5e7); await w.run(k, 200_000);
  assert.ok(cranks(s.l[0]) > 0, "ours"); assert.equal(cranks(x), 0, "theirs with the last SOL"); sol(1e9); await w.run(k, 300_000, () => cranks(x) > 0); assert.ok(cranks(x) > 0, "theirs with SOL");
  assert.equal(w.landed.filter((q) => q.keys.includes(x.market.toBase58()) && q.ops.includes("risk_controller:2") && q.keys.includes(s.l[0].market.toBase58())).length, 0, "never in one transaction with ours");
});
