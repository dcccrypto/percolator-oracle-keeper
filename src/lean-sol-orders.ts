/**
 * lean-sol-orders.ts: gives the order server of ONE home its own price of SOL (src/lean/solprice/ORDERS.md). It has no key, signs nothing and writes one file: the line of the market for the server.
 *   npm run lean-sol-orders -- --settings FILE --home FILE
 * `settings` is the robots' own file, `home` says where this home's nodes and keys of the price services lie and which pool is served. The number is made here, of this home's sources, by the robots' rule; the price on the chain is never read.
 * GET /ticks: one JSON line per price, `{m, at, px, capUsd, chain, until}` (px in 1e-6 USD of one SOL; the chain's clock minus ours, ms; the last slot in which an opening may land), for as long as the connection stays: it serves every order that came before `at` (Date.now of this machine). No line: no price.
 * GET /order, /hot: nothing to do, every source is asked all the time, so nobody who sends orders chooses when. GET /: health.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { Node } from "./lean/price/nodes.ts";
import { toUnits } from "./lean/price/market.ts";
import { sleep } from "./lean/price/settings.ts";
import { errText, pfp, Said } from "./lean/pushfeed/log.ts";
import { accountsOf, checkMarket } from "./lean/solprice/market.ts";
import { Clock } from "./lean/solprice/clock.ts";
import { Marks, priceFor, SAID_BY_MS, SLOW_MS, SLOWEST_MS, type OrderPrice } from "./lean/solprice/orders.ts";
import { setBack, SolPrices } from "./lean/solprice/prices.ts";
import { datedBy, MARKET, needsClock, policyOf, sourceCfg, sourcesOf, startOrders } from "./lean/solprice/settings.ts";
import { makeSource, ofPools, type SourceId } from "./lean/solprice/sources.ts";

const log = (event: string, x: Record<string, unknown>) => console.log(`${new Date().toISOString()} ${pfp(event, x)}`);
console.error = console.warn = () => log("FAIL", { stage: "library", err: "a library wrote a message" });
process.on("unhandledRejection", (e) => log("FAIL", { stage: "unhandled", err: errText(e) })); process.on("uncaughtException", (e) => { log("STOP", { err: errText(e) }); process.exit(1); });

/** an order waits for the slowest of three voices, so they are asked more often than for the robots. Jupiter and Kraken count calls: with the robot's own on the same key and address this stays under one a second */
const EVERY_MS: Record<SourceId, number> = { pools: 1_000, jupiter: 2_000, pyth: 1_000, coinbase: 1_000, kraken: 2_000, bitstamp: 1_000, orca: 1_000, raydium: 1_000, meteora: 1_000, pumpswap: 1_000 };
const SLOT_MS = 1_000, LOOK_MS = 2_000, /** no node has shown the pool for so long: nothing opens */ BLIND_MS = 10_000; const /** slots: what a node shows that is so far behind the newest slot does not count */ BEHIND = 25, /** so long without a price for orders is told */ QUIET_MS = 10_000;

