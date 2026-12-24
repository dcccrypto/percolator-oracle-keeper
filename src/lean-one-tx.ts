/**
 * lean-one-tx.ts — price and mark in one transaction (docs/one-tx-price.md). One process, one role:
 *   core    Pyth's fully verified price, posted and cranked in one transaction, at most once a second. Works with the relay that is deployed today.
 *   lead    pusher a of the pair lane: own price from exchange streams (or a DEX pool), at most one transaction a slot. Needs a relay with op 8 and an open lane.
 *   cosign  pusher b, on another machine with its own key and its own streams: answers POST /sign.
 * env: ONETX_ROLE, ONETX_CONFIG (json: genesisHash, shard, markets[], pools[]), ONETX_KEY (keypair file), ONETX_RPC_URL, ONETX_WS_URL (default: from the RPC url), ONETX_SEND_URLS (comma list; default the RPC url)
 *      core: HERMES_URL, HERMES_API_KEY | HERMES_KEY_FILE, ONETX_CORE_BPS (1), ONETX_CORE_GAP_MS (5000), ONETX_WATCH_MS (400), ONETX_TX_VERSION (1)
 *      lead: ONETX_EVERY (bps between price and mark, or "slot"; 2), ONETX_GAP_MS (4000), ONETX_MAX_PER_HOUR (3000; 0 = no limit), ONETX_COSIGN_URL, ONETX_TX_VERSION (0)
 *      lead and cosign: ONETX_COSIGN_TOKEN_FILE; cosign: ONETX_LISTEN (127.0.0.1:8787)
 *      pools: POOL_RPC_URL, POOL_WS_URL (the cluster where the pool lives), ONETX_WINDOW_S (15)
 * All urls are configuration: free RPC now, Helius (staked sending, LaserStream's websocket) later, without a change here. Starts only with --live or LEAN_LIVE=1; never on mainnet.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { derivePythPriceFeedAccount, fetchHermesLatest, maskPythSecrets } from "./lean/vendor/percolator-cli/lean/pyth.js";
import { deriveRelayPda, deriveRelayRoot } from "./lean/vendor/companions/feedrelay.js";
import { CoSigner, type PairAnswer, type PairAsk, type Quote, type RelayLeg } from "./lean/one-tx.ts";
import { ChainView, CorePoster, PairPusher, sendTo, type Send } from "./lean/one-tx-engine.ts";
import { PriceBook, connectVenues } from "./lean/price-stream.ts";
import { PoolWatch, type PoolDef } from "./lean/pool-watch.ts";
import { leanLiveDecision } from "./lean/live-switch.ts";

const env = process.env, MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", secrets: string[] = [];
const mask = (x: unknown): string => { let t = maskPythSecrets(String(x)).replace(/(https?|wss?):\/\/([^\s"'/?]+)[^\s"']*/g, "$1://$2/***"); for (const s of secrets) if (s.length >= 8) t = t.split(s).join("***"); return t; };
const log = (l: string) => console.log(`${new Date().toISOString()} ${mask(l)}`), need = (n: string) => { const v = env[n]?.trim(); if (!v) throw new Error(`${n} is required`); return v; };
const num = (n: string, d: number, min = 0) => { const v = env[n]?.trim(); if (!v) return d; const x = Number(v); if (!Number.isFinite(x) || x < min) throw new Error(`${n} must be a number >= ${min}`); return x; };
const secret = (file: string) => { const v = fs.readFileSync(file, "utf8").split("\n")[0]!.trim(); secrets.push(v); return v; };

