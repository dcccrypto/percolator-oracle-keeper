/**
 * lean-sol-orders.ts: gives the order server of ONE home its own price of SOL (src/lean/solprice/ORDERS.md). It has no key, signs nothing and writes one file: the line of the market for the server.
 *   npm run lean-sol-orders -- --settings FILE --home FILE
 * `settings` is the robots' own file, `home` says where this home's nodes and keys of the price services lie and which pool is served. The number is made here, of this home's sources, by the robots' rule; the price on the chain is never read.
 * GET /ticks: one JSON line per price, `{m, at, px, capUsd}` (px in 1e-6 USD of one SOL), for as long as the connection stays: it serves every order that came before `at` (Date.now of this machine). No line: no price.
 * GET /order, /hot: nothing to do, every source is asked all the time, so nobody who sends orders chooses when. GET /: health.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { Node } from "./lean/price/nodes.ts";
import { toUnits } from "./lean/price/market.ts";
import { sleep } from "./lean/price/settings.ts";
import { errText, pfp, Said } from "./lean/pushfeed/log.ts";
import { accountsOf, checkMarket } from "./lean/solprice/market.ts";
import { Marks, priceFor, SAID_BY_MS, type OrderPrice } from "./lean/solprice/orders.ts";
import { SolPrices } from "./lean/solprice/prices.ts";
import { MARKET, policyOf, POOLS, startOrders } from "./lean/solprice/settings.ts";
import { makeSource, type SourceId } from "./lean/solprice/sources.ts";

const log = (event: string, x: Record<string, unknown>) => console.log(`${new Date().toISOString()} ${pfp(event, x)}`);
console.error = console.warn = () => log("FAIL", { stage: "library", err: "a library wrote a message" });
process.on("unhandledRejection", (e) => log("FAIL", { stage: "unhandled", err: errText(e) })); process.on("uncaughtException", (e) => { log("STOP", { err: errText(e) }); process.exit(1); });

/** an order waits for the slowest of three voices, so they are asked more often than for the robots. Jupiter and Kraken count calls: with the robot's own on the same key and address this stays under one a second */
const EVERY_MS: Record<SourceId, number> = { pools: 1_000, jupiter: 2_000, pyth: 1_000, coinbase: 1_000, kraken: 2_000, bitstamp: 1_000 };
const SLOT_MS = 1_000, LOOK_MS = 2_000, /** no node has shown the pool for so long: nothing opens */ BLIND_MS = 15_000, /** so long without a price for orders is told */ QUIET_MS = 10_000;

