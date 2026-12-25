/**
 * A hundred traders and more below their margin at once while the price falls as fast as the relay lets it (a stranger moves it in every slot: 3 bps, 167 slots from the margin to broke), on the budget of a free gateway (2 requests a second), and somebody who spoils it (docs/lean-keeper-rewrite.md, "How
 * many at once"). In every case: nobody is closed, no buffer pays, the books are exact.
 */
import assert from "node:assert/strict";
import { FR, SLOT, U, World, core, mkt, test, type Launched, type Trader } from "./world.js";
import type { Keeper } from "../keeper.js";
import { keyOf } from "../core.js";
import { FAR, check, inTrouble, slotsLeft } from "../plan.js";
import { planTakeover } from "../fixtures/take.js";
const T = (n: string, f: (c: any) => Promise<void>) => test(n, { timeout: 1_500_000 }, f), keys = (t: Trader[]) => t.map((x) => x.pfl), id = (t: Trader) => t.pfl.toBase58(), tight = { imBps: 5_000n, mmBps: 4_950n };
interface Stage { w: World; l: Launched[]; own: Trader[]; user: Trader[]; k: Keeper; maker: Trader; make: () => Keeper; open: (usd: number, on?: number[], pct?: number) => Trader; crowd: Trader[] }
/** BTC, ETH and SOL with takeover portfolios of $1,000,000; `open`: a trader with so many dollars on each of these markets and a margin of `pct` % of it all */
async function stage(perMin = 120): Promise<Stage> {
  const w = new World(), l = ["BTC", "ETH", "SOL"].map((x) => w.launch(w.feed(x, 100n * U))), own = Array.from({ length: 6 }, () => w.taker(1_000_000n * U)), user = [0, 1].map(() => w.taker(50_000n * U)), maker = w.trader(50_000_000n * U), crowd: Trader[] = [];
  const make = () => w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user), env: { LEAN_RPC_PER_MIN: String(perMin) } }), k = make(); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 10_000n * U);
  return { w, l, own, user, k, maker, make, crowd, open: (usd, on = [0], pct = 11.3) => { const t = w.trader(BigInt(Math.round(usd * on.length * pct * 1e4))); for (const i of on) w.trade(l[i].market, t, maker, BigInt(Math.round(usd * 1e4))); return t; } };
}
/** a stranger moves the mark in every slot from now on */
function push(w: World, x: Launched, until: () => boolean): void { const go = () => { if (until()) return; w.send([FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: x.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator })]); w.later.push({ ms: w.ms + SLOT, f: go }); }; w.later.push({ ms: w.ms + SLOT, f: go }); }
/** the price of these markets falls to `to`; what came of it for `crowd` */
async function fall(c: any, s: Stage, o: { on?: number[]; to?: bigint; least?: number; run?: (ms: number, done: () => boolean) => Promise<unknown>; more?: object } = {}): Promise<void> {
  const { w, l, crowd } = s, on = o.on ?? [0], to = (o.to ?? 88n) * U, from = w.lines.length, sent0 = w.landed.length, buf = l.map((x) => w.M(x.market).buffer), t0 = w.ms, calls = w.calls.length; let most = 0, over = false, least = FAR; const markets = () => new Map(l.map((x) => [x.market.toBase58(), w.M(x.market)])), official = new Set(l.map((x) => x.market.toBase58())); const slot0 = w.slot; for (const i of on) { w.post(l[i].feed, to); push(w, l[i], () => over || w.M(l[i].market).markPrice <= to); }
  const done = () => { most = Math.max(most, s.k.liquidator.stats.inTrouble); const m = new Map([...s.k.markets, ...markets()]); for (const t of crowd) { const q = check(w.P(t), m, BigInt(w.slot)); if (inTrouble(q)) least = Math.min(least, q.state === "broke" ? 0 : slotsLeft(q.after ?? q.p, m, (x) => official.has(x))); } return on.every((i) => w.M(l[i].market).markPrice <= to || w.M(l[i].market).status !== core.STATUS.ACTIVE); }; await (o.run ?? ((ms, f) => w.run(s.k, ms, f)))(3_000_000, done); const seconds = (w.ms - t0) / 1000, slots = w.slot - slot0; over = true; w.fault = () => undefined; await w.run(s.k, 20_000);
  const minutes = Array.from({ length: Math.floor(seconds / 60) }, (_, i) => w.calls.slice(calls).filter((x: any) => x.ms >= t0 + i * 60_000 && x.ms < t0 + (i + 1) * 60_000).length), lines = w.lines.slice(from), landed = w.landed.slice(sent0), names = new Set(crowd.map((t) => id(t).slice(0, 6))), closed = lines.filter((x) => { const m = /LIQUIDATE (\w{6})/.exec(x); return m && names.has(m[1]); }).length, paid = l.map((x, i) => Number(buf[i] - w.M(x.market).buffer) / 1e6), tx = landed.filter((x) => x.ok && x.ops.includes("percolator:15")), takes = tx.reduce((n, x) => n + x.ops.filter((q) => q === "percolator:15").length, 0);
  c.diagnostic(JSON.stringify({ traders: crowd.length, seconds, slots, mostInTrouble: most, takeovers: takes, transactions: tx.length, inOne: +(takes / Math.max(1, tx.length)).toFixed(1), failedOnChain: landed.filter((x) => !x.ok).length, refused: lines.filter((x) => x.includes("REFUSED") && !x.includes("CRANK")).length, requestsASecond: +((w.calls.length - calls) / seconds).toFixed(2), leastSlotsLeft: least, byMinute: minutes, closed, bufferPaid: paid, ...o.more }));
  assert.ok(most > crowd.length / 2, `the case: ${most} in trouble at once`); assert.equal(w.conserved(), 0n); assert.equal(closed, 0, "closed"); assert.ok(least >= (o.least ?? 40), `somebody had only ${least} slots left`); assert.ok(paid.every((x) => x <= 0), `the buffers paid ${paid}`); for (const x of l) assert.equal(w.M(x.market).statusName, "Active"); for (const t of crowd) assert.ok(w.P(t).legs.some((g) => g.rawBasis > 0n), "nothing is left of somebody's position");
}
const many = (n: number, f: () => Trader): Trader[] => Array.from({ length: n }, f);

