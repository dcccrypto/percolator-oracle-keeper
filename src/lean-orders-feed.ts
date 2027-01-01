/**
 * The orders feed: gives the price servers of one machine the price of every open market, and an order the first price that is from after it came. All of that is `lean/price`; this file finds the markets and speaks HTTP.
 * Reads only: the stack's pools and their relays from the chain, the tokens' pools from the three providers of OF_PROVIDERS (lean/price/settings.ts), their 24 h volume from DexScreener.
 *   OF_RPC_URL (the stack's chain), OF_PROVIDERS, OF_MANIFEST (the public stack manifests, with commas, one for each exchange: what they name is ours, and no other market is served, `pushfeed/ours.ts`), OF_FEEDS (the state files of the price robots, with commas: which feed reads which pools, and whom each serves. Who is on the lists of more than half of them is served, and nobody else: it takes two of three robots to give a market a price, and none of them is needed),
 *   OF_MARKETS (the file it writes for the price servers; `.room` beside it is what it remembers of the depth, `.ours` the markets that are proven ours, `pushfeed/ours.ts`: a start begins with them), OF_PORT, OF_MIN_USD (5, the least order)
 *   On a chain that is not mainnet (by its genesis hash) only: OF_ROOM_SHARE (0.1 of the pools' depth; 0 to 1), OF_ROOM_MOST_USD (none but the feed's own; up to 1e9, not under the floor), OF_ROOM_LEAST_USD (200; up to 1e6), OF_ROOM_RISE (of the limit an hour; none; up to 1000).
 *   One that is not such a number stops the start. On mainnet they are not read.
 * A side has no room once the chain shows that the last price that the market's robots agreed on is more than 150 slots old (`YOUNG_SLOTS`): `capUsd` is 0 until a newer one is shown, by the chain or by the relay. Without an answer a room that was open stays open, and a start goes by what the relay remembers.
 * The price goes on all the same, and with it every close that the pool's record covers. One that it does not cover keeps to the limit like an opening (percolator-lean, `PoolOrders.lean` `capGate`), so it waits for the robots.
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
import { Ours, readStack, type Mine, type Named } from "./lean/pushfeed/ours.ts";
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
const S = settings(), ours = new Ours(S.stack, (p, o) => S.conn.getProgramAccounts(p, { commitment: "confirmed", ...o }), log, `${S.markets}.ours`), NONE = PublicKey.default.toBase58();
/** where the money is not real a side holds what it held before lean/price: a tenth of the depth, at once. The pool's own vault limits it on chain (hard limits by depth are for mainnet) */
function devnetLimits() {
  const no = (why: string): never => { log(`refusing to start: ${why}`); process.exit(1); };
  const n = (k: string, unset: number, top: number) => { const v = process.env[k]; if (v === undefined || v === "") return unset; const x = Number(v); return x >= 0 && x <= top ? x : no(`${k} is not a number from 0 to ${top}`); };
  const l = { share: n("OF_ROOM_SHARE", DEVNET_ROOM.share, 1), most: n("OF_ROOM_MOST_USD", DEVNET_ROOM.most, 1e9), least: n("OF_ROOM_LEAST_USD", DEVNET_ROOM.least, 1e6), rise: n("OF_ROOM_RISE", DEVNET_ROOM.rise, 1_000), fullFeeBp: DEVNET_ROOM.fullFeeBp };
  return l.most >= l.least ? l : no(`the ceiling OF_ROOM_MOST_USD is under the floor of ${l.least}`);
}
/** Pools of version 8 (RiskController InitRisk since the priced orders) of OUR markets whose relay follows one of our robots' feeds. Every other pool on these feeds costs the price servers a start, and its fills their fees */
const V_ORDERS = 8;
/** slots: nothing is opened on a market whose robots agreed on a price longer ago than this (the relay's `maxSourceAge` of a user market). Robots that run post every few seconds, also a price that rests */
const YOUNG_SLOTS = 150, /** for when to ask, never for the answer: a slot is taken as so many ms (devnet: about 240) */ SLOT_MS = 250, /** the relay keeps a hash for 5 s: a post may be so many slots ahead of the slot beside it */ AHEAD = 20;
interface Market { cfg: MarketCfg; unitExp: number; /** the account that the market's robots post to */ feed: string; row: unknown }
/** what a robots' feed showed: the most a side that its policy allows (1e-6 USD), the newest slot of a price of theirs and until when (`performance.now`) that one seems young; and by the chain's own word (`askChain`): the slot of their price, and whether it is young */
interface Posted { capUsd: bigint; seen: bigint; youngUntil: number; post: bigint; young: boolean }
const posted = new Map<string, Posted>();
const markets = new Map<string, Market>(), last = new Map<string, string>(), outs = new Set<http.ServerResponse>();

