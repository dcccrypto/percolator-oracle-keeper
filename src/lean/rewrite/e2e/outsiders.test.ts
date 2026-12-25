/** What a stranger can do with a few dollars, and crowds that trade with each other (from the self-attack of 25 Dec): crumbs that use up one side of our portfolios, traders who pay in just before a transaction with them is judged */
import assert from "node:assert/strict";
import { FR, SLOT, U, World, core, mkt, test, type Launched, type Trader } from "./world.js";
import { FAR, check, inTrouble, slotsLeft } from "../plan.js";
import type { Pfl } from "../core.js";

const T = (n: string, f: (c: any) => Promise<void>) => test(n, { timeout: 900_000 }, f), id = (t: Trader) => t.pfl.toBase58(), NAMES = ["BTC", "ETH", "SOL"];
/** a stranger cranks this market in every slot, until `end` */
function push(w: World, x: Launched, end: () => boolean): void { const go = () => { if (end()) return; w.send([FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: x.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator })]); w.later.push({ ms: w.ms + SLOT, f: go }); }; w.later.push({ ms: w.ms + SLOT, f: go }); }
const random = (seed: number) => { let x = (seed * 2_654_435_761) >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; }; };
interface Stage { w: World; l: Launched[]; own: Trader[]; make: () => ReturnType<World["keeper"]> }
/** BTC, ETH and SOL of ours, six takeover portfolios */
const stage = (perMin: number, money = 1_000_000n, pools = 6, terms = {}): Stage => { const w = new World(), l = NAMES.map((x) => w.launch(w.feed(x, 100n * U), { terms })), own = Array.from({ length: pools }, () => w.taker(money * U)); return { w, l, own, make: () => w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: own.map((t) => t.pfl), env: { LEAN_RPC_PER_MIN: String(perMin) } }) }; };
const markets = (s: Stage) => new Map(s.l.map((x) => [x.market.toBase58(), s.w.M(x.market)]));
/** those of them that the keeper closed, out of its log */
const closedOf = (w: World, from: number, who: readonly Trader[]): string[] => { const names = new Set(who.map((t) => id(t).slice(0, 6))); return w.lines.slice(from).filter((x) => names.has(/CLOSED LIQUIDATE (\w{6})/.exec(x)?.[1] ?? "")); };
/** the fewest slots that anybody of them had left */
const least = (s: Stage, who: readonly Trader[], had = FAR): number => { const m = markets(s); for (const t of who) { const q = check(s.w.P(t), m, BigInt(s.w.slot)); if (inTrouble(q)) had = Math.min(had, q.state === "broke" ? 0 : slotsLeft(q.after ?? q.p, m, () => true)); } return had; };
/** a node that answers so many requests a second, 20 in store, and refuses the rest */
const gate = (w: World, perSec: number) => { let store = 20, at = w.ms; return () => { store = Math.min(20, store + ((w.ms - at) * perSec) / 1_000); at = w.ms; if (store < 1) throw new Error("429 Too Many Requests"); store--; }; };

/** 60 crumbs of a stranger, all short on one to three of our markets, go below their margin while the prices rise 8 %. Then everything falls 14 %, and 20 honest longs of $1,000 need a portfolio that can take a long */
async function sides(c: any, usd: number, crumbs = 60): Promise<void> {
  const s = stage(120), { w, l, own } = s, k = s.make(), r = random(77); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 10_000n * U); const maker = w.trader(50_000_000n * U); let money = 0n;
  for (let i = 0; i < crumbs; i++) { const on = [[0], [1], [2], [0, 1], [1, 2], [0, 2], [0, 1, 2]][i % 7], has = BigInt(Math.round(usd * on.length * (0.108 + 0.03 * r()) * 1e6)), t = w.trader(has); money += has; for (const m of on) w.trade(l[m].market, maker, t, BigInt(Math.round(usd * 1e4))); }
  const honest = Array.from({ length: 20 }, () => { const t = w.trader(121n * U); w.trade(l[0].market, t, maker, 10n * U); return t; }); await w.run(k, 60_000);
  const go = async (to: bigint) => { let end = false; const there = () => l.every((x) => w.M(x.market).markPrice === to * U); for (const x of l) { w.post(x.feed, to * U); push(w, x, () => end || w.M(x.market).markPrice === to * U); } await w.run(k, 400_000, there); await w.run(k, 10_000); end = true; };
  await go(108n); const held = own.map((t) => w.P(t).legs.map((g) => `${NAMES[l.findIndex((x) => x.market.toBase58() === mkt(g))][0]}${g.side === 1 ? "+" : "-"}`).join("")).join(" "), from = w.lines.length; await go(86n); const closed = closedOf(w, from, honest).length;
  c.diagnostic(JSON.stringify({ crumbs, usd, strangersMoney: Number(money) / 1e6, oursAfterTheRise: held, honestClosed: closed })); assert.equal(closed, 0, "honest longs were closed: every portfolio of ours is short"); assert.equal(w.conserved(), 0n);
}
T("ONE_SIDE_CENT 60 crumbs of 20 cents do not leave all our portfolios on one side", (c) => sides(c, 0.2));
T("ONE_SIDE_TWO 60 crumbs of $2", (c) => sides(c, 2));
T("ONE_SIDE_28 28 crumbs of $2", (c) => sides(c, 2, 28));