async function main() {
  let s: ReturnType<typeof startOrders>; try { s = startOrders(process.argv.slice(2)); } catch (e) { throw new Said(`refusing to start: ${(e as Error).message}`); }
  // a clock that is set back leaves times from before that are now ahead: of the nodes' slots, of words, of the last line. A new process has none of them
  const back = setBack(), still = () => { const ms = back(); if (ms) { log("STOP", { err: `the clock was set back by ${ms} ms: starting anew` }); process.exit(1); } }; setInterval(still, 100);
  const { settings, home } = s, { policy } = settings, id = home.pool.cfg; log("SETTINGS", { cluster: settings.cluster, robot: home.name, home: settings.robots[home.index]!.home, sha256: s.sha256, policyHash: policyOf(settings).hashHex, pool: id, minUsd: home.minUsd });
  const env = { now: Date.now, sleep, fetch, log: (l: string) => log("PRICE", { said: l }), store: { get: () => undefined, set: () => {} } }, slotNodes = home.slotNodes?.map((r, i) => new Node(`slots ${i + 1}`, env, r)), /** how old a block of the price's own pools is */ dated = datedBy(home), marks = new Marks(dated.names, 2, dated.pools), mark = (node: string, asked: number, slot: number) => (dated.joint ? marks.noteNewest(dated.of(node), asked, slot) : marks.note(node, asked, slot)), /** which slot the chain of the pool that is served is in: one node is enough to say that it moves */ own = new Marks(home.rpc.map((_, i) => `node ${i + 1}`), 1);
  const every = (ms: number, f: () => Promise<void>) => void (async () => { for (;;) { const t = Date.now(); try { await f(); } catch (e) { log("FAIL", { stage: "loop", err: errText(e) }); } await sleep(Math.max(200, ms - (Date.now() - t))); } })();

  // ---- the chain: is this the right pool, how much may be open, and which slot is it ----
  const nodes = home.rpc.map((r, i) => ({ node: new Node(`node ${i + 1}`, env, r), /** it has shown the pool, so its slots are of this chain */ shown: false, fits: false })); let cap: bigint | undefined, wrong = "", written = "", lookedAt = 0, last_: { lastSlot: number; lastSec: number } | undefined; /** the chain's clock minus ours, ms, for 20 s: it moves in whole seconds, so the largest is the nearest */ let chain: { t: number; ms: number }[] = [];
  const chainOff = () => { const now = Date.now(); chain = chain.filter((x) => now - x.t < 20_000); return chain.length ? Math.max(...chain.map((x) => x.ms)) : undefined; };
  /** the limit as it is at this moment: nothing opens once the robots' last post is too old for the owner's own close to take, nor when nobody can say how old it is */
  const capNow = () => { const now = Date.now(), top = own.newest(now), off = chainOff(), slow = prices.slow(); if (!last_ || !top || off === undefined || slow === undefined || slow > SLOW_MS || now - lookedAt > BLIND_MS) return 0n; return top.slot > last_.lastSlot || now + off > last_.lastSec * 1_000 ? 0n : cap!; };
  const look = async () => {
    const said = await Promise.all(nodes.map(async (n) => { let p; if (!n.node.may()) return; const asked = Date.now(); try { p = await n.node.picture(accountsOf(settings, home)); } catch { return; } try { const m = checkMarket(settings, home, p.at, p.slot); n.shown = n.fits = true; const top = own.newest(Date.now()); if (top && top.slot - p.slot > BEHIND) return; /* (it stands still, or is late) */ chain.push({ t: asked, ms: m.clock * 1_000 - asked }); return m; } catch (e) { n.fits = false; return (e as Error).message; } })), good = said.filter((x) => typeof x === "object"), bad = said.find((x) => typeof x === "string") as string | undefined;
    if (!good.length && !bad) return; // nobody answers: the limit stays for BLIND_MS
    lookedAt = Date.now();
    if (cap === undefined && !good.length) throw new Said(`refusing to start: ${bad}`); const row = good.length ? JSON.stringify([good[0]!.row]) : written; if (row !== written) { fs.writeFileSync(`${home.marketsFile}.new`, row); fs.renameSync(`${home.marketsFile}.new`, home.marketsFile); written = row; }
    // the lowest that a node says; one that shows something else than at the start: nothing opens, closing goes on
    cap = bad ? 0n : good.map((m) => m.capUsd).reduce((a, x) => (x < a ? x : a)); if (good.length) last_ = { lastSlot: Math.max(...good.map((m) => m.lastSlot)), lastSec: Math.max(...good.map((m) => m.lastSec)) }; if ((bad ?? "") !== wrong) { wrong = bad ?? ""; log(bad ? "ALERT" : "OK", { kind: "market", say: bad ? `${bad}: no openings` : "fits again" }); }
  };
  for (let i = 0; ; i++) { await look(); if (cap !== undefined) break; if (i === 0) log("ALERT", { kind: "nodes", say: "none of this home's nodes shows the pool yet" }); await sleep(1_000); }
  every(LOOK_MS, look); for (const n of nodes) every(SLOT_MS, async () => { const t = Date.now(); if (n.node.may()) try { const x = await n.node.slot(); if (n.shown) { own.note(n.node.name, t, x); if (!slotNodes) mark(n.node.name, t, x); } } catch { /* it is away; the others go on */ } });
  for (const n of slotNodes ?? []) every(SLOT_MS, async () => { const t = Date.now(); if (n.may()) try { mark(n.name, t, await n.slot()); } catch { /* the same */ } });

  // ---- the price ----
  const outs = new Set<http.ServerResponse>(); const noted = new Map<string, number>(), clock = needsClock(policy) ? new Clock(env, home.timeHosts) : undefined; let last: OrderPrice | undefined, line = "", saidAt = Date.now(), quiet = false, late = false;
  const tell = () => {
    still(); const now = Date.now(), heard = prices.heard(); for (const v of heard) if (ofPools(v.id) && v.block !== undefined && v.asked !== noted.get(v.id)) { noted.set(v.id, v.asked); mark(v.id, v.asked, v.block); } // the pools' nodes name slots too
    const slow = prices.slow(), p = priceFor(heard, marks, policy, now, slow), px = p && toUnits(p.px, policy.unitExp);
    if (p && px && (!last || p.at > last.at)) { last = p; line = `${JSON.stringify({ m: id, at: p.at, px: `${px}`, capUsd: `${capNow()}`, chain: chainOff(), ...(last_ ? { until: last_.lastSlot } : {}) })}\n`; for (const o of outs) o.write(line); saidAt = now; if (quiet) { quiet = false; log("OK", { kind: "order_price", say: "there is one again" }); } }
    else if (!quiet && now - saidAt > QUIET_MS) { quiet = true; log("ALERT", { kind: "order_price", say: "no price for orders for 10 s: this home fills none", ...(slow === undefined || slow > SLOWEST_MS ? { clock: slow === undefined ? "not measured" : `may be ${slow} ms behind: set it (chrony, timesyncd)` } : {}) }); }
    const bad = slow !== undefined && slow > SLOW_MS; if (bad !== late) { late = bad; log(bad ? "ALERT" : "OK", { kind: "clock", say: bad ? `this machine's clock may be ${slow} ms behind: no openings, set it (chrony, timesyncd)` : "the clock is good again" }); }
  };
  const prices = new SolPrices(env, MARKET, policy, sourcesOf(policy).map((x) => ({ maker: policy.makers.includes(x), source: makeSource(env, sourceCfg(policy, home, x)) })), { everyMs: EVERY_MS, onAnswer: tell, ...(clock ? { slow: () => clock.slow() } : {}) });
  const web = http.createServer((q, r) => {
    still(); const path = (q.url ?? "/").split("?")[0]; if (path === "/ticks") { r.writeHead(200, { "content-type": "application/x-ndjson" }); if (last && Date.now() - last.at <= SAID_BY_MS) r.write(line); outs.add(r); r.flushHeaders(); r.on("close", () => outs.delete(r)); return; }
    if (path === "/") { const now = Date.now(); r.setHeader("content-type", "application/json"); r.write(JSON.stringify({ order: last ? { px: last.px, ageMs: now - last.at, saidMsAgo: now - saidAt } : null, capUsd: `${capNow()}`, clockMayBeBehindMs: prices.slow() ?? null, chainClockMs: chainOff() ?? null, market: wrong || "fits", nodes: nodes.map((n) => ({ ok: n.node.ok, failed: n.node.failed, code: n.node.code, fits: n.fits })), all: JSON.parse(prices.health()) })); } r.end();
  });
  web.on("error", (e) => { log("STOP", { err: errText(e) }); process.exit(1); }); web.listen(home.port, "127.0.0.1", () => { log("START", { port: (web.address() as { port: number }).port }); clock?.start(); prices.start(); });
}
main().catch((e) => { log("STOP", { err: errText(e) }); process.exit(1); });