export interface MarketCfg { name: string; relay: string; cfg: string; market: string; percolator: string; /** Pyth feed id (hex) */ feedId?: string; /** the source account, when it is not the Pyth feed */ source?: string; set?: string; push?: { program: string; feed: string; policyTag: number } }
export interface OneTxConfig { genesisHash: string; shard?: number; pushers?: { a: { key: string; idx: number }; b: { key: string; idx: number } }; markets: MarketCfg[]; pools?: PoolDef[] }
export function legsOf(c: OneTxConfig): RelayLeg[] {
  const P = (s: string) => new PublicKey(s);
  return c.markets.map((m) => { const relay = P(m.relay), source = m.push ? P(m.push.feed) : m.source ? P(m.source) : derivePythPriceFeedAccount(c.shard ?? 0, m.feedId ?? "");
    return { name: m.name, relay, cfg: P(m.cfg), market: P(m.market), source, relayPda: deriveRelayPda(relay, P(m.cfg))[0], percolator: P(m.percolator), root: deriveRelayRoot(relay)[0], ...(m.set ? { set: P(m.set) } : {}), ...(m.push ? { push: { program: P(m.push.program), feed: P(m.push.feed), policyTag: m.push.policyTag } } : {}) }; });
}
/** POST /sign with the shared token; everything else is refused without a reason that helps a stranger */
export function signServer(co: { answer(q: PairAsk): PairAnswer }, token: string, note: (l: string) => void): http.Server {
  if (token.length < 24) throw new Error("the co-signer's token is too short"); const want = Buffer.from(`Bearer ${token}`);
  return http.createServer((req, res) => {
    const end = (code: number, body: unknown) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); }, got = Buffer.from(String(req.headers.authorization ?? ""));
    if (got.length !== want.length || !timingSafeEqual(got, want)) return end(401, { error: "no" }); if (req.method !== "POST" || req.url !== "/sign") return end(404, { error: "no" });
    let b = ""; req.on("data", (c) => { b += c; if (b.length > 8_192) { end(413, { error: "too long" }); req.destroy(); } }); req.on("end", () => { if (res.writableEnded) return; try { end(200, co.answer(JSON.parse(b))); } catch (e) { note(String((e as Error).message).slice(0, 160)); end(409, { error: String((e as Error).message).slice(0, 160) }); } });
  });
}

