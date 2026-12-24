/** The keeper on the real programs: who is refreshed, taken over and closed, and that nobody who can pay ever is. */
import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { World, U, core, FR, missing, mkt, type Launched, type Trader } from "./world.js";
import { unsettledPnl } from "../vendor/core2/index.js";
import { check } from "../plan.js";

const skip = missing;
const markets = (w: World, l: Launched[]) => new Map(l.map((x) => [x.market.toBase58(), w.M(x.market)]));
const verdict = (w: World, t: Trader, l: Launched[]) => check(w.P(t), markets(w, l), BigInt(w.slot));
const ops = (w: World, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op));
const moved = (w: World, t: Trader) => w.P(t).legs.map((l) => `${mkt(l).slice(0, 4)}:${l.side}:${l.rawBasis}`).join();
/** three markets with a rich maker on the other side of everything */
async function stage(n = 3, taker = 100_000n, env: Record<string, string> = {}) {
  const w = new World(), names = ["BTC", "ETH", "SOL", "JUP", "BONK", "WIF", "PYTH", "RAY"], l = names.slice(0, n).map((x, i) => w.launch(w.feed(x, 100n * U * BigInt(i + 1)))), maker = w.trader(1_000_000n * U), t = w.taker(taker * U), k = w.keeper({ official: env.USER ? {} : Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: taker ? [t.pfl] : [], env: { LEAN_USER_CAP_USD: "1000000", ...env } });
  await w.run(k, 30_000, () => l.every((x) => w.M(x.market).markPrice > 0n)); return { w, l, maker, taker: t, k };
}

test("a fall over several markets: the trader below his maintenance margin is taken over at the mark, the one who can pay is not touched", { skip }, async () => {
  const { w, l, maker, taker, k } = await stage(), weak = w.trader(1_000n * U), strong = w.trader(20_000n * U);
  for (const t of [weak, strong]) for (const [i, x] of l.entries()) w.trade(x.market, t, maker, (3_000n * U) / BigInt(i + 1) / 100n); // $3,000 on each of three markets
  await w.run(k, 10_000); const before = moved(w, strong); let since = 0, longest = 0, count = 0;
  for (const x of l) w.post(x.feed, (x.feed.price * 93n) / 100n); // 7 % down
  await w.run(k, 400_000, () => { const v = verdict(w, weak, l); const n = ops(w, "percolator:15").length; since = v.state !== "ok" && n === count ? since + 1 : 0; count = n; longest = Math.max(longest, since); assert.ok(w.P(strong).legs.length === 3 && moved(w, strong) === before, "the strong trader was touched"); return ops(w, "percolator:15").length > 0 && v.state === "ok" && l.every((y) => w.M(y.market).markPrice === y.feed.price); });
  const took = ops(w, "percolator:15"); assert.ok(took.length >= 1, w.lines.slice(-20).join("\n")); assert.equal(ops(w, "percolator:12").length, 0, "nobody was broke"); assert.ok(longest <= 2, `he was below his margin for ${longest} rounds without a takeover`); // the program gives only as much as is needed at each price, so a long fall takes several
  assert.ok(w.P(taker).legs.length >= 1); assert.equal(verdict(w, weak, l).state, "ok"); assert.equal(verdict(w, strong, l).state, "ok"); assert.equal(w.conserved(), 0n);
  assert.equal(w.landed.filter((x) => !x.ok).length, 0, JSON.stringify(w.landed.filter((x) => !x.ok))); assert.equal(k.stats.failed, 0);
});

