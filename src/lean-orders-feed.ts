/**
 * Runs lean/orders-feed.ts next to one price server. Reads only: the stack's pools and their relays from the chain, the tokens' DEX pools from a mainnet RPC.
 *   OF_RPC_URL, OF_POOL_RPC_URL (one or more, best first, with commas between: when one refuses, stands still or names a slot that can not be, the next one is asked; the slots are heard from all of them, and from `url|0` only that. What two of them say counts, so three are better than two: with one of two away, the other one alone is believed only as far as it is safe), OF_MANIFEST (public stack manifest), OF_FEEDS (the state file of this machine's pusher: which feed reads which pools),
 *   OF_MARKETS (file it writes for the price server), OF_PORT, OF_READS (3.2, calls a second to one node, and 8 at once: never more than 40 in 10 s, what a free node takes), OF_MIN_USD (5),
 *   OF_CAP_SHARE: a side of a market may be worth this share of the token's DEX pools: 0.1 where the money is not real, on mainnet 0.00035 and never more (lean/orders-feed.ts)
 * GET /ticks: one JSON line per price, for as long as the connection stays; GET /hot?m=<pool>: somebody has it open; GET /order?m=<pool>: an order waits for its price; GET /: health.
 * One service can serve several price servers on one machine; it and they use the clock of the machine (Date.now).
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { format } from "node:util";
import { Connection, PublicKey } from "@solana/web3.js";
import { capShare, listen, OrdersFeed, type FeedMarket, type Tick } from "./lean/orders-feed.ts";
import { parseAnyFeed } from "./lean/pushfeed/feed.ts";
import { loadPolicy } from "./lean/pushfeed/policy.ts";
import { urlSecrets } from "./lean/pushfeed/config.ts";
import { makeMasker } from "./lean/pushfeed/log.ts";
import { expandUserPolicy, type FeedEvent } from "./lean/pushfeed/user-policy.ts";
import { parseRelayCfg, RELAY_CFG_SIZE, SOURCE_PUSH } from "./lean/rewrite/vendor/companions/feedrelay.js";
import { deriveRcPda, RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";

const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
const NODES = need("OF_POOL_RPC_URL").split(",").map((u) => u.trim()).filter(Boolean).map((u) => ({ url: u.replace(/\|0$/, ""), ear: u.endsWith("|0") })), POOL_URLS = NODES.map((n) => n.url); if (NODES.every((n) => n.ear)) throw new Error("OF_POOL_RPC_URL: no node to read from");
// a node can repeat the path of a request, with the key in it, in what it answers; web3.js writes such errors to the console by itself
const { mask, addSecret } = makeMasker(); [need("OF_RPC_URL"), ...POOL_URLS].flatMap(urlSecrets).forEach(addSecret); const masked = (f: (...a: unknown[]) => void) => (...a: unknown[]) => f(mask(format(...a)));
console.log = masked(console.log.bind(console)); console.warn = masked(console.warn.bind(console)); console.error = masked(console.error.bind(console));
process.on("uncaughtException", (e) => { console.error(e?.stack ?? String(e)); process.exit(1); });
const now = Date.now, log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
const M = JSON.parse(fs.readFileSync(need("OF_MANIFEST"), "utf8")), id = (n: string) => new PublicKey(M.programs[n].id), rc = id("risk_controller"), relayProg = id("feed_relay");
const conn = new Connection(need("OF_RPC_URL"), { commitment: "processed", disableRetryOnRateLimit: true }), of = (ear: boolean) => NODES.filter((n) => n.ear === ear).map((n) => new Connection(n.url, { commitment: "processed", disableRetryOnRateLimit: true }));
const outs = new Set<http.ServerResponse>(), send = (t: Tick) => { const s = JSON.stringify(t) + "\n"; for (const r of outs) r.write(s); };
const hear = () => listen(of(false), { now, log, rate: Number(process.env.OF_READS ?? 3.2), burst: 8, ears: of(true) }), heard = hear();
const share = capShare(process.env.OF_CAP_SHARE, await conn.getGenesisHash()); log(`a side may be worth ${share * 100} % of a token's pools`);
const feed = new OrdersFeed({ ...heard, now, send, log, capShare: share });
// the least depth of the last day outlives a restart
const DEPTHS = `${need("OF_MARKETS")}.depths`; try { feed.remember(fs.readFileSync(DEPTHS, "utf8")); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") log(`depths: ${String((e as Error).message).slice(0, 160)}`); }
setInterval(() => { try { fs.writeFileSync(`${DEPTHS}.new`, feed.depths); fs.renameSync(`${DEPTHS}.new`, DEPTHS); } catch (e) { log(`depths: ${String((e as Error).message).slice(0, 160)}`); } }, 10_000);
/** pools of version 8 (RiskController InitRisk since the priced orders) whose relay follows one of our pushers' feeds */
const V_ORDERS = 8;
let was = "";
async function look() {
  const events = new Map<string, FeedEvent>(JSON.parse(fs.readFileSync(need("OF_FEEDS"), "utf8")).feeds.map((x: { event: FeedEvent }) => [x.event.f, x.event]));
  const [cfgs, relays] = await Promise.all([conn.getProgramAccounts(rc, { filters: [{ dataSize: RC_CFG_SIZE }] }), conn.getProgramAccounts(relayProg, { filters: [{ dataSize: RELAY_CFG_SIZE }] })]);
  const by = new Map<string, { at: string; feed: string }>(); for (const r of relays) { try { const c = parseRelayCfg(r.account.data as Buffer); if (c.mode === 1 && c.sourceType === SOURCE_PUSH) by.set(c.market.toBase58(), { at: r.pubkey.toBase58(), feed: c.sourceAccount.toBase58() }); } catch { /* another layout */ } }
  const found = cfgs.flatMap((x) => { const d = x.account.data as Buffer, k = (o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58(); if (d.readUInt32LE(0) !== 0x43524c50 || d[7] !== V_ORDERS) return []; const r = by.get(k(72)), e = r && events.get(r.feed); return r && e ? [{ id: x.pubkey, core: k(8), dex: k(40), market: k(72), lp: k(104), relay: r.at, feed: r.feed, e }] : []; });
  const ms: FeedMarket[] = [], rows: unknown[] = [];
  for (let i = 0; i < found.length; i += 100) {
    const part = found.slice(i, i + 100), infos = await conn.getMultipleAccountsInfo(part.map((f) => new PublicKey(f.feed)));
    part.forEach((f, j) => { const a = infos[j]; if (!a) return; const x = parseAnyFeed(a.data as Buffer), cap = x?.limited?.capUsd ?? 0n, me = f.id.toBase58();
      ms.push({ id: me, policy: loadPolicy(expandUserPolicy(f.e), "<feed-log>").policy, capUsd: cap });
      rows.push({ pool: { program: rc.toBase58(), cfg: me, percolator: f.core, dex: f.dex, market: f.market, lpPortfolio: f.lp, rcPda: deriveRcPda(rc, f.id)[0].toBase58() }, relayCfg: f.relay, relayRoot: M.singletons.relayRoot, pusherSet: M.singletons.pushSet, capUsd: "0", minUsd: `${Math.round(Number(process.env.OF_MIN_USD ?? 5) * 1e6)}` }); });
  }
  feed.set(ms); const text = JSON.stringify(rows), file = need("OF_MARKETS"); if (text !== was) { fs.writeFileSync(`${file}.new`, text); fs.renameSync(`${file}.new`, file); was = text; log(`markets: ${rows.length}`); }
}
const every = (ms: number, f: () => Promise<void>, what: string) => { const go = () => f().catch((e) => log(`${what}: ${String(e?.message ?? e).slice(0, 160)}`)).finally(() => setTimeout(go, ms)); return go(); };
if (!fs.existsSync(need("OF_MARKETS"))) fs.writeFileSync(need("OF_MARKETS"), "[]");
http.createServer((q, r) => {
  const u = new URL(q.url ?? "/", "http://x");
  if (u.pathname === "/ticks") { r.writeHead(200, { "content-type": "application/x-ndjson" }); feed.last.forEach((t) => r.write(JSON.stringify(t) + "\n")); outs.add(r); r.on("close", () => outs.delete(r)); return; }
  if (u.pathname === "/hot") { feed.hot(String(u.searchParams.get("m"))); return r.end(); }
  if (u.pathname === "/order") { feed.order(String(u.searchParams.get("m"))); return r.end(); }
  r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ hot: feed.hotCount, fails: feed.fails, anew, ages: Object.fromEntries([...feed.last].map(([k, t]) => [k, Math.round(now() - t.at)])) }));
}).listen(Number(need("OF_PORT")), "127.0.0.1", () => log("up"));
void every(3_000, look, "markets");
setInterval(() => void feed.round(), 20);
let anew = 0; setInterval(() => { const m = feed.stuck(); if (m) { anew++; log(`orders have no price (${m} and all others) though a node answers and the chain runs: the nodes are set up anew`); feed.start(hear()); } }, 1_000);
process.on("unhandledRejection", (e) => log(`unhandled: ${String((e as Error)?.message ?? e).slice(0, 160)}`));