/** The portfolios of ours that have BTC longs have ETH, too, and ETH's price stops: they can take nobody. An empty one is there. Then BTC falls */
async function old(c: any, pools: number): Promise<void> {
  const s = stage(120, 1_000_000n, pools, { maxStaleness: 150n }), { w, l, own } = s, k = s.make(); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 10_000n * U); const maker = w.trader(50_000_000n * U), crumb = (n: number) => { for (let i = 0; i < n; i++) { const t = w.trader(460_000n + BigInt(i) * 2_000n); for (const m of [0, 1]) w.trade(l[m].market, t, maker, 20_000n); } }; crumb(pools > 2 ? 60 : 1);
  const honest = Array.from({ length: 20 }, () => { const t = w.trader(150n * U); w.trade(l[0].market, t, maker, 10n * U); return t; }); await w.run(k, 60_000);
  const go = async (on: Launched[], to: bigint) => { let end = false; for (const x of on) { w.post(x.feed, to * U); push(w, x, () => end); } await w.run(k, 400_000, () => on.every((x) => w.M(x.market).markPrice === to * U)); await w.run(k, 10_000); end = true; };
  await go([l[0], l[1]], 92n); const empty = own.filter((t) => !w.P(t).legs.length).length; l[1].feed.live = false; await w.run(k, 90_000); const from = w.lines.length; await go([l[0]], 78n); const closed = closedOf(w, from, honest).length; c.diagnostic(JSON.stringify({ pools, emptyBefore: empty, closed })); assert.ok(empty > 0, "the case: one is empty"); assert.equal(closed, 0, "honest longs were closed beside an empty portfolio");
}
T("OLD_PRICE_2 two portfolios: the one with longs cannot take anybody because of an old price: the empty one does", (c) => old(c, 2));
T("OLD_PRICE_6 six, and all but one have the old price", (c) => old(c, 6));

T("ONE_SIDE_MONEY two portfolios, and the one that holds longs has no money left for more: the other one, kept for shorts, takes them. Nobody is closed for a side that nobody needs", async (c) => {
  const w = new World(), x = w.launch(w.feed("BTC", 100n * U)), own = [w.taker(400n * U), w.taker(1_000_000n * U)], k = w.keeper({ official: { [x.feed.name]: x }, takers: own.map((t) => t.pfl), env: { LEAN_RPC_PER_MIN: "120" } }); await w.run(k, 20_000); w.buffer(x.market, 10_000n * U); const maker = w.trader(50_000_000n * U), first = w.trader(1_200n * U), later = Array.from({ length: 10 }, () => w.trader(12_100n * U));
  w.trade(x.market, own[0], maker, U / 100n); /* (it holds a long) */ w.trade(x.market, first, maker, 100n * U); for (const t of later) w.trade(x.market, t, maker, 1_000n * U); await w.run(k, 30_000); let end = false; w.post(x.feed, 88n * U); push(w, x, () => end); const from = w.lines.length;
  await w.run(k, 400_000, () => w.M(x.market).markPrice === 88n * U); end = true; await w.run(k, 20_000); const closed = closedOf(w, from, [first, ...later]).length; c.diagnostic(JSON.stringify({ closed, ours: own.map((t) => w.P(t).legs.map((g) => `${g.side === 1 ? "+" : "-"}${g.rawBasis}`).join()) })); assert.equal(closed, 0); assert.ok(w.P(own[1]).legs.some((g) => g.side === 1), "the case: the second one was needed"); assert.equal(w.conserved(), 0n);
});