test("nobody is taken over before his own maintenance margin is touched: the program's rule and the keeper's are the same", { skip }, async () => {
  const { w, l, maker, k } = await stage(1), t = w.trader(1_000n * U); w.trade(l[0].market, t, maker, 90n * U); // $9,000 on $1,000
  w.post(l[0].feed, (l[0].feed.price * 90n) / 100n); let last: ReturnType<typeof verdict> | null = null;
  await w.run(k, 400_000, () => { if (ops(w, "percolator:15").length || ops(w, "percolator:12").length) return true; last = verdict(w, t, l); return false; });
  assert.equal(ops(w, "percolator:15").length, 1); assert.ok(last); // the round before the takeover he was in trouble or a single price step away from it
  const v = last as ReturnType<typeof verdict>; assert.ok(v.money - v.loss < (v.mm * 115n) / 100n || v.state === "takeover", `${v.state} money ${v.money} loss ${v.loss} mm ${v.mm}`);
});

test("losers first: a trader whose unpaid gain covers his loss elsewhere is saved by refreshing those who owe it, not taken over", { skip }, async () => {
  const { w, l, maker, k } = await stage(2, 100_000n, { LEAN_RPC_PER_MIN: "10" }), [a, b] = l, t = w.trader(1_900n * U), other = w.trader(3_000n * U);
  w.trade(a.market, t, maker, 90n * U); w.trade(b.market, t, other, 45n * U); // long $9,000 of each; the short side of B is one trader who owes him his gain there
  w.post(a.feed, (a.feed.price * 85n) / 100n); w.post(b.feed, (b.feed.price * 116n) / 100n);
  await w.run(k, 1_500_000, () => l.every((y) => w.M(y.market).markPrice === y.feed.price)); await w.run(k, 30_000);
  assert.equal(w.P(t).legs.filter((x) => x.rawBasis > 0n).length, 2, w.lines.slice(-30).join("\n")); assert.equal(ops(w, "percolator:15").length, 0); assert.equal(ops(w, "percolator:12").length, 0); assert.ok(k.liquidator.stats.saves > 0, "nobody was refreshed for him"); assert.equal(verdict(w, t, l).state, "ok"); assert.equal(w.conserved(), 0n);
});

test("a keeper far over its request budget still finds a new trader and protects him", { skip }, async () => {
  // regression: the scan of the portfolios waited for the budget to recover, which it never did while a price was moving: the trader was never seen
  const { w, l, maker, k } = await stage(1, 100_000n, { LEAN_RPC_PER_MIN: "10" }), first = w.trader(1_000n * U); w.trade(l[0].market, first, maker, U); w.post(l[0].feed, (l[0].feed.price * 104n) / 100n); await w.run(k, 90_000); assert.ok(k.chain.bucket.fill <= 0.05, `${k.chain.bucket.fill}`);
  const t = w.trader(1_000n * U); w.trade(l[0].market, t, maker, 85n * U); w.post(l[0].feed, (l[0].feed.price * 85n) / 100n); await w.run(k, 900_000, () => ops(w, "percolator:15").length > 0);
  assert.ok(ops(w, "percolator:15").length > 0, w.lines.slice(-10).join("\n")); assert.equal(ops(w, "percolator:12").length, 0);
});

test("while one price falls for minutes and the request budget is used up, the prices of the empty markets stay young enough to trade at", { skip }, async () => {
  // regression (run against a deployed stack, 24 Dec): the renewal of an empty market waited for the budget and came 11 slots after the price had expired
  const { w, l, maker, k } = await stage(3, 100_000n, { LEAN_RPC_PER_MIN: "20" }), t = w.trader(1_000n * U); w.trade(l[0].market, t, maker, U); w.post(l[0].feed, (l[0].feed.price * 80n) / 100n); let oldest = 0n, low = 1;
  await w.run(k, 900_000, () => { for (const x of l.slice(1)) { const m = w.M(x.market), age = BigInt(w.slot) - m.lastOracleSlot; if (age > oldest) oldest = age; } low = Math.min(low, k.chain.bucket.fill); return false; });
  assert.ok(low < 0.15, `${low}`); assert.ok(oldest < 600n, `${oldest} slots`);
});