async function main() {
  let s: ReturnType<typeof startOrders>; try { s = startOrders(process.argv.slice(2)); } catch (e) { throw new Said(`refusing to start: ${(e as Error).message}`); }
  const { settings, home } = s, { policy } = settings, id = home.pool.cfg; log("SETTINGS", { cluster: settings.cluster, robot: home.name, home: settings.robots[home.index]!.home, sha256: s.sha256, policyHash: policyOf(settings).hashHex, pool: id, minUsd: home.minUsd });
  const env = { now: Date.now, sleep, fetch, log: (l: string) => log("PRICE", { said: l }), store: { get: () => undefined, set: () => {} } }, marks = new Marks([...home.rpc.map((_, i) => `node ${i + 1}`), "pools"]);
  const every = (ms: number, f: () => Promise<void>) => void (async () => { for (;;) { const t = Date.now(); try { await f(); } catch (e) { log("FAIL", { stage: "loop", err: errText(e) }); } await sleep(Math.max(200, ms - (Date.now() - t))); } })();

  // ---- the chain: is this the right pool, how much may be open, and which slot is it ----
  const nodes = home.rpc.map((r, i) => ({ node: new Node(`node ${i + 1}`, env, r), /** it has shown the pool, so its slots are of this chain */ shown: false, fits: false })); let cap: bigint | undefined, wrong = "", written = "", lookedAt = 0; const capNow = () => (Date.now() - lookedAt > BLIND_MS ? 0n : cap!);
  const look = async () => {
    const said = await Promise.all(nodes.map(async (n) => { let p; if (!n.node.may()) return; try { p = await n.node.picture(accountsOf(settings, home)); } catch { return; } try { const m = checkMarket(settings, home, p.at, p.slot); n.shown = n.fits = true; return m; } catch (e) { n.fits = false; return (e as Error).message; } })), good = said.filter((x) => typeof x === "object"), bad = said.find((x) => typeof x === "string") as string | undefined;
    if (!good.length && !bad) return; // nobody answers: the limit stays for BLIND_MS
    lookedAt = Date.now();
    if (cap === undefined && !good.length) throw new Said(`refusing to start: ${bad}`); const row = good.length ? JSON.stringify([good[0]!.row]) : written; if (row !== written) { fs.writeFileSync(`${home.marketsFile}.new`, row); fs.renameSync(`${home.marketsFile}.new`, home.marketsFile); written = row; }
    // the lowest that a node says; one that shows something else than at the start: nothing opens, closing goes on
    cap = bad ? 0n : good.map((m) => m.capUsd).reduce((a, x) => (x < a ? x : a)); if ((bad ?? "") !== wrong) { wrong = bad ?? ""; log(bad ? "ALERT" : "OK", { kind: "market", say: bad ? `${bad}: no openings` : "fits again" }); }
  };
  for (let i = 0; ; i++) { await look(); if (cap !== undefined) break; if (i === 0) log("ALERT", { kind: "nodes", say: "none of this home's nodes shows the pool yet" }); await sleep(1_000); }
  every(LOOK_MS, look); for (const n of nodes) every(SLOT_MS, async () => { const t = Date.now(); if (n.node.may()) try { const x = await n.node.slot(); if (n.shown) marks.note(n.node.name, t, x); } catch { /* it is away; the others go on */ } });

  // ---- the price ----
  const outs = new Set<http.ServerResponse>(); let last: OrderPrice | undefined, line = "", saidAt = Date.now(), quiet = false, noted = 0;
  const tell = () => {
    const now = Date.now(), heard = prices.heard(), pools = heard.find((v) => v.id === "pools"); if (pools?.block !== undefined && pools.asked !== noted) marks.note("pools", (noted = pools.asked), pools.block); // the pools' node is the third that names a slot
    const p = priceFor(heard, marks, policy, now), px = p && toUnits(p.px, policy.unitExp);
    if (p && px && (!last || p.at > last.at)) { last = p; line = `${JSON.stringify({ m: id, at: p.at, px: `${px}`, capUsd: `${capNow()}` })}\n`; for (const o of outs) o.write(line); saidAt = now; if (quiet) { quiet = false; log("OK", { kind: "order_price", say: "there is one again" }); } }
    else if (!quiet && now - saidAt > QUIET_MS) { quiet = true; log("ALERT", { kind: "order_price", say: "no price for orders for 10 s: this home fills none" }); }
  };
  const pools = policy.pools.map((l) => ({ ...POOLS[0]!, ...l })), prices = new SolPrices(env, MARKET, policy, [...policy.makers, ...policy.witnesses].map((x) => ({ maker: policy.makers.includes(x), source: makeSource(env, { id: x, ...(x === "pools" ? { pools, maxSpreadBps: policy.maxSpreadBps, node: home.node! } : {}), ...(home.keys[x] ? { key: home.keys[x] } : {}), ...(home.hosts[x] ? { host: home.hosts[x] } : {}) }) })), { everyMs: EVERY_MS, onAnswer: tell });
  const web = http.createServer((q, r) => {
    const path = (q.url ?? "/").split("?")[0]; if (path === "/ticks") { r.writeHead(200, { "content-type": "application/x-ndjson" }); if (last && Date.now() - last.at <= SAID_BY_MS) r.write(line); outs.add(r); r.flushHeaders(); r.on("close", () => outs.delete(r)); return; }
    if (path === "/") { const now = Date.now(); r.setHeader("content-type", "application/json"); r.write(JSON.stringify({ order: last ? { px: last.px, ageMs: now - last.at, saidMsAgo: now - saidAt } : null, capUsd: `${capNow()}`, market: wrong || "fits", nodes: nodes.map((n) => ({ ok: n.node.ok, failed: n.node.failed, code: n.node.code, fits: n.fits })), all: JSON.parse(prices.health()) })); } r.end();
  });
  web.on("error", (e) => { log("STOP", { err: errText(e) }); process.exit(1); }); web.listen(home.port, "127.0.0.1", () => { log("START", { port: (web.address() as { port: number }).port }); prices.start(); });
}
main().catch((e) => { log("STOP", { err: errText(e) }); process.exit(1); });
