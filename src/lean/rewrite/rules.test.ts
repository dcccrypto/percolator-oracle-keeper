/** prices, portfolio book, budgets, settings and the arithmetic of the plans, on accounts that the real programs made */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { SLOT, UNIX, account, bench, chainOf, keyOfAccount as K, payer, pins } from "./fixtures/fixture.js";
import { Batcher } from "./batch.js";
import { Book } from "./book.js";
import { Bucket, MarketBudgets } from "./budget.js";
import { Chain, refusal, type Acct } from "./chain.js";
import { loadRewriteConfig } from "./config.js";
import { readMarket, readPortfolio, type Mkt } from "./core.js";
import { check, inTrouble, planTakeover, rescue } from "./plan.js";
import { Prices, feedPrice, gapBps, renewAt } from "./prices.js";
import type { Served } from "./registry.js";

const M = K("market").toBase58(), F = K("feed").toBase58(), served = (o: Partial<Served> = {}): Served => ({ market: K("market"), key: M, name: "BTC", official: true, oracle: "relay", cfg: K("relay"), authority: K("relay"), sources: [K("feed")], maxSourceAge: 60n, halted: false, creator: null, launchSlot: 0n, ...o });
const market = (o: Partial<Mkt> = {}): Mkt => ({ ...readMarket(M, account("market").data), ...o }), feed = (price: bigint, unix = UNIX): Acct => account("feed", (b) => { b.writeBigInt64LE(price, 73); b.writeBigInt64LE(unix, 93); });
const prices = () => { const b = bench(), chain = chainOf({}, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "C", max: 12 }), p = new Prices({ pins: pins(), batch, now: b.now }); const plan = (m: Mkt, f: Acct | null, s: Partial<Served> = {}, slot = SLOT, unix = UNIX) => p.plan([served(s)], new Map([[M, m]]), new Map([[F, f]]), unix, slot); return { b, p, plan, batch }; };
const now = (o: Partial<Mkt> = {}) => market({ lastOracleSlot: BigInt(SLOT) - 5n, markPrice: 100_000_000n, fundingCfg: 0n, ...o }), empty = { oiLong: 0n, oiShort: 0n, rawBasisLong: 0n, rawBasisShort: 0n };

test("a crank is due at 10 bps with positions and at 25 bps without, for the first price, and before the price gets old", () => {
  const { p, plan } = prices(); assert.equal(plan(now(), feed(100_090_000n)).length, 0); assert.equal(plan(now(), feed(100_100_000n)).length, 1); assert.equal(p.behind, true); assert.equal(plan(now(empty), feed(100_240_000n)).length, 0); assert.equal(p.behind, false); assert.equal(plan(now(empty), feed(100_250_000n))[0].group, "empty"); assert.equal(plan(now({ ...empty, markPrice: 0n }), feed(1n)).length, 1);
  assert.equal(renewAt(600n), 300n); const late = (age: number) => now({ lastOracleSlot: BigInt(SLOT - age), maxStaleness: 600n }); assert.equal(plan(late(299), feed(100_000_000n)).length, 0); assert.equal(plan(late(300), feed(100_000_000n)).length, 1); assert.equal(gapBps(0n, 5n), 10_000n);
});
test("funding: once a minute while both sides are open and the market has a cap", () => {
  const { b, plan } = prices(), m = now({ fundingCfg: 5n << 32n }); assert.equal(plan(m, feed(100_000_000n)).length, 1); b.ms += 59_000; assert.equal(plan(m, feed(100_000_000n)).length, 0); b.ms += 1_000; assert.equal(plan(m, feed(100_000_000n)).length, 1); b.ms += 60_000; assert.equal(plan({ ...m, oiShort: 0n }, feed(100_000_000n)).length, 0);
});
test("nothing is sent that the program must refuse, and why is said: old feed, halted relay, wind-down, broken price account", () => {
  const { p, plan } = prices(), far = feed(120_000_000n); assert.equal(plan(now(), far, {}, SLOT, UNIX + 63n).length, 0); assert.match(p.alarms.get(M)!, /63 s old/); assert.equal(plan(now(), far, {}, SLOT, UNIX + 62n).length, 1); assert.equal(plan(now(), far, { halted: true }).length, 0); assert.match(p.alarms.get(M)!, /guardian/); assert.equal(p.feeds.size, 0, "a market without a live feed has no price for our takeovers");
  assert.equal(plan(now({ status: 1 }), far).length, 0); assert.equal(plan(now(), null).length, 0); assert.match(String(feedPrice(account("feed", (x) => { x[40] = 0; }), UNIX)), /verified/); assert.match(String(feedPrice(account("market"), UNIX)), /not a Pyth price/); assert.match(String(feedPrice(far, null)), /clock/);
});
test("a market that throws is left out, the next one is planned", () => { const { p } = prices(), out = p.plan([served({ key: "bad", sources: [] }), served()], new Map([["bad", now()], [M, now()]]), new Map([[F, feed(120_000_000n)]]), UNIX, SLOT); assert.equal(out.length, 1); assert.match(p.alarms.get("bad")!, /left out/); });

