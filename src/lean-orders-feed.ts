/**
 * Runs lean/orders-feed.ts next to one price server. Reads only: the stack's pools and their relays from the chain, the tokens' DEX pools from a mainnet RPC.
 *   OF_RPC_URL, OF_POOL_RPC_URL (one or more, best first, with commas between: when one refuses the next one is asked), OF_MANIFEST (public stack manifest), OF_FEEDS (the state file of this machine's pusher: which feed reads which pools),
 *   OF_MARKETS (file it writes for the price server), OF_PORT, OF_READS (3.8, a second: a free node takes 40 in 10 s), OF_MIN_USD (5),
 *   OF_CAP_SHARE: a side of a market may be worth this share of the token's DEX pools: 0.1 where the money is not real, on mainnet 0.00035 and never more (lean/orders-feed.ts)
 * GET /ticks: one JSON line per price, for as long as the connection stays; GET /hot?m=<pool>: somebody has it open; GET /order?m=<pool>: an order waits for its price; GET /: health.
 * One service can serve several price servers on one machine; it and they use the clock of the machine (Date.now).
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { Connection, PublicKey, type Commitment } from "@solana/web3.js";
import { capShare, Nodes, OrdersFeed, Reads, Slots, type FeedMarket, type Lane, type Tick } from "./lean/orders-feed.ts";
import { parseAnyFeed } from "./lean/pushfeed/feed.ts";
import { loadPolicy } from "./lean/pushfeed/policy.ts";
import { PoolReader } from "./lean/pushfeed/sources/pool.ts";
import { expandUserPolicy, type FeedEvent } from "./lean/pushfeed/user-policy.ts";
import { parseRelayCfg, RELAY_CFG_SIZE, SOURCE_PUSH } from "./lean/rewrite/vendor/companions/feedrelay.js";
import { deriveRcPda, RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";

const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
const now = Date.now, log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
const M = JSON.parse(fs.readFileSync(need("OF_MANIFEST"), "utf8")), id = (n: string) => new PublicKey(M.programs[n].id), rc = id("risk_controller"), relayProg = id("feed_relay");
const conn = new Connection(need("OF_RPC_URL"), { commitment: "processed", disableRetryOnRateLimit: true }), dexes = need("OF_POOL_RPC_URL").split(",").map((u) => new Connection(u.trim(), { commitment: "processed", disableRetryOnRateLimit: true })), dex = dexes[0]!;
const outs = new Set<http.ServerResponse>(), send = (t: Tick) => { const s = JSON.stringify(t) + "\n"; for (const r of outs) r.write(s); };
const slots = new Slots(); 
// the first shred of a slot is the earliest news that it runs; an answer of the state of slot X says that X is over
dex.onSlotUpdate((u) => { if (u.type === "firstShredReceived" || u.type === "createdBank") slots.hear(u.slot, now()); }); dex.onSlotChange((s) => slots.hear(s.slot, now()));
const nodes = new Nodes(dexes, now, log);
const lane = (): Lane => {
  let slot: number | undefined;
  const c = { getMultipleAccountsInfo: async (ks: PublicKey[], co?: Commitment) => { const r = await nodes.ask((n) => n.getMultipleAccountsInfoAndContext(ks, co)); slots.hear(r.context.slot + 1, now()); slot = Math.min(slot ?? Infinity, r.context.slot); return r.value; } };
  return { reader: new PoolReader(c, now, 5_000, undefined, 0, "processed"), reset: () => { slot = undefined; }, slot: () => slot };
};
const share = capShare(process.env.OF_CAP_SHARE, await conn.getGenesisHash()); log(`a side may be worth ${share * 100} % of a token's pools`);
const feed = new OrdersFeed({ lanes: [lane(), lane(), lane()], slots, reads: new Reads(Number(process.env.OF_READS ?? 3.8), 8), now, send, log, capShare: share });
// the least depth of the last day outlives a restart
const DEPTHS = `${need("OF_MARKETS")}.depths`; try { feed.remember(fs.readFileSync(DEPTHS, "utf8")); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") log(`depths: ${String((e as Error).message).slice(0, 160)}`); }
setInterval(() => { try { fs.writeFileSync(`${DEPTHS}.new`, feed.depths); fs.renameSync(`${DEPTHS}.new`, DEPTHS); } catch (e) { log(`depths: ${String((e as Error).message).slice(0, 160)}`); } }, 60_000);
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
  r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ hot: feed.hotCount, fails: feed.fails, ages: Object.fromEntries([...feed.last].map(([k, t]) => [k, Math.round(now() - t.at)])) }));
}).listen(Number(need("OF_PORT")), "127.0.0.1", () => log("up"));
void every(3_000, look, "markets");
setInterval(() => void feed.round(), 20);
process.on("unhandledRejection", (e) => log(`unhandled: ${String((e as Error)?.message ?? e).slice(0, 160)}`));