/** `n` honest traders of $1,000 on BTC, and `bad` with $2: each time a transaction with one of these is judged he has just paid what he lacks, and a little more, into his own account. (That he hits the moment every time is made by the node of this test) */
async function payers(c: any, n: number, bad: number, o: { perMin?: number; /** requests a second, not more */ node?: number; extra?: bigint; to?: bigint; act?: boolean } = {}): Promise<void> {
  const s = stage(o.perMin ?? 120), { w, l } = s, k = s.make(), btc = l[0].market, to = (o.to ?? 86n) * U, shut = o.node ? gate(w, o.node) : () => undefined; await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 10_000n * U); const maker = w.trader(50_000_000n * U);
  const open = (usd: number, pct: number) => { const t = w.trader(BigInt(Math.round(usd * pct * 1e4))); w.trade(btc, t, maker, BigInt(Math.round(usd * 1e4))); return t; }, honest = Array.from({ length: n }, () => open(1_000, 11.3)), they = new Map(Array.from({ length: bad }, () => open(2, 11.25)).map((t) => [id(t), t]));
  await w.run(k, 60_000); w.fault = () => { shut(); return undefined; }; await w.run(k, 60_000); let paid = 0n, end = false, left = FAR;
  w.fault = (m, a) => { shut(); if (o.act === false || m !== "sendTransaction") return undefined; const mk = markets(s); for (const x of w.takes(m, a)) { const t = they.get(x.victim); if (!t) continue; const q = check(w.P(t), mk, BigInt(w.slot) + 1n); if (q.state !== "takeover") continue; const pay = q.risk.reduce((y, z) => y + z.short, 0n) + (o.extra ?? 500n); w.deposit(t.pfl, pay); paid += pay; } return undefined; };
  const from = w.lines.length; w.post(l[0].feed, to); push(w, l[0], () => end || w.M(btc).markPrice <= to); await w.run(k, 1_000_000, () => { left = least(s, honest, left); return w.M(btc).markPrice <= to; }); end = true; w.fault = () => undefined; await w.run(k, 20_000);
  const closed = closedOf(w, from, honest).length; c.diagnostic(JSON.stringify({ honest: n, payers: bad, ...o, extra: undefined, to: undefined, leastSlotsLeft: left, honestClosed: closed, paidIn: Number(paid) / 1e6, refused: w.lines.slice(from).filter((x) => /REFUSED/.test(x)).length })); assert.equal(closed, 0, "honest traders were closed"); assert.ok(left >= 20, `an honest trader had only ${left} slots left`);
}
T("PAYERS_NONE 150 with $1,000 and 150 crumbs that do nothing, on a node that answers 2 a second", (c) => payers(c, 150, 150, { node: 2, act: false }));
T("PAYERS_150 150 crumbs that pay in at the last moment, on a node that answers 2 a second", (c) => payers(c, 150, 150, { node: 2 }));
T("PAYERS_220 100 and 220, the same", (c) => payers(c, 100, 220, { node: 2 }));
T("PAYERS_TEN 250, and ten who pay in", (c) => payers(c, 250, 10, { node: 2 }));
T("PAYERS_HALF 40 and 120, with 60 requests a minute", (c) => payers(c, 40, 120, { perMin: 60, extra: 2_000n }));