async function main() {
  const mode = leanLiveDecision(env, process.argv.slice(2)); for (const w of mode.warnings) log(w); const role = need("ONETX_ROLE"); if (!["core", "lead", "cosign"].includes(role)) throw new Error("ONETX_ROLE is core, lead or cosign"); log(`one-tx ${role}: ${mode.notice}`);
  const c: OneTxConfig = JSON.parse(fs.readFileSync(need("ONETX_CONFIG"), "utf8")); if (!c.genesisHash || c.genesisHash === MAINNET) throw new Error("refusing to run: no genesis hash in the config, or mainnet");
  let key: Keypair; try { key = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(need("ONETX_KEY"), "utf8")))); } catch { throw new Error("ONETX_KEY is not a readable keypair file"); }
  const rpc = need("ONETX_RPC_URL"), conn = new Connection(rpc, { commitment: "processed", ...(env.ONETX_WS_URL ? { wsEndpoint: env.ONETX_WS_URL } : {}) }); if ((await conn.getGenesisHash()) !== c.genesisHash) throw new Error("refusing to run: the RPC endpoint is another cluster");
  const legs = legsOf(c), view = new ChainView(conn, legs, { log }), real = sendTo((env.ONETX_SEND_URLS ?? rpc).split(",").map((s) => s.trim()).filter(Boolean)), send: Send = mode.live ? real : async (raw) => { log(`DRY would send ${raw.length} bytes`); return "dry-run"; }; await view.start(); const stops: (() => void)[] = [];
  if (role === "core") {
    const hk = env.HERMES_KEY_FILE?.trim() ? secret(env.HERMES_KEY_FILE.trim()) : env.HERMES_API_KEY?.trim(); if (hk) secrets.push(hk); const feeds = c.markets.flatMap((m, i) => (m.feedId && !m.push ? [{ feedId: m.feedId.replace(/^0x/, "").toLowerCase(), leg: legs[i]! }] : []));
    const p = new CorePoster({ view, payer: key, feeds, shardId: c.shard ?? 0, send, log, cfg: { moveBps: num("ONETX_CORE_BPS", 1), maxGapMs: num("ONETX_CORE_GAP_MS", 5_000, 1_000), version: num("ONETX_TX_VERSION", 1) as 0 | 1 } }); let stop = false, fails = 0; stops.push(() => { stop = true; });
    const every = num("ONETX_WATCH_MS", 400, 100); void (async () => { while (!stop) { const t = Date.now(); try { const h = await fetchHermesLatest(feeds.map((f) => f.feedId), { ...(env.HERMES_URL ? { url: env.HERMES_URL } : {}), ...(hk ? { apiKey: hk } : {}), timeoutMs: 3_000 }); if (mode.live) void p.post(h.update).catch((e) => log(`post: ${(e as Error).message}`)); else log(`DRY would post ${p.plan(h.update).names.join(",") || "nothing"}`); fails = 0; } catch (e) { fails++; log(`Hermes: ${(e as Error).message}`); } await new Promise((r) => setTimeout(r, Math.max(20, Math.min(30_000, every * 2 ** Math.min(fails, 7)) - (Date.now() - t)))); } })();
    const hb = setInterval(() => log(`core ${JSON.stringify(p.counts)}`), 60_000); stops.push(() => clearInterval(hb));
  } else {
    if (!c.pushers) throw new Error("the config names no pushers"); const token = secret(need("ONETX_COSIGN_TOKEN_FILE")), keys = { a: { key: new PublicKey(c.pushers.a.key), idx: c.pushers.a.idx }, b: { key: new PublicKey(c.pushers.b.key), idx: c.pushers.b.idx } };
    const book = new PriceBook(), pools = c.pools ?? [], names = [...new Set([...c.markets.filter((m) => !m.push).map((m) => m.name), ...(pools.some((p) => p.quote === "SOL") ? ["SOL"] : [])])]; stops.push(connectVenues(book, names, { log }).stop);
    const watch = pools.length ? new PoolWatch({ conn: new Connection(need("POOL_RPC_URL"), { commitment: "processed", ...(env.POOL_WS_URL ? { wsEndpoint: env.POOL_WS_URL } : {}) }), pools, windowMs: num("ONETX_WINDOW_S", 15, 5) * 1000, solUsd: () => book.quote("SOL")?.price ?? null, log }) : null; if (watch) { await watch.start(); stops.push(() => watch.stop()); }
    const isPool = new Set(pools.map((p) => p.name)), quote = (n: string): Quote | null => (isPool.has(n) ? watch!.quote(n) : book.quote(n));
    if (role === "cosign") { const [host, port] = (env.ONETX_LISTEN ?? "127.0.0.1:8787").split(":"), s = signServer(new CoSigner({ key, keys, legs, quote, slot: () => (view.slot ? BigInt(view.slot) : null) }), token, log); s.listen(Number(port), host); stops.push(() => s.close()); log(`co-signer on ${host}:${port}`); }
    else {
      const url = need("ONETX_COSIGN_URL"), every = env.ONETX_EVERY === "slot" ? ("slot" as const) : num("ONETX_EVERY", 2, 0.5), p = new PairPusher({ view, key, keys, legs, quote, send, log, cfg: { rule: { every, maxGapMs: num("ONETX_GAP_MS", 4_000, 500) }, maxPerHour: num("ONETX_MAX_PER_HOUR", 3_000), version: num("ONETX_TX_VERSION", 0) as 0 | 1 },
        ask: async (q) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(q), signal: AbortSignal.timeout(800) }), j: any = await r.json(); if (!r.ok) throw new Error(String(j?.error ?? r.status)); return j; } });
      book.onChange(() => p.poke()); watch?.onChange(() => p.poke()); const hb = setInterval(() => log(`pair ${JSON.stringify(p.counts)}`), 60_000); stops.push(() => { p.stopped = true; clearInterval(hb); }); }
  }
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { log(`${s}: stopping`); for (const f of stops) f(); void view.stop().finally(() => process.exit(0)); });
}
if (process.argv[1] && fs.realpathSync(process.argv[1]).endsWith("lean-one-tx.ts")) main().catch((e) => { console.error(mask((e as Error)?.message ?? e)); process.exit(1); });