test("bad debt: without takeover money a trader is closed only once he is broke, and the books stay exact", { skip }, async () => {
  const { w, l, maker, k } = await stage(2, 0n), t = w.trader(1_000n * U); w.buffer(l[0].market, 100n * U);
  w.trade(l[0].market, t, maker, 60n * U); w.trade(l[1].market, t, maker, 15n * U); w.post(l[0].feed, (l[0].feed.price * 78n) / 100n); let early = false;
  await w.run(k, 900_000, () => { const done = ops(w, "percolator:12").length > 0; if (!done && w.P(t).legs.filter((x) => x.rawBasis > 0n).length < 2) early = true; return done; });
  assert.equal(early, false); assert.equal(ops(w, "percolator:12").length, 1, w.lines.slice(-20).join("\n")); await w.run(k, 60_000); assert.equal(w.P(t).legs.filter((x) => mkt(x) === l[0].market.toBase58() && x.rawBasis > 0n).length, 0); assert.equal(w.conserved(), 0n);
  assert.match(w.lines.join("\n"), /no takeover portfolio is configured/);
});

test("a market whose buffer does not cover the debt is ended by the program with that liquidation: the keeper says so, and pays everybody out", { skip }, async () => {
  const { w, l, maker, k } = await stage(1, 0n), t = w.trader(1_000n * U), u = w.trader(1_000n * U); w.trade(l[0].market, t, maker, 60n * U); w.trade(l[0].market, maker, u, 10n * U); w.post(l[0].feed, (l[0].feed.price * 78n) / 100n);
  await w.run(k, 1_200_000, () => w.M(l[0].market).status === core.STATUS.RESOLVED); assert.match(w.lines.join("\n"), /ALARM closing \w+ ends/); assert.equal(ops(w, "percolator:12").length, 1); assert.equal(ops(w, "percolator:14").length, 0, "the keeper never starts it itself");
  for (const x of [t, u, maker]) assert.equal(w.P(x).legs.filter((y) => y.rawBasis > 0n).length, 0, w.lines.slice(-20).join("\n")); assert.equal(w.conserved(), 0n);
});

test("a stale feed: nothing is decided on its old price, the other markets go on, and it is closed as soon as the price is back", { skip }, async () => {
  const { w, l, maker, taker, k } = await stage(2), t = w.trader(1_000n * U), u = w.trader(1_000n * U);
  w.trade(l[0].market, t, maker, 90n * U); w.trade(l[1].market, u, maker, 45n * U); await w.run(k, 5_000);
  l[0].feed.live = false; await w.run(k, 330_000); // the pusher of the first one is dead: its price is over 600 slots old
  const m = w.M(l[0].market); assert.ok(BigInt(w.slot) - m.lastOracleSlot > 600n); assert.match(k.health().reasons.join(), /feed price is \d+ s old/);
  w.post(l[1].feed, (l[1].feed.price * 93n) / 100n); await w.run(k, 400_000, () => ops(w, "percolator:15").length > 0);
  assert.equal(ops(w, "percolator:15").length, 1); assert.equal(w.P(taker).legs.length, 1); assert.equal(mkt(w.P(taker).legs[0]), l[1].market.toBase58()); assert.equal(w.P(t).legs[0].rawBasis > 0n, true);
  l[0].feed.live = true; w.post(l[0].feed, (l[0].feed.price * 93n) / 100n); await w.run(k, 400_000, () => ops(w, "percolator:15").length > 1); assert.equal(ops(w, "percolator:15").length, 2, w.lines.slice(-20).join("\n")); assert.equal(w.conserved(), 0n);
});