interface Row { pool: { cfg: string; percolator: string; dex: string; market: string; lpPortfolio: string }; relayCfg: string }
/** the list as this start finds it: what was served is ours. One goes from here when its relay is shown, which says its number; until then its row stays as it is */
const before = new Map<string, Row>(); try { for (const r of JSON.parse(fs.readFileSync(S.markets, "utf8")) as Row[]) if (r.pool.percolator === S.stack.core && S.stack.exchanges.has(r.pool.dex)) before.set(r.pool.cfg, r); } catch { /* none yet */ }
/** the price feed that this relay follows, if it is for this market. (Its own `feed`: the exchange; those from before that rule name none) */
const relayOf = (d: Buffer) => { try { const c = parseRelayCfg(d); return c.mode === 1 && c.sourceType === SOURCE_PUSH && c.percolator.toBase58() === S.stack.core ? c : undefined; } catch { return undefined; /* another layout */ } };
const feedOf = (d: Buffer, m: Mine) => { const c = relayOf(d); return c && c.market.toBase58() === m.market && `${c.marketId}` === m.marketId && [NONE, m.dex].includes(c.feed.toBase58()) ? c.sourceAccount.toBase58() : undefined; };
const seen = (m: Mine, id: string, lp: string) => { if (!m.pools.some((x) => x.id === id)) m.pools.push({ id, lp }); };
/** pools of our Core without a proof */ let without: Named[] = [], asking = false, wake = () => {}, question = Promise.resolve();
/** Never waited for: what is known is served and priced meanwhile. If it brought something, the next look is now */
function ask() {
  if (asking) return; asking = true; const late = sleep(20_000).then(() => { throw new Said("no answer in 20 s"); });
  question = Promise.race([ours.ask(without), late]).then((more) => { if (more) wake(); }, (e) => log(`new markets wait: ${errText(e)}`)).finally(() => { asking = false; late.catch(() => {}); });
}