/** 200 accounts that trade with each other on BTC, ETH and SOL, one to three markets, long and short, $50 to $5,000, with 10 to 11 % of their positions as money. Five moves of the prices, up or down, as fast as they may; at most about 90 in trouble at once. Nobody is closed */
async function each(c: any, seed: number, o: { lag: number; restart?: boolean; node?: number; two?: boolean; n?: number; pools?: number }): Promise<void> {
  const r = random(seed), s = stage(120, 2_000_000n, o.pools), { w, l } = s, n = o.n ?? 200; let k = s.make(); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 10_000n * U);
  const all = Array.from({ length: n }, () => w.trader(1_000_000n * U)), pick = () => Math.floor(r() * n); for (let i = 0; i < n * 1.2; i++) { const a = pick(); let b = pick(); if (a === b) b = (b + 1) % n; const m = Math.floor(r() * 3), usd = 50 * 100 ** r(); try { w.trade(l[m].market, all[a], all[b], BigInt(Math.round(usd * 1e4))); } catch { /* refused: he holds the other side */ } }
  const crowd = all.filter((t) => w.P(t).legs.length); for (const t of crowd) { const p = w.P(t); drawDown(w, t, p, p.capital + p.totalLockedMm - (p.totalIm * BigInt(Math.round(1_005 + r() * 100))) / 1_000n); }
  await w.run(k, 60_000); w.lag = o.lag; if (o.node) { const shut = gate(w, o.node); w.fault = () => { shut(); return undefined; }; } let end = false, left = FAR; const from = w.lines.length, had = l.map((x) => w.M(x.market).buffer); for (const x of l) push(w, x, () => end);
  const look = () => { left = least(s, crowd, left); return l.some((x) => w.M(x.market).status !== core.STATUS.ACTIVE); }, second = o.two ? s.make() : null;
  for (let leg = 0; leg < 5; leg++) {
    const way = r() < 0.5 ? 0.86 : 1.14; for (const x of l) w.post(x.feed, BigInt(Math.round(1e8 * (r() < 0.8 ? way : 2 - way)))); if (o.restart && leg === 2) { for (let i = 0; i < 40; i++) w.pass(SLOT); k = s.make(); }
    if (!second) await w.run(k, 60_000, look); else for (let i = 0, stop = w.ms + 60_000; w.ms < stop; i++) { const q = i % 2 ? second : k, p = await q.round(); await q.quiet(); look(); w.pass(Math.max(SLOT, p / 2)); }
  } end = true; w.fault = () => undefined; await w.run(k, 20_000);
  const closed = closedOf(w, from, crowd), paid = l.reduce((x, y, i) => x + Number(had[i] - w.M(y.market).buffer) / 1e6, 0); c.diagnostic(JSON.stringify({ seed, ...o, crowd: crowd.length, leastSlotsLeft: left, closed: closed.length, buffersPaid: paid })); assert.equal(w.conserved(), 0n); assert.equal(closed.length, 0, closed.slice(0, 3).join("\n"));
}
/** the test takes his money above that out: his capital and the vault go down together */
function drawDown(w: World, t: Trader, p: Pfl, amount: bigint): void {
  if (amount <= 0n) return; if (amount > p.capital) amount = p.capital; const a = w.get(t.pfl)!; let at = -1; for (let i = 0; i + 8 <= a.data.length && at < 0; i += 8) if (a.data.readBigUInt64LE(i) === p.capital) at = i; assert.ok(at >= 0);
  a.data.writeBigUInt64LE(p.capital - amount, at); w.set(t.pfl, a.data, a.owner, a.lamports); const v = w.get(w.vault)!; v.data.writeBigUInt64LE(v.data.readBigUInt64LE(64) - amount, 64); w.set(w.vault, v.data, v.owner, v.lamports);
}
for (let i = 1; i <= 6; i++) T(`EACH_${i} 200 traders against each other`, (c) => each(c, i, { lag: 1 + (i % 3) }));
for (let i = 7; i <= 9; i++) T(`EACH_${i} the same, killed and started again`, (c) => each(c, i, { lag: 2, restart: true }));
T("EACH_10 150 on a node that answers 2 a second", (c) => each(c, 10, { lag: 2, node: 2, n: 150 }));
T("EACH_12 two keepers with one key", (c) => each(c, 12, { lag: 3, two: true }));
T("EACH_32 150 with three portfolios of ours: the positions of one trader do not end up in two of them for nothing", (c) => each(c, 32, { lag: 1 + (32 % 3), n: 150, pools: 3 }));
T("EACH_53 the same with two keepers", (c) => each(c, 53, { lag: 3, two: true, n: 150, pools: 3 }));