test("the book: a node behind never takes a newer portfolio back, a closed one leaves with a scan, strangers' accounts are not taken", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), key = K("long").toBase58(); book.put(key, account("long", undefined, { slot: 50 })); assert.equal(book.put(key, account("long", undefined, { slot: 40 }))!.slot, 50); book.scanResult([], 45); assert.equal(book.rows.size, 1, "the scan is older than what we know"); book.scanResult([], 51); assert.equal(book.rows.size, 0);
  assert.equal(book.put(key, account("long", undefined, { owner: Keypair.generate().publicKey })), null); assert.equal(book.put(key, account("market")), null); assert.equal(book.put(key, account("long", (x) => x.fill(7, 8, 40))), null, "another dex"); assert.equal(book.on(new Set([M])).length, 0); book.put(key, account("long")); assert.equal(book.on(new Set([M])).length, 1);
});
test("the book: a scan a minute, at once when positions changed, and never put off for long", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), see = (m: Mkt) => book.watch(new Map([[M, m]]), [M]); assert.equal(book.scanDue(), true); book.scanStart(); b.ms += 8_000; see(now()); assert.equal(book.scanDue(), true, "positions we do not know"); book.scanStart(); b.ms += 10_000; assert.equal(book.scanDue(), false); see(now({ rawBasisLong: 1n })); assert.equal(book.scanDue(), true); assert.equal(book.overdue, false); b.ms += 5_000; assert.equal(book.overdue, true); book.scanStart(); assert.equal(book.scanDue(), false); b.ms += 60_000; assert.equal(book.scanDue(), true); assert.equal(book.overdue, false); b.ms += 60_000; assert.equal(book.overdue, true);
});
test("budgets: a bucket fills with time and may be overdrawn once; what is put off is done every ten minutes at the latest; a market has its own", () => {
  const b = bench(), k = new Bucket(60, 60, b.now); k.take(60); assert.equal(k.fill, 0); k.take(500); assert.equal(k.fill, -1); b.ms += 60_000; assert.equal(k.fill, 0); assert.equal(k.try(), false); b.ms += 1_000; assert.equal(k.try(), true);
  const c = chainOf({}, b.now, 60); assert.equal(c.room("cleanup"), true); c.bucket.take(60); assert.equal(c.room("cleanup"), false); for (let i = 0; i < 600; i++) { b.ms += 1_000; c.bucket.take(1); if (i < 598) assert.equal(c.room("cleanup"), false, `${i}`); } assert.equal(c.room("cleanup"), true); assert.equal(c.room("cleanup"), false);
  const m = new MarketBudgets(b.now, 12, 3); assert.deepEqual([m.try("a"), m.try("a"), m.try("a"), m.try("a"), m.try("b")], [true, true, true, false, true]);
});
test("a crowded gateway that needs ten seconds for an answer is waited for after the first two failures; a dead node never for more than three limits", async () => {
  let ms = 500; const b = bench(), c = new Chain({ conn: { getLatestBlockhash: () => new Promise((r) => setTimeout(() => r({ blockhash: "x", lastValidBlockHeight: 1 }), ms)) } as any, payer, now: b.now, timeoutMs: 400 }), ask = async () => { c.dropBlockhash(); const t = performance.now(); try { await c.blockhash(); return "ok"; } catch { return Math.round((performance.now() - t) / 400); } };
  assert.equal(await ask(), 1); assert.equal(await ask(), "ok"); ms = 5; assert.equal(await ask(), "ok"); ms = 500; assert.equal(await ask(), 1, "one quick answer: the usual limit again"); ms = 5_000; assert.deepEqual([await ask(), await ask(), await ask()], [2, 3, 3]);
});
test("what a refusal is: only the program's own words count, everything else is no verdict", () => {
  const p = refusal(Object.assign(new Error("Transaction simulation failed: Error processing Instruction 3: custom program error: 0x74"), { logs: ["a"] })); assert.deepEqual([p.refused, p.index, p.code], [true, 2, 116]); const q = refusal('{"InstructionError":[1,{"Custom":107}]}'); assert.deepEqual([q.refused, q.index, q.code], [true, 0, 107]);
  for (const t of ["429 Too Many Requests", "fetch failed", "Blockhash not found", "timed out", "503"]) assert.equal(refusal(new Error(t)).refused, false, t); assert.ok(!/SECRET/.test(refusal(new Error("https://x.y/?api-key=SECRET 429")).why));
});