/** One that does not answer is as one that refuses: what is known is served without it. At a start everybody waits for it, so it has 5 s; while it runs nobody does */
const inTime = <T>(p: Promise<T>): Promise<T> => { const ms = prices ? 20_000 : 5_000; let t: NodeJS.Timeout; return Promise.race([p, new Promise<never>((_, no) => { t = setTimeout(() => no(new Said(`no answer in ${ms / 1_000} s`)), ms); })]).finally(() => clearTimeout(t)); };
async function find(): Promise<Market[]> {
  const lists = S.feeds.flatMap((f) => { try { const { feeds, served } = JSON.parse(fs.readFileSync(f, "utf8")) as { feeds: { event: FeedEvent }[]; served?: string[] }; if (!Array.isArray(served)) return []; const on = new Set(served); return [new Map(feeds.filter((x) => on.has(x.event.f)).map((x) => [x.event.f, x.event]))]; } catch { return []; } }), most = Math.floor(S.feeds.length / 2) + 1;
  if (lists.length < most) throw new Said(`${lists.length} of ${S.feeds.length} robots' files say who is served`);
  const events = new Map(lists.flatMap((l) => [...l]).filter(([f]) => lists.filter((l) => l.has(f)).length >= most));
  // "confirmed": what is kept is not from a state that is taken back
  const [cfgs, relays] = await Promise.all([[S.stack.controller, RC_CFG_SIZE] as const, [S.stack.relay, RELAY_CFG_SIZE] as const].map(([p, dataSize]) => inTime(S.conn.getProgramAccounts(p, { commitment: "confirmed", filters: [{ dataSize }] })).catch((e) => { log(`accounts of ${p.toBase58()}: ${errText(e)}`); return []; })));
  const pools = cfgs!.flatMap((x) => { const d = x.account.data as Buffer, k = (o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58(); return d.readUInt32LE(0) === 0x43524c50 && d[7] === V_ORDERS && k(8) === S.stack.core ? [{ id: x.pubkey.toBase58(), dex: k(40), market: k(72), lp: k(104), marketId: d.readBigUInt64LE(232) }] : []; });
  const by = new Map(relays!.map((r) => [r.pubkey.toBase58(), r.account.data as Buffer]));
  for (const [id, r] of before) { const d = by.get(r.relayCfg), c = d && relayOf(d); if (!d) continue; before.delete(id); if (c?.market.toBase58() === r.pool.market) seen(ours.add({ market: r.pool.market, marketId: c.marketId }, r.pool.dex, r.relayCfg), id, r.pool.lpPortfolio); }
  for (const p of pools) { const m = ours.get(p, p.dex); if (m) seen(m, p.id, p.lp); }
  for (const m of ours.all()) { const d = by.get(m.relay); if (d) m.feed = feedOf(d, m); } // one that is not shown is as it was
  ours.save(); without = pools.filter((p) => { const m = ours.get(p, p.dex); return !m?.feed || !by.has(m.relay); }); // (also one whose relay is not there: its record may name another one by now)
  const found = [...ours.all()].flatMap((m) => { const e = m.feed && events.get(m.feed); return e ? m.pools.map((p) => ({ ...m, id: p.id, lp: p.lp, feed: m.feed!, e })) : []; });
  return found.flatMap((f) => {
    const me = f.id, policy = expandUserPolicy(f.e), cfg = marketOf(me, policy); if (!cfg) return [];
    const row = { pool: { program: S.stack.controller.toBase58(), cfg: me, percolator: S.stack.core, dex: f.dex, market: f.market, lpPortfolio: f.lp, rcPda: deriveRcPda(S.stack.controller, new PublicKey(f.id))[0].toBase58() }, relayCfg: f.relay, relayRoot: S.stack.relayRoot, pusherSet: S.stack.pushSet, capUsd: "0", minUsd: S.minUsd };
    return [{ cfg, unitExp: policy.unitExp, feed: f.feed, row }];
  });
}
const fresh = (k: string): Posted => posted.get(k) ?? { capUsd: 0n, seen: -1n, youngUntil: 0, post: -1n, young: false };
/** what one answer showed of a feed, with the chain's slot beside it. Only a price that is newer than all before seems young again: not the same from a node that stands still. An older one, from a node that is behind, says nothing, nor does one from far beyond the chain's slot */
function show(now: Posted, shown: NonNullable<ReturnType<typeof parseAnyFeed>>, slot: number | undefined, asked: number) {
  const age = slot === undefined ? undefined : slot - Number(shown.publishSlot); if (age === undefined || age < -YOUNG_SLOTS || shown.publishSlot < now.seen) return;
  const till = asked + (YOUNG_SLOTS - Math.max(age, 0)) * SLOT_MS; now.youngUntil = shown.publishSlot > now.seen ? till : Math.min(now.youngUntil, till); now.seen = shown.publishSlot;
}
/** what somebody on the way says, mostly out of his memory: the orders relay keeps what its websocket told it. A young price there is one that the robots did post, so it gives room when it is newer than all that the chain showed. An old one proves nothing (the websocket may be told no more): it says whom to ask about. A start, and a market that is back on the list, begin with it */
async function hear(keys: string[]) {
  if (!keys.length) return; const asked = performance.now();
  // the chain's slot, asked beside the prices. The one that comes with the accounts is not it behind the orders relay (there: that of the oldest write among them). With a "processed" blockhash comes the chain's, from the relay out of its memory
  const [told, slot] = await Promise.all([
    inTime(S.conn.getMultipleAccountsInfoAndContext(keys.map((k) => new PublicKey(k)))).catch((e) => { log(`markets: ${errText(e)}, asked for the price feeds`); return undefined; }),
    inTime(S.conn.getLatestBlockhashAndContext("processed")).then((x) => x.context.slot, (e) => { log(`markets: ${errText(e)}, asked for the slot`); return undefined; }),
  ]);
  if (!told) return; const all = told.value.map((a) => a && parseAnyFeed(a.data as Buffer)), /* without the chain's slot: the newest that this answer knows of */ least = Math.max(told.context.slot, ...all.map((x) => Number(x?.publishSlot ?? 0n)));
  const again: string[] = []; keys.forEach((k, j) => {
    const shown = all[j], now = { ...fresh(k) }; if (!told.value[j] || (shown && shown.publishSlot < now.seen)) return;
    now.capUsd = shown?.limited?.capUsd ?? 0n;
    if (shown) { show(now, shown, slot, asked); const age = (slot ?? least) - Number(shown.publishSlot); if (!now.young && shown.publishSlot > now.post && age >= -AHEAD && age <= YOUNG_SLOTS) { now.young = true; now.seen = shown.publishSlot; again.push(k); } }
    if (posted.has(k) || now.young) posted.set(k, now); // of one that nobody has shown to be young nothing is known yet
  });
  tell([], again);
}
/** reads the robots' feeds, on a loop of their own: the lists may take long, and a price grows old meanwhile. Of a feed that is new here the chain is asked at once */
async function readFeeds(keys: string[]) {
  for (let i = 0; i < keys.length; i += 100) {
    const all = keys.slice(i, i + 100), first = new Set(all.filter((k) => !posted.has(k))); await hear(all);
    await askChain(all.filter((k) => { const p = posted.get(k); return first.has(k) || !p?.young || p.youngUntil <= performance.now(); }));
  }
}
const names = (l: string[]) => `${l.slice(0, 5).join(", ")}${l.length > 5 ? ` and ${l.length - 5} more` : ""}`;
function tell(old: string[], again: string[]) {
  if (old.length) log(`no room: the last price of their robots is more than ${YOUNG_SLOTS} slots old: ${names(old)}`); if (again.length) log(`room: their robots post: ${names(again)}`);
}
/** whether their last price is young, by the chain's own word: of a confirmed state, and by the slot of that same state. With a `minContextSlot` the question goes past every memory on the way: the relay and our gateway hand it on to the node. A state from before the last one says nothing, nor does a post ahead of its own state; and while the newest post that anybody showed may be young, an older one shuts nothing (a node that stands still). Who gets no answer stays as he was, and is asked about again in 3 s: a node that is quiet says nothing of the robots. At a start nothing may be opened until somebody shows a young price */
async function askChain(keys: string[]) {
  if (!keys.length) return; const asked = performance.now();
  const r = await inTime(S.conn.getMultipleAccountsInfoAndContext(keys.map((k) => new PublicKey(k)), { commitment: "confirmed", minContextSlot: 0 })).catch((e) => { log(`markets: ${errText(e)}, asked for the age of ${keys.length} prices`); return undefined; });
  const old: string[] = [], again: string[] = []; if (r) keys.forEach((k, j) => {
    const a = r.value[j]; if (!a) return; const shown = parseAnyFeed(a.data as Buffer), was = posted.get(k), now = { ...fresh(k), capUsd: shown?.limited?.capUsd ?? 0n };
    if (shown) { const age = r.context.slot - Number(shown.publishSlot); if (age < 0 || shown.publishSlot < now.post) return; show(now, shown, r.context.slot, asked); if (r.context.slot - Number(shown.publishSlot > now.seen ? shown.publishSlot : now.seen) > YOUNG_SLOTS) now.young = false; else if (shown.publishSlot > now.post) now.young = true; now.post = shown.publishSlot; if (now.young !== (was?.young ?? true) && shown.publishSlot > 0n /* (else it has had no price yet) */) (now.young ? again : old).push(k); }
    posted.set(k, now);
  });
  tell(old, again);
}
const feedsOf = (l: Market[]) => [...new Set(l.map((m) => m.feed))];
const volumes = new Volumes({ now: Date.now, fetch, log }), poolsOf = (m: Market) => m.cfg.pools.map((p) => p.pool), cfgs = () => [...markets.values()].map((m) => ({ ...m.cfg, dexVol24hUsd: volumes.usd(poolsOf(m)) }));
let was = "";
async function look() {
  const now = await find(), text = JSON.stringify([...now.map((m) => m.row), ...[...before.values()].filter((r) => !now.some((m) => m.cfg.id === r.pool.cfg))]), added = now.filter((m) => !markets.has(m.cfg.id));
  if (added.length) await volumes.read(added.flatMap(poolsOf)); // before the first look at their depth: the room follows the least of an hour
  await readFeeds(feedsOf(added).filter((f) => !posted.has(f))); // (the others are read all the time)
  markets.clear(); for (const m of now) markets.set(m.cfg.id, m); for (const k of [...last.keys()]) if (!markets.has(k)) last.delete(k); const on = new Set(feedsOf(now)); for (const k of [...posted.keys()]) if (!on.has(k)) posted.delete(k); /* one that comes back is shown anew */ prices?.set(cfgs());
  ask(); // before the write: one that fails does not stop the question
  if (text !== was) { fs.writeFileSync(`${S.markets}.new`, text); fs.renameSync(`${S.markets}.new`, S.markets); was = text; log(`markets: ${now.length}`); }
}
function tick(id: string, r: Reading) {
  const m = markets.get(id), px = m && toUnits(r.px, m.unitExp), long = m && toUnits(r.long, m.unitExp), short = m && toUnits(r.short, m.unitExp); if (!m || !px || !long || !short) return;
  const f = posted.get(m.feed), cap = f?.young ? f.capUsd : 0n;
  const room = BigInt(Math.floor(prices!.room(id) * 1e6)), line = JSON.stringify({ m: id, at: r.at, px: `${px}`, long: `${long}`, short: `${short}`, capUsd: `${room < cap ? room : cap}` }) + "\n";
  last.set(id, line); for (const o of outs) o.write(line);
}
const every = async (ms: number, f: () => Promise<void>, what: string, pause: (ms: number) => Promise<void> = sleep) => { for (;;) { try { await f(); } catch (e) { log(`${what}: ${errText(e)}`); } await pause(ms); } };

let prices: ReturnType<typeof createPrices> | undefined;
let genesis = ""; for (let i = 0; !genesis; i++) try { genesis = await inTime(S.conn.getGenesisHash()); } catch (e) { log(`the stack's chain does not answer: ${errText(e)}`); if (i === 9) process.exit(1); await sleep(1_000); }
if (!fs.existsSync(S.markets)) fs.writeFileSync(S.markets, "[]");
try { await look(); /* nothing is known, so nobody waits */ if (!markets.size) { await Promise.race([question, sleep(5_000)]); await look(); } } catch (e) { log(`markets: ${errText(e)}`); }
prices = createPrices({ now: Date.now, sleep, fetch, log, store: fileStore(`${S.markets}.room`) }, { providers: S.providers, markets: cfgs(), devnet: genesis !== GENESIS_HASH.mainnet, chain: genesis, ...(genesis !== GENESIS_HASH.mainnet ? { limits: devnetLimits() } : {}) });
prices.onReading = tick;
void every(3_000, look, "markets", (ms) => new Promise((ok) => { wake = ok; setTimeout(ok, ms); })); void every(3_000, () => readFeeds(feedsOf([...markets.values()])), "price feeds"); void every(600_000, () => volumes.read([...markets.values()].flatMap(poolsOf)), "volume");
http.createServer((q, r) => {
  const u = new URL(q.url ?? "/", "http://x");
  if (u.pathname === "/ticks") { r.writeHead(200, { "content-type": "application/x-ndjson" }); last.forEach((t) => r.write(t)); outs.add(r); r.on("close", () => outs.delete(r)); return; }
  if (u.pathname === "/order") prices!.want(String(u.searchParams.get("m"))); else if (u.pathname === "/") { r.setHeader("content-type", "application/json"); r.write(prices!.health()); }
  r.end();
}).listen(S.port, "127.0.0.1", () => log("up"));