test("a broke trader is not shielded by an old market that nobody serves: it is wound down in the same transaction", { skip }, async () => {
  const { w, l, maker, k } = await stage(1, 0n), P = w.ids.percolator, other = (await import("@solana/web3.js")).Keypair.generate(), oracle = w.owner;
  w.must(core.createMarketIxs(P, { dex: w.dex.publicKey, payer: w.admin.publicKey, market: other.publicKey, mint: w.mint, oracleAuth: oracle.publicKey, terms: { imBps: 1_000n, mmBps: 500n, liqFeeBps: 50n, tradeFeeBps: 0n, maxMoveBps: 10n, maxOi: 1_000_000n * U, maxStaleness: 200n, minMm: 1_000n, fundingCfg: 0n, maxFrontBps: 0n, rewardRecipient: w.admin.publicKey, insuranceAuth: null, bufferAuth: null, rentTo: w.admin.publicKey } }), [other]);
  const mark = (p: bigint) => w.must([core.updateOracle(P, { market: other.publicKey, oracle: oracle.publicKey, price: p })], [oracle]); w.buffer(l[0].market, 100n * U); w.pass(800); mark(100n * U);
  const t = w.trader(1_000n * U); w.trade(other.publicKey, t, maker, 10n * U); w.trade(l[0].market, t, maker, 60n * U); let p = 100n * U; for (let i = 0; i < 60; i++) { w.pass(800); p -= p / 1_000n; mark(p); } // it falls 6 %, then its owner goes away
  w.post(l[0].feed, (l[0].feed.price * 80n) / 100n); await w.run(k, 900_000, () => ops(w, "percolator:12").length > 0);
  assert.equal(ops(w, "percolator:12").length, 1, w.lines.slice(-20).join("\n")); assert.equal(w.P(t).legs.filter((x) => mkt(x) === l[0].market.toBase58() && x.rawBasis > 0n).length, 0); assert.equal(w.M(l[0].market).status, 0, "a served market must never be wound down"); assert.equal(w.conserved(), 0n);
});

test("wind-down, resolve and claims: every position is cleared, the market is resolved when its pool pays all, gains are claimed", { skip }, async () => {
  const { w, l, maker, k } = await stage(1), t = w.trader(1_000n * U), P = w.ids.percolator; w.trade(l[0].market, t, maker, 40n * U); w.post(l[0].feed, (l[0].feed.price * 103n) / 100n); await w.run(k, 100_000, () => w.M(l[0].market).markPrice === l[0].feed.price);
  l[0].feed.live = false; w.pass(400_000); w.must([core.startWindDown(P, { market: l[0].market })]); // anybody may, once the price is old
  await w.run(k, 200_000, () => !w.get(l[0].market) || (w.P(t).legs.length === 0 && w.P(maker).legs.length === 0 && w.M(l[0].market).status === core.STATUS.RESOLVED));
  assert.equal(w.P(t).legs.length, 0, w.lines.slice(-20).join("\n")); assert.equal(w.P(maker).legs.length, 0); assert.ok(w.P(t).capital > 1_100n * U, `he has ${w.P(t).capital}`); assert.equal(w.M(l[0].market).status, core.STATUS.RESOLVED); assert.equal(w.conserved(), 0n);
});

test("eight markets: refresh, takeover and liquidation fit in a transaction and in the compute limit", { skip }, async (c) => {
  const { w, l, maker, taker, k } = await stage(8), t = w.trader(4_100n * U), size: string[] = [];
  for (const [i, x] of l.entries()) w.trade(x.market, t, maker, (5_000n * U) / BigInt(i + 1) / 100n); for (const x of l) w.post(x.feed, (x.feed.price * 93n) / 100n);
  await w.run(k, 600_000, () => ops(w, "percolator:15").length > 2 && verdict(w, t, l).state === "ok"); const took = ops(w, "percolator:15"); assert.ok(took.length > 0, w.lines.slice(-20).join("\n"));
  for (const x of took) size.push(`${x.ops.join("+")}: ${x.bytes} bytes, ${x.cu} CU`); for (const x of ops(w, "percolator:10").slice(-3)) size.push(`${x.ops.join("+")}: ${x.bytes} bytes, ${x.cu} CU`); c.diagnostic(size.join(" | "));
  for (const x of w.landed) { assert.ok(x.bytes <= 1_232); assert.ok(x.cu < 1_400_000); } assert.equal(w.conserved(), 0n); void taker; void unsettledPnl; void PublicKey;
});

