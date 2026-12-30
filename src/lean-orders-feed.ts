/**
 * The orders feed: gives the price servers of one machine the price of every open market, and an order the first price that is from after it came. All of that is `lean/price`; this file finds the markets and speaks HTTP.
 * Reads only: the stack's pools and their relays from the chain, the tokens' pools from the three providers of OF_PROVIDERS (lean/price/settings.ts), their 24 h volume from DexScreener.
 *   OF_RPC_URL (the stack's chain), OF_PROVIDERS, OF_MANIFEST (the public stack manifests, with commas, one for each exchange: what they name is ours, and no other market is served, `pushfeed/ours.ts`), OF_FEEDS (the state files of the price robots, with commas: which feed reads which pools, and whom each serves. Who is on the lists of more than half of them is served, and nobody else: it takes two of three robots to give a market a price, and none of them is needed),
 *   OF_MARKETS (the file it writes for the price servers; `.room` beside it is what it remembers of the depth, `.records` which markets the launcher made: both may be deleted, and are made anew), OF_PORT, OF_MIN_USD (5, the least order)
 *   On a chain that is not mainnet (by its genesis hash) only: OF_ROOM_SHARE (0.1 of the pools' depth; 0 to 1), OF_ROOM_MOST_USD (none but the feed's own; up to 1e9, not under the floor), OF_ROOM_LEAST_USD (200; up to 1e6), OF_ROOM_RISE (of the limit an hour; none; up to 1000).
 *   One that is not such a number stops the start. On mainnet they are not read.
 * GET /ticks: one JSON line per price, `{m, at, px, long, short, capUsd}`, for as long as the connection stays: it serves every order that came before `at` (Date.now of this machine). A buyer pays `long`, a seller gets `short`.
 * GET /order?m=<pool>: an order waits for its price; GET /: health.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { Connection, PublicKey } from "@solana/web3.js";
import { GENESIS_HASH } from "./rpc-failover.ts";
import { createPrices, type Reading, DEVNET_ROOM } from "./lean/price/index.ts";
import { marketOf, toUnits, Volumes } from "./lean/price/market.ts";
import type { MarketCfg } from "./lean/price/pools.ts";
import { fileStore, readProviders, sleep } from "./lean/price/settings.ts";
import { parseAnyFeed } from "./lean/pushfeed/feed.ts";
import { errText, Said } from "./lean/pushfeed/log.ts";
import { Ours, readStack } from "./lean/pushfeed/ours.ts";
import { expandUserPolicy, type FeedEvent } from "./lean/pushfeed/user-policy.ts";
import { parseRelayCfg, RELAY_CFG_SIZE, SOURCE_PUSH } from "./lean/rewrite/vendor/companions/feedrelay.js";
import { deriveRcPda, RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";

const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`), need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
// web3.js writes a provider's own text to the console, and that may quote the address, with a key in it, that it was asked at
console.error = console.warn = () => log("a library wrote a message"); process.on("unhandledRejection", (e) => log(`unhandled: ${errText(e)}`));
process.on("uncaughtException", (e) => { log(`stopped: ${errText(e)}`); process.exit(1); });

function settings() {
  try {
    const stack = readStack(need("OF_MANIFEST")), minUsd = Math.round(Number(process.env.OF_MIN_USD ?? 5) * 1e6), port = Number(need("OF_PORT")); if (!(minUsd >= 0) || !(port >= 0)) throw new Error("OF_MIN_USD and OF_PORT must be numbers");
    return { stack, providers: readProviders(need("OF_PROVIDERS")), feeds: need("OF_FEEDS").split(","), markets: need("OF_MARKETS"), minUsd: `${minUsd}`, port, conn: new Connection(need("OF_RPC_URL"), { commitment: "processed", disableRetryOnRateLimit: true }) };
  } catch (e) { log(`refusing to start: ${(e as Error).message}`); process.exit(1); }
}
const S = settings(), ours = new Ours(S.stack, { list: (p, o) => S.conn.getProgramAccounts(p, o), accounts: (k) => S.conn.getMultipleAccountsInfo(k) }, `${S.markets}.records`), NONE = PublicKey.default.toBase58();
/** where the money is not real a side holds what it held before lean/price: a tenth of the depth, at once. The pool's own vault limits it on chain (hard limits by depth are for mainnet) */
function devnetLimits() {
  const no = (why: string): never => { log(`refusing to start: ${why}`); process.exit(1); };
  const n = (k: string, unset: number, top: number) => { const v = process.env[k]; if (v === undefined || v === "") return unset; const x = Number(v); return x >= 0 && x <= top ? x : no(`${k} is not a number from 0 to ${top}`); };
  const l = { share: n("OF_ROOM_SHARE", DEVNET_ROOM.share, 1), most: n("OF_ROOM_MOST_USD", DEVNET_ROOM.most, 1e9), least: n("OF_ROOM_LEAST_USD", DEVNET_ROOM.least, 1e6), rise: n("OF_ROOM_RISE", DEVNET_ROOM.rise, 1_000), fullFeeBp: DEVNET_ROOM.fullFeeBp };
  return l.most >= l.least ? l : no(`the ceiling OF_ROOM_MOST_USD is under the floor of ${l.least}`);
}
/** Pools of version 8 (RiskController InitRisk since the priced orders) of OUR markets whose relay follows one of our robots' feeds. Every other pool on these feeds costs the price servers a start, and its fills their fees */
const V_ORDERS = 8;
interface Market { cfg: MarketCfg; unitExp: number; /** the most a side that the feed's policy allows, 1e-6 USD */ capUsd: bigint; row: unknown }
let foreign = 0; const markets = new Map<string, Market>(), last = new Map<string, string>(), outs = new Set<http.ServerResponse>();