T("LIMIT 320 with $1,000 cross their margin in the same second (the limit for 2 requests a second)", async (c) => { const s = await stage(); s.crowd.push(...many(320, () => s.open(1_000))); await s.w.run(s.k, 60_000); await fall(c, s); });
T("COMMON 100 with $1,000 on each of BTC, ETH and SOL, which fall together: three takeovers for each of them at a time", async (c) => { const s = await stage(); s.crowd.push(...many(100, () => s.open(1_000, [0, 1, 2]))); await s.w.run(s.k, 60_000); await fall(c, s, { on: [0, 1, 2] }); });
for (const [n, few, usd, perMin] of [[60, 8, 20_000, 120], [30, 8, 20_000, 60]]) T(`FEW${n} ${few} with $1,000 on BTC beside ${n} with $${usd} on ETH and ${n} on SOL, all falling, on ${perMin} requests a minute: the few get their transaction`, async (c) => {
  const s = await stage(perMin); for (const on of [1, 2]) s.crowd.push(...many(n, () => s.open(usd, [on]))); s.crowd.push(...many(few, () => s.open(1_000))); await s.w.run(s.k, 60_000); await fall(c, s, { on: [0, 1, 2] });
});
for (const [n, perMin] of [[150, 120], [180, 1_500]]) T(`GAINED${n} everybody has a small gain on SOL that is not paid yet and does not save him; ${n} with $5,000 and 8 with $1,000, ${perMin} requests a minute`, async (c) => {
  const s = await stage(perMin), open = (usd: number) => { const t = s.open(usd); s.w.trade(s.l[2].market, t, s.maker, BigInt(Math.round(usd * 0.03 * 1e4))); return t; }; s.crowd.push(...many(n, () => open(5_000)), ...many(8, () => open(1_000))); await s.w.run(s.k, 60_000); s.w.post(s.l[2].feed, 106n * U); await fall(c, s);
});
T("LATE five accounts, a little nearer to their margin than 150 honest traders, each change after the node has accepted a transaction with them and before it lands: they pay in a little, or close a small position elsewhere", async (c) => {
  const s = await stage(), { w } = s, friend = w.trader(100_000n * U), y = many(7, () => null as any).map(() => w.launch(s.l[1].feed)); await w.run(s.k, 60_000, () => y.every((x) => w.M(x.market).markPrice > 0n)); s.crowd.push(...many(150, () => s.open(1_000)));
  const bad = many(5, () => { const t = s.open(1_300, [0], 11.2); for (const x of y) w.trade(x.market, t, friend, U / 100n); return t; }), left = new Map(bad.map((t) => [id(t), [...y]])); await w.run(s.k, 60_000); w.lag = 3; let trips = 0;
  w.fault = (m, a) => { if (m === "sendTransaction") for (const x of w.takes(m, [a[0]])) { const t = bad.find((b) => id(b) === x.victim), q = t && left.get(x.victim); if (!t || !q) continue; const i = bad.indexOf(t); w.later.push({ ms: w.ms + SLOT, f: () => { trips++; const z = i % 2 ? q.pop() : undefined; if (z) w.send(w.tradeIxs(z.market, friend, t, U / 100n), [friend.kp, t.kp]); else w.deposit(t.pfl, 3n * U); } }); } return undefined; };
  const more = { get trips() { return trips; } }; await fall(c, s, { more }); assert.ok(trips >= 15, `the case: ${trips} times`); assert.ok(w.landed.some((x) => !x.ok), "the case: none failed on chain");
});
/** a node that answers `perSec` requests a second, with 20 in store, and refuses the rest */
const gateway = (w: World, perSec = 2) => { let tokens = 20, at = w.ms, n = 0; w.fault = () => { tokens = Math.min(20, tokens + ((w.ms - at) * perSec) / 1_000); at = w.ms; if (tokens < 1) { n++; throw new Error("429 Too Many Requests"); } tokens--; return undefined; }; return { get no() { return n; } }; };
T("GATE_ONE the same 320 on a node that refuses everything above 2 requests a second: nothing is saved up", async (c) => { const s = await stage(); s.crowd.push(...many(320, () => s.open(1_000))); const more = gateway(s.w); await s.w.run(s.k, 60_000); await fall(c, s, { more }); });
T("GATE_THREE the same 100 on three markets on such a node", async (c) => { const s = await stage(); s.crowd.push(...many(100, () => s.open(1_000, [0, 1, 2]))); const more = gateway(s.w); await s.w.run(s.k, 60_000); await fall(c, s, { on: [0, 1, 2], more }); });
T("MIXED 200 with $1,000 and 200 of sizes from $100 to $300,000, each of these with 0.5 % more or less margin", async (c) => { const s = await stage(); s.crowd.push(...many(200, () => s.open(1_000))); for (let i = 0; i < 200; i++) s.crowd.push(s.open(100 * 3_000 ** ((i * 37 % 200) / 199), [0], 10.8 + (i % 11) / 10)); await s.w.run(s.k, 60_000); await fall(c, s); });
T("SPOILERS six accounts, a little nearer to their margin than 100 honest traders, each closes one of its seven small positions just before a transaction with him is judged", async (c) => {
  const s = await stage(), { w } = s, friend = w.trader(100_000n * U), y = many(7, () => null as any).map(() => w.launch(s.l[1].feed)); await w.run(s.k, 60_000, () => y.every((x) => w.M(x.market).markPrice > 0n)); s.crowd.push(...many(100, () => s.open(1_000)));
  const bad = many(6, () => { const t = s.open(1_300, [0], 11.2); for (const x of y) w.trade(x.market, t, friend, U / 100n); return t; }), left = new Map(bad.map((t) => [id(t), [...y]])); await w.run(s.k, 60_000); let trips = 0;
  w.fault = (m, a) => { for (const x of w.takes(m, a)) { const q = left.get(x.victim), z = q?.pop(), t = bad.find((b) => id(b) === x.victim); if (z && w.send(w.tradeIxs(z.market, friend, t!, U / 100n), [friend.kp, t!.kp]).ok) trips++; } return undefined; };
  const more = { get trips() { return trips; } }; await fall(c, s, { more }); assert.ok(trips >= 20, `the case: ${trips} times`);
});
T("GIFTS a stranger pays 40 of 100 traders just enough to be above their margin, again and again, just before a transaction with them is judged", async (c) => {
  const s = await stage(), { w } = s; s.crowd.push(...many(100, () => s.open(1_000))); await w.run(s.k, 60_000); const some = new Set(s.crowd.slice(0, 40).map(id)), of = new Map(s.crowd.map((t) => [id(t), t])); let gifts = 0;
  w.fault = (m, a) => { for (const x of w.takes(m, a)) if (some.has(x.victim) && gifts < 600) { gifts++; w.deposit(of.get(x.victim)!.pfl, U / 2n); } return undefined; }; const more = { get gifts() { return gifts; } }; await fall(c, s, { more }); assert.ok(gifts > 100);
});
T("RIVAL another liquidator is as fast as we are: before every second request of ours is judged he has taken over the first trader in it", async (c) => {
  const s = await stage(), { w } = s; s.crowd.push(...many(100, () => s.open(1_000))); await w.run(s.k, 60_000); const r = w.trader(5_000_000n * U), of = new Map(s.crowd.map((t) => [id(t), t])), btc = s.l[0].market; let took = 0, turn = 0;
  w.fault = (m, a) => { const [x] = w.takes(m, a), v = x && of.get(x.victim); if (!v || (m === "sendTransaction" && a[1]?.skipPreflight) || ++turn % 2) return undefined; const L = w.P(v), R = w.P(r), p = planTakeover(L, btc.toBase58(), R, new Map([...new Set([...L.legs, ...R.legs].map(mkt))].map((q) => [q, w.M(keyOf(q))])), BigInt(w.slot)); if (!p.ok) return undefined;
    if (w.send([...p.refresh.map((q) => core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: q.who === "loser" ? v.pfl : r.pfl, markets: q.markets.map((g) => g.market) })), core.takeover(w.ids.percolator, { dex: w.dex.publicKey, loserPortfolio: v.pfl, takerPortfolio: r.pfl, taker: r.kp.publicKey, markets: p.passed.map((g) => g.market), market: btc, contracts: p.ask })], [r.kp]).ok) took++; return undefined; };
  const more = { get rival() { return took; } }; await fall(c, s, { more }); assert.ok(took > 20);
});
T("STRANGERS 300 with $1 in trouble in a market of their own, whose price falls as fast, next to 200 with $1,000 on BTC", async (c) => {
  const s = await stage(), { w } = s, feed = w.feed("MEME", 100n * U), x = w.launch(feed, { terms: tight }), other = w.trader(100_000n * U); await w.run(s.k, 60_000, () => w.M(x.market).markPrice > 0n); s.crowd.push(...many(200, () => s.open(1_000))); for (let i = 0; i < 300; i++) w.trade(x.market, w.trader(505_000n), other, U / 100n);
  await w.run(s.k, 60_000); let n = 0; const slide = () => { if (n++ < 300) { w.post(feed, (w.M(x.market).markPrice * 9_985n) / 10_000n); w.later.push({ ms: w.ms + 5 * SLOT, f: slide }); } }; push(w, x, () => n >= 300); slide(); await fall(c, s); const taken = w.lines.filter((q) => q.includes(" TAKEN OVER ") && !/TAKEN OVER BTC/.test(q)).length; c.diagnostic(`${taken} takeovers in the strangers' market`); assert.ok(taken > 0, "users' markets are never left out");
});
T("RESTART the keeper is killed in the middle of a fall with transactions on their way, and another one starts 20 seconds later", async (c) => {
  const s = await stage(), { w } = s; s.crowd.push(...many(150, () => s.open(1_000))); await w.run(s.k, 60_000); w.lag = 4;
  await fall(c, s, { run: async (ms, done) => { const btc = s.l[0].market, start = w.M(btc).markPrice; await w.run(s.k, ms, () => done() || w.M(btc).markPrice < (start * 94n) / 100n); for (let i = 0; i < 25; i++) { w.pass(800); w.send([FR.crank(w.ids.feed_relay, { cfg: s.l[0].relay, market: btc, source: s.l[0].feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, s.l[0].relay)[0], percolator: w.ids.percolator })]); } s.k = s.make(); await w.run(s.k, ms, done); } });
});
T("TWO keepers with the same key at the same time, each with its own rounds", async (c) => {
  const s = await stage(), { w } = s; s.crowd.push(...many(150, () => s.open(1_000))); await w.run(s.k, 60_000); const two = s.make();
  await fall(c, s, { run: async (ms, done) => { const end = w.ms + ms, ks = [s.k, two].map((k, i) => ({ k, at: w.ms + i * 700 })); while (w.ms < end && !done()) { const x = ks[0].at <= ks[1].at ? ks[0] : ks[1]; if (x.at > w.ms) w.pass(x.at - w.ms); const pause = await x.k.round(); await x.k.quiet(); x.at = w.ms + Math.max(400, pause); } } });
});
T("SLOW transactions land after 8 slots, one in ten never does, and the node refuses a fifth of all requests", async (c) => {
  const s = await stage(), { w } = s; s.crowd.push(...many(80, () => s.open(1_000))); await w.run(s.k, 60_000); w.lag = 8; let seed = 7, lost = 0; const r = () => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff);
  w.fault = (m, a) => { if (r() < 0.2) throw new Error("429 Too Many Requests"); if (m === "sendTransaction" && w.takes(m, [a[0]]).length && r() < 0.1) { lost++; return "taken"; } return undefined; }; const more = { get lost() { return lost; } }; await fall(c, s, { more });
});
T("HALF 160 with $1,000 on 60 requests a minute, the setting if none is given", async (c) => { const s = await stage(60); s.crowd.push(...many(160, () => s.open(1_000))); await s.w.run(s.k, 60_000); await fall(c, s); });
T("PAID 1,200 with $1,000 on a node with 25 requests a second", async (c) => { const s = await stage(1_500); s.crowd.push(...many(1_200, () => s.open(1_000))); await s.w.run(s.k, 60_000); await fall(c, s); });
/** what some nodes do (seen on devnet, 25 Dec 2026): in 40 of 100 lists of the portfolios 4 are missing, the bank is the same and there is no error */
const holes = (w: World, first: () => string[] = () => []): { get cut(): number } => { let seed = 11, cut = 0; const r = () => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff); w.list = (rows) => { if (!rows.length || !rows[0].account.owner.equals(w.ids.percolator)) return rows; const out = new Set(first()); if (r() < 0.4) for (let i = 0; i < 4; i++) out.add(rows[Math.floor(r() * rows.length)].pubkey.toBase58()); if (out.size) cut++; return rows.filter((x) => !out.has(x.pubkey.toBase58())); }; return { get cut() { return cut; } }; };
T("HOLES 95 with $1,000, and four portfolios are missing in 40 of 100 lists: nobody is forgotten", async (c) => { const s = await stage(); s.crowd.push(...many(95, () => s.open(1_000))); const more = holes(s.w); await s.w.run(s.k, 90_000); await fall(c, s, { more }); assert.ok(more.cut >= 3, `the case: ${more.cut}`); });
T("UNNAMED a trader opens $50,000 just before the fall, nobody else trades, and the first three lists do not name him: the markets say that somebody is missing", async (c) => {
  const s = await stage(), { w } = s; await w.run(s.k, 90_000); let lists = 0; const more = holes(w, () => (lists++ < 3 ? s.crowd.map(id) : [])); s.crowd.push(s.open(50_000)); await fall(c, s, { more }); assert.ok(lists > 3, `the case: ${lists} lists`);
});
