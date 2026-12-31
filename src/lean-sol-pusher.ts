/**
 * lean-sol-pusher.ts: the price robot for SOL in USD, the only one that may run on mainnet (src/lean/solprice/README.md).
 *   npm run lean-sol-pusher -- --settings FILE --approval FILE --home FILE [--once] [--live]
 *   npm run lean-sol-pusher -- --check SETTINGS      says the two hashes of a settings file and exits; it asks nobody
 * Without the three files it refuses. Dry unless `--live`, and `--live` only with an approval that says so. The devnet robot (lean-pushfeed-pusher.ts) goes on refusing mainnet.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { createKeepAliveFetch } from "./lean/keepalive-fetch.ts";
import { sleep } from "./lean/price/settings.ts";
import { deriveRoot, parseRoot, parseSet, ROOT_SIZE, SET_SIZE } from "./lean/pushfeed/client.ts";
import { EndpointRing } from "./lean/pushfeed/endpoints.ts";
import { stopped } from "./lean/pushfeed/health.ts";
import { errText, pfp, Said } from "./lean/pushfeed/log.ts";
import { LAMPORTS_PER_SOL, PushFeedPusher } from "./lean/pushfeed/pusher.ts";
import { retryTransient } from "./lean/pushfeed/rpcfetch.ts";
import { robotClock, SolPrices } from "./lean/solprice/prices.ts";
import { check, checkSet, MARKET, policyOf, POOLS, start, type Start } from "./lean/solprice/settings.ts";
import { makeSource } from "./lean/solprice/sources.ts";

const log = (l: string) => console.log(`${new Date().toISOString()} ${l}`);
// web3.js writes a provider's own text to the console, and that may quote an address with a key in it
console.error = console.warn = () => log(pfp("FAIL", { stage: "library", err: "a library wrote a message" }));
let healthFile: string | undefined;

async function main() {
  const args = process.argv.slice(2); if (args[0] === "--check" && args.length === 2) { try { const c = check(args[1]!); log(pfp("CHECK", { cluster: c.settings.cluster, sha256: c.sha256, policyHash: c.policyHash })); return; } catch (e) { throw new Said((e as Error).message); } }
  let s: Start; try { s = start(args, Date.now()); } catch (e) { throw new Said(`refusing to start: ${(e as Error).message}`); }
  const { settings, home, live } = s, { policy } = settings, programId = new PublicKey(settings.program), set = new PublicKey(settings.set); healthFile = home.healthFile;
  log(pfp("SETTINGS", { cluster: settings.cluster, robot: home.name, home: settings.robots[home.index]!.home, sha256: s.sha256, policyHash: policyOf(settings).hashHex, mode: live ? "live" : "dryrun", until: new Date(s.until).toISOString() }));

  const nodes = new Map(home.rpc.map((r) => [r.url, r])), conns = new Map<string, Connection>(), socket = createKeepAliveFetch({ maxSockets: 4 }).fetch;
  const mk = (url: string) => { let c = conns.get(url); if (!c) conns.set(url, (c = new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true, httpHeaders: nodes.get(url)!.headers, fetch: ((u: string, o: RequestInit) => socket(u, { ...o, signal: AbortSignal.timeout(4_000) })) as never }))); return c; };
  const ring = new EndpointRing([...nodes.keys()], settings.genesis, (u) => mk(u).getGenesisHash(), mk, log); await ring.verifyAll(true);
  const root = deriveRoot(programId)[0], [r, k] = (await retryTransient("set", () => ring.getMultipleAccountsInfoAndContext([root, set], "confirmed"), { log })).value;
  if (!r || !k || !r.owner.equals(programId) || !k.owner.equals(programId) || r.data.length !== ROOT_SIZE || k.data.length !== SET_SIZE) throw new Said("refusing to start: the price program's root or set is not on this chain");
  const p = parseRoot(r.data); try { const gone = checkSet(settings, parseSet(k.data), [p.admin, p.guardian, p.pauser0, p.pauser1].map((x) => x.toBase58())); if (gone.length) log(pfp("ALERT", { kind: "robot_without_key", robots: gone.join(",") })); } catch (e) { throw new Said(`refusing to start: ${(e as Error).message}`); }

  const env = { now: Date.now, sleep, fetch, log: (l: string) => log(pfp("PRICE", { said: l })), store: { get: () => undefined, set: () => {} } };
  const pools = policy.pools.map((l) => ({ ...POOLS[0]!, ...l })), prices = new SolPrices(env, MARKET, policy, [...policy.makers, ...policy.witnesses].map((id) => ({ maker: policy.makers.includes(id), source: makeSource(env, { id, ...(id === "pools" ? { pools, maxSpreadBps: policy.maxSpreadBps, node: home.node! } : {}), ...(home.keys[id] ? { key: home.keys[id] } : {}), ...(home.hosts[id] ? { host: home.hosts[id] } : {}) }) })));
  const pusher = new PushFeedPusher({
    conn: ring, programId, set, payer: home.payer, policies: [policyOf(settings)], ...robotClock(prices), live, log, tickMs: settings.tickMs, tickPhaseMs: Math.floor((settings.tickMs * home.index) / settings.robots.length), landWaitMs: 5_000, keepYoung: true, fee: settings.fee, lut: null,
    lowBalanceLamports: Math.round(settings.lowBalanceSol * LAMPORTS_PER_SOL), ...(healthFile ? { healthFile } : {}), ...(home.archiveDir ? { archiveDir: home.archiveDir } : {}),
  });
  await retryTransient("init", () => pusher.init(), { log });
  const soon = () => { if (s.until - Date.now() < 7 * 86_400_000) log(pfp("ALERT", { kind: "approval_ends", until: new Date(s.until).toISOString(), say: "this robot goes on, but does not start again after that" })); }; soon(); setInterval(soon, 6 * 3_600_000).unref();
  let stopping = false; for (const g of ["SIGINT", "SIGTERM"] as const) process.on(g, () => { if (stopping) process.exit(1); stopping = true; log(pfp("STOP", { signal: g })); prices.stop(); pusher.stop(); });
  prices.start();
  if (s.once) { for (let i = 0; i < 40 && !prices.mean(MARKET); i++) await sleep(250); const t = await pusher.tick(); prices.stop(); log(pfp("TICK", { once: true, sent: t.sent, batches: t.batches.length, skipped: Object.entries(t.skipped).map(([m, w]) => `${m}=${w}`).join(",") })); return; }
  await pusher.run(); prices.stop();
}
process.on("unhandledRejection", (e) => log(pfp("FAIL", { stage: "unhandled", err: errText(e) })));
main().then(() => process.exit(0), (e) => { log(pfp("STOP", { err: errText(e) })); if (healthFile) stopped(healthFile, "error", errText(e)); process.exit(1); });