const long = () => readPortfolio(K("long"), account("long").data), short = () => readPortfolio(K("short"), account("short").data);
/** the captured market after its price moved (both sides are 50 contracts from 100 USD) */
const at = (usd: number, o: Partial<Mkt> = {}) => { const m = market(), p = BigInt(Math.round(usd * 1e6)), d = (p - m.markPrice) * 10_000n; return new Map([[M, { ...m, markPrice: p, kLong: m.kLong + d, kShort: m.kShort - d, lastOracleSlot: BigInt(SLOT), ...o }]]); };
test("a trader who can still pay is only offered for a takeover below his maintenance margin, and closed only when he owes more than he has", () => {
  const s = (usd: number) => check(long(), at(usd), BigInt(SLOT) + 1n), money = 1_000n * 1_000_000n; void money; assert.equal(s(100).state, "ok"); assert.equal(s(85).state, "ok"); const low = s(83.5); assert.equal(low.state, "takeover"); assert.ok(low.money < low.mm); assert.equal(s(81).state, "takeover"); assert.equal(s(79).state, "broke"); assert.ok(inTrouble(s(79))); assert.equal(check(long(), new Map(), 1n).state, "unknown");
  const old = check(long(), at(83.5, { lastOracleSlot: BigInt(SLOT) - 5_000n }), BigInt(SLOT) + 1n); assert.ok(old.state !== "takeover" || old.risk.every((x) => x.stale));
});
test("a takeover plan: all that is needed when our money allows it, a piece when not, nothing from the wrong side, and money is kept back", () => {
  const mk = at(83.5), slot = BigInt(SLOT) + 1n, taker = (usd: number) => ({ ...short(), key: "t", legs: [], capital: BigInt(usd) * 1_000_000n, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n }); const a = planTakeover(long(), M, taker(10_000), mk, slot); assert.ok(a.ok && a.full && a.contracts > 0n && a.fee > 0n); const b = planTakeover(long(), M, taker(60), mk, slot, { safetyBps: 500n }), c = planTakeover(long(), M, taker(60), mk, slot); assert.ok(a.ok && c.ok && b.ok); assert.ok(b.contracts <= c.contracts && c.contracts <= a.contracts); assert.equal(planTakeover(long(), M, taker(0), mk, slot).ok, false); const w = planTakeover(long(), M, short(), mk, slot); assert.ok(!w.ok && /other side/.test(w.why));
});
test("whoever owes the gain is refreshed in the same transaction as the one who needs it, for today's price and two steps further", () => {
  const mk = at(120), slot = BigInt(SLOT) + 1n, all = [long(), short()].map((p) => check(p, mk, slot)), v = { ...all[0], state: "held" as const }; assert.equal(all[0].unpaid > 0n, true); assert.deepEqual(rescue(v, all, mk, slot), { saved: true, refresh: [K("short").toBase58()] }); assert.equal(rescue(v, all, mk, slot, () => false).saved, false);
});

test("settings: the stack manifest gives everything, and every mistake stops the start", () => {
  const k = () => Keypair.generate().publicKey.toBase58(), base = (): any => ({ network: "devnet", coreRules: "rewrite-v1", dex: k(), singletons: { launcherCfg: k(), launcherCfgDelay300: k(), launcherFeedRegistry: k(), launcherVersion: 11 }, programs: Object.fromEntries(["percolator", "oracle_adapter", "launcher", "feed_relay", "risk_controller"].map((n) => [n, { id: k() }])), markets: { BTC: { market: k(), oracle: "feed_relay", relayCfg: k() }, ETH: { market: k(), oracle: "oracle_adapter", adapterCfg: k() } } });
  const p = k(), c = loadRewriteConfig(base(), { LIQ_PORTFOLIOS: ` ${p}, ${k()} `, LIQ_PORTFOLIO: p }); assert.equal(c.takers.length, 2); assert.equal(c.pins.launcherCfgs.length, 2); assert.deepEqual(c.pins.official.map((o) => o.oracle), ["relay", "adapter"]); assert.equal(c.perMin, 60); assert.equal(c.userCap, 1_000_000_000n);
  const bad = (f: (m: any) => void, env = {}, re = /./) => { const m = base(); f(m); assert.throws(() => loadRewriteConfig(m, env), re); }; bad((m) => { m.coreRules = "portfolio-v1"; }, {}, /rewrite-v1/); bad((m) => { delete m.programs.percolator; }); bad((m) => { m.dex = "x"; }); bad((m) => { m.singletons = {}; }, {}, /launcherCfg/); bad((m) => { delete m.programs.feed_relay; }); bad((m) => { m.markets.BTC.oracle = "ewma"; }); bad((m) => { m.markets.ETH.market = m.markets.BTC.market; }, {}, /two symbols/); bad(() => {}, { LIQ_PORTFOLIOS: "nonsense" }); bad(() => {}, { LEAN_RPC_PER_MIN: "0" }); bad(() => {}, { LIQ_PORTFOLIOS_LONG: k() }, /not used/);
});