async function find(): Promise<Market[]> {
  const lists = S.feeds.flatMap((f) => { try { const { feeds, served } = JSON.parse(fs.readFileSync(f, "utf8")) as { feeds: { event: FeedEvent }[]; served?: string[] }; if (!Array.isArray(served)) return []; const on = new Set(served); return [new Map(feeds.filter((x) => on.has(x.event.f)).map((x) => [x.event.f, x.event]))]; } catch { return []; } }), most = Math.floor(S.feeds.length / 2) + 1;
  if (lists.length < most) throw new Said(`${lists.length} of ${S.feeds.length} robots' files say who is served`);
  const events = new Map(lists.flatMap((l) => [...l]).filter(([f]) => lists.filter((l) => l.has(f)).length >= most));
  const [cfgs, relays] = await Promise.all([S.conn.getProgramAccounts(S.stack.controller, { filters: [{ dataSize: RC_CFG_SIZE }] }), S.conn.getProgramAccounts(S.stack.relay, { filters: [{ dataSize: RELAY_CFG_SIZE }] })]);
  if (!cfgs.length || !relays.length) throw new Said("no pools or no relays were shown"); // a node that has lost them says it like this, too: the list stays as it is
  const by = new Map(relays.flatMap((r) => { try { const c = parseRelayCfg(r.account.data as Buffer); return c.mode === 1 && c.sourceType === SOURCE_PUSH && c.percolator.toBase58() === S.stack.core ? [[r.pubkey.toBase58(), c] as const] : []; } catch { return []; /* another layout */ } }));
  const pools = cfgs.flatMap((x) => { const d = x.account.data as Buffer, k = (o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58(); return d.readUInt32LE(0) === 0x43524c50 && d[7] === V_ORDERS ? [{ id: x.pubkey, core: k(8), dex: k(40), market: k(72), lp: k(104), marketId: d.readBigUInt64LE(232) }] : []; }), own = pools.filter((p) => p.core === S.stack.core); try { await ours.know(own); } catch (e) { if (!ours.ready) throw e; log(`new markets wait: ${errText(e)}`); }
  const launched = own.flatMap((p) => { const relay = ours.relayOf(p, p.dex); return relay ? [{ ...p, relay }] : []; }); if (pools.length - launched.length !== foreign) log(`pools that are not of our Core, our exchanges and our launcher: ${(foreign = pools.length - launched.length)}`);
  // the relay that the record names, if it is for this very market: a relay that somebody made for another one at the same address, before it was launched, is not. (`feed` of a market's relay: its exchange; those from before that rule name none)
  const found = launched.flatMap((p) => { const r = by.get(p.relay), feed = r?.sourceAccount.toBase58() ?? "", e = events.get(feed); return r && e && r.market.toBase58() === p.market && r.marketId === p.marketId && [NONE, p.dex].includes(r.feed.toBase58()) ? [{ ...p, feed, e }] : []; });
  const out: Market[] = [];
  for (let i = 0; i < found.length; i += 100) {
    const part = found.slice(i, i + 100), infos = await S.conn.getMultipleAccountsInfo(part.map((f) => new PublicKey(f.feed)));
    part.forEach((f, j) => {
      const a = infos[j], me = f.id.toBase58(), policy = expandUserPolicy(f.e), cfg = marketOf(me, policy); if (!a || !cfg) return;
      const row = { pool: { program: S.stack.controller.toBase58(), cfg: me, percolator: f.core, dex: f.dex, market: f.market, lpPortfolio: f.lp, rcPda: deriveRcPda(S.stack.controller, f.id)[0].toBase58() }, relayCfg: f.relay, relayRoot: S.stack.relayRoot, pusherSet: S.stack.pushSet, capUsd: "0", minUsd: S.minUsd };
      out.push({ cfg, unitExp: policy.unitExp, capUsd: parseAnyFeed(a.data as Buffer)?.limited?.capUsd ?? 0n, row });
    });
  }
  return out;
}
const volumes = new Volumes({ now: Date.now, fetch, log }), poolsOf = (m: Market) => m.cfg.pools.map((p) => p.pool), cfgs = () => [...markets.values()].map((m) => ({ ...m.cfg, dexVol24hUsd: volumes.usd(poolsOf(m)) }));
let was = "";
async function look() {
  const now = await find(), text = JSON.stringify(now.map((m) => m.row)), added = now.filter((m) => !markets.has(m.cfg.id));
  if (added.length) await volumes.read(added.flatMap(poolsOf)); // before the first look at their depth: the room follows the least of an hour
  markets.clear(); for (const m of now) markets.set(m.cfg.id, m); for (const k of [...last.keys()]) if (!markets.has(k)) last.delete(k); prices?.set(cfgs());
  if (text !== was) { fs.writeFileSync(`${S.markets}.new`, text); fs.renameSync(`${S.markets}.new`, S.markets); was = text; log(`markets: ${now.length}`); }
}
function tick(id: string, r: Reading) {
  const m = markets.get(id), px = m && toUnits(r.px, m.unitExp), long = m && toUnits(r.long, m.unitExp), short = m && toUnits(r.short, m.unitExp); if (!m || !px || !long || !short) return;
  const room = BigInt(Math.floor(prices!.room(id) * 1e6)), line = JSON.stringify({ m: id, at: r.at, px: `${px}`, long: `${long}`, short: `${short}`, capUsd: `${room < m.capUsd ? room : m.capUsd}` }) + "\n";
  last.set(id, line); for (const o of outs) o.write(line);
}
const every = async (ms: number, f: () => Promise<void>, what: string) => { for (;;) { try { await f(); } catch (e) { log(`${what}: ${errText(e)}`); } await sleep(ms); } };

let prices: ReturnType<typeof createPrices> | undefined;
let genesis = ""; for (let i = 0; !genesis; i++) try { genesis = await S.conn.getGenesisHash(); } catch (e) { log(`the stack's chain does not answer: ${errText(e)}`); if (i === 9) process.exit(1); await sleep(1_000); }
if (!fs.existsSync(S.markets)) fs.writeFileSync(S.markets, "[]");
try { await look(); } catch (e) { log(`markets: ${errText(e)}`); }
prices = createPrices({ now: Date.now, sleep, fetch, log, store: fileStore(`${S.markets}.room`) }, { providers: S.providers, markets: cfgs(), devnet: genesis !== GENESIS_HASH.mainnet, chain: genesis, ...(genesis !== GENESIS_HASH.mainnet ? { limits: devnetLimits() } : {}) });
prices.onReading = tick;
void every(3_000, look, "markets"); void every(600_000, () => volumes.read([...markets.values()].flatMap(poolsOf)), "volume");
http.createServer((q, r) => {
  const u = new URL(q.url ?? "/", "http://x");
  if (u.pathname === "/ticks") { r.writeHead(200, { "content-type": "application/x-ndjson" }); last.forEach((t) => r.write(t)); outs.add(r); r.on("close", () => outs.delete(r)); return; }
  if (u.pathname === "/order") prices!.want(String(u.searchParams.get("m"))); else if (u.pathname === "/") { r.setHeader("content-type", "application/json"); r.write(prices!.health()); }
  r.end();
}).listen(S.port, "127.0.0.1", () => log("up"));