test("the guardian pauses a market: no price, no takeover and no liquidation there, the others go on; seconds after the pause ends the new price decides", { skip }, async () => {
  const { w, l, maker, k } = await stage(2), [a, b] = l, P = w.ids, halt = (on: boolean) => w.must([FR.setHalt(P.feed_relay, { cfg: a.relay, guardian: w.owner.publicKey, halt: on })], [w.owner]);
  const t = w.trader(1_000n * U), u = w.trader(1_000n * U); w.trade(a.market, t, maker, 90n * U); w.trade(b.market, u, maker, 45n * U); await w.run(k, 5_000); // both have 9 times their money
  w.post(a.feed, (a.feed.price * 95n) / 100n); await w.run(k, 400_000, () => verdict(w, t, l).money < (verdict(w, t, l).mm * 105n) / 100n); assert.equal(ops(w, "percolator:15").length, 0); // he is just above his margin
  halt(true); const mark = w.M(a.market).markPrice; await w.run(k, 12_000); assert.match(w.lines.join("\n"), /PAUSED BTC/); assert.match(k.health().reasons.join(), /the guardian stopped its relay/); const pfl = moved(w, t);
  w.post(b.feed, (b.feed.price * 93n) / 100n); await w.run(k, 400_000, () => ops(w, "percolator:15").length > 0); assert.equal(ops(w, "percolator:15").length, 1); assert.equal(w.M(a.market).markPrice, mark, "a price came through the pause"); assert.equal(moved(w, t), pfl);
  await w.run(k, 300_000); assert.equal(k.health().code, 2, "a paused market with positions whose price is too old is a matter for people"); const n = w.landed.filter((x) => x.ops.includes("feed_relay:3") && !x.ok).length; assert.equal(n, 0);
  w.post(a.feed, (a.feed.price * 94n) / 100n); await w.run(k, 10_000); assert.equal(w.M(a.market).markPrice, mark); halt(false); const at = w.slot; await w.run(k, 60_000, () => w.M(a.market).markPrice !== mark); assert.ok(w.slot - at <= 25, `${w.slot - at} slots`); await w.run(k, 400_000, () => moved(w, t) !== pfl); assert.notEqual(moved(w, t), pfl); assert.equal(ops(w, "percolator:12").length, 0); assert.equal(w.conserved(), 0n);
});

test("a trader below his margin on a paused market whose last price is still young is left alone until it runs again", { skip }, async () => {
  const { w, l, maker, k } = await stage(1), a = l[0], P = w.ids, t = w.trader(1_000n * U), halt = (on: boolean) => w.must([FR.setHalt(P.feed_relay, { cfg: a.relay, guardian: w.owner.publicKey, halt: on })], [w.owner]); w.trade(a.market, t, maker, 90n * U); await w.run(k, 5_000);
  w.post(a.feed, (a.feed.price * 90n) / 100n); for (let i = 0; i < 300 && verdict(w, t, l).state === "ok"; i++) { w.pass(800); w.must([FR.crank(P.feed_relay, { cfg: a.relay, market: a.market, source: a.feed.key, relayPda: FR.deriveRelayPda(P.feed_relay, a.relay)[0], percolator: P.percolator })]); } // somebody else cranks while the keeper sleeps
  assert.equal(verdict(w, t, l).state, "takeover"); halt(true); const was = moved(w, t); await w.run(k, 100_000); assert.equal(moved(w, t), was, w.lines.slice(-10).join("\n")); assert.match(k.health().reasons.join(), /the guardian paused BTC/); assert.ok(BigInt(w.slot) - w.M(a.market).lastOracleSlot < 600n); assert.equal(ops(w, "percolator:15").length, 0);
  halt(false); await w.run(k, 60_000, () => ops(w, "percolator:15").length > 0); assert.equal(ops(w, "percolator:15").length, 1); assert.equal(w.conserved(), 0n);
});
