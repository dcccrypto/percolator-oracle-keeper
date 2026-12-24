/**
 * lean-fast-pusher.ts — the latency-first Pyth pusher (see src/lean/fast-pusher.ts). Same feed accounts, same programs, same devnet-only guard as lean-pyth-pusher.ts.
 *   env: LEAN_STACK_MANIFEST (.pythFeeds, .genesisHash), LEAN_KEYPAIR, LEAN_RPC_URL (+ LEAN_RPC_FALLBACKS), PUSH_FEEDS (BTC,SOL,ETH),
 *        FASTPUSH_SHARD (0: the shard the relay reads), FASTPUSH_MOVE_BPS (3), FASTPUSH_MAX_GAP_MS (5000), FASTPUSH_MIN_GAP_MS (1000), FASTPUSH_WATCH_MS (500),
 *        FASTPUSH_SLOTS (3), FASTPUSH_POLL_MS (200), FASTPUSH_CU_PRICE (0), FASTPUSH_HOP_PROCESSED (0), FASTPUSH_PIPELINE (0), FASTPUSH_WITH_FRAC (0.5), FASTPUSH_METRICS_FILE (jsonl, one line per round), FASTPUSH_MAX_FAILS (10 rounds in a row: exit code 3), PUSH_HEALTH_FILE,
 *        HERMES_URL, HERMES_KEYCHAIN_SERVICE | HERMES_KEY_FILE | HERMES_API_KEY (as lean-pyth-pusher.ts)
 *   Starts only with --live (or LEAN_LIVE=1) and the shared dry-run switch off, like every other signer here.
 */
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Connection, Keypair } from "@solana/web3.js";
import { derivePythPriceFeedAccount, maskPythSecrets } from "./lean/vendor/percolator-cli/lean/pyth.js";
import { FastPusher, type FastConfig, type FastFeed } from "./lean/fast-pusher.ts";
import { leanLiveDecision } from "./lean/live-switch.ts";
import { recordFail, recordOk, type PusherStats } from "./lean/pusher-health.ts";

let literalKey = "";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const mask = (x: unknown): string => { let t = maskPythSecrets(String(x)).replace(/(https?:\/\/[^\s"')]*?)\/[A-Za-z0-9_-]{24,}/g, "$1/***"); if (literalKey.length >= 8) t = t.split(literalKey).join("***"); return t; };
const log = (l: string) => console.log(`${new Date().toISOString()} ${mask(l)}`);
const need = (n: string): string => { const v = process.env[n]?.trim(); if (!v) { console.error(`${n} is required`); process.exit(2); } return v; };
const num = (n: string, d: number, min = 0): number => { const v = process.env[n]?.trim(); if (v === undefined || v === "") return d; const x = Number(v); if (!Number.isFinite(x) || x < min) throw new Error(`${n} must be a number >= ${min}`); return x; };

async function main() {
  const mode = leanLiveDecision(process.env, process.argv.slice(2)), dry = !mode.live;
  for (const w of mode.warnings) log(w);
  log(`fast pusher mode: ${mode.notice}`);
  const env = process.env, m = JSON.parse(fs.readFileSync(need("LEAN_STACK_MANIFEST"), "utf8"));
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(need("LEAN_KEYPAIR"), "utf8"))));
  const url = need("LEAN_RPC_URL");
  if (!m.genesisHash) throw new Error("refusing to run: the stack manifest has no genesisHash");
  if (m.genesisHash === MAINNET_GENESIS) throw new Error("refusing to run on mainnet");
  const conn = new Connection(url, "confirmed");
  if ((await conn.getGenesisHash()) !== m.genesisHash) throw new Error("refusing to run: the RPC endpoint does not report the stack's genesis");
  const shard = num("FASTPUSH_SHARD", 0);
  const names = (env.PUSH_FEEDS ?? "BTC,SOL,ETH").split(",").map((s) => s.trim()).filter(Boolean);
  const feeds: FastFeed[] = names.map((n) => { const f = m.pythFeeds?.[n]; if (!f) throw new Error(`manifest has no pythFeeds.${n}`); return { name: n, feedId: f.feedId, pda: derivePythPriceFeedAccount(shard, f.feedId).toBase58() }; });
  const kc = env.HERMES_KEYCHAIN_SERVICE?.trim(), kf = env.HERMES_KEY_FILE?.trim();
  const hermesKey = kc ? execFileSync("security", ["find-generic-password", "-a", env.HERMES_KEYCHAIN_ACCOUNT?.trim() || "percolator", "-s", kc, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() : kf ? fs.readFileSync(kf, "utf8").split("\n")[0]!.trim() : env.HERMES_API_KEY?.trim();
  if (hermesKey && /\s/.test(hermesKey)) throw new Error("the Hermes key contains whitespace (refusing to run; nothing is printed)");
  literalKey = hermesKey ?? "";
  if (env.HERMES_URL && !/^https:\/\//.test(env.HERMES_URL)) throw new Error("HERMES_URL must be https");
  const cfg: Partial<FastConfig> = {
    moveBps: num("FASTPUSH_MOVE_BPS", 3), maxGapMs: num("FASTPUSH_MAX_GAP_MS", 5_000), minGapMs: num("FASTPUSH_MIN_GAP_MS", 1_000), watchMs: num("FASTPUSH_WATCH_MS", 500, 50),
    slots: num("FASTPUSH_SLOTS", 3, 1), pollMs: num("FASTPUSH_POLL_MS", 200, 20), cuPriceMicro: num("FASTPUSH_CU_PRICE", 0), hopProcessed: env.FASTPUSH_HOP_PROCESSED === "1", pipeline: env.FASTPUSH_PIPELINE === "1", withFrac: num("FASTPUSH_WITH_FRAC", 0.5),
  };
  const mf = env.FASTPUSH_METRICS_FILE?.trim(), hf = env.PUSH_HEALTH_FILE?.trim();
  const calls: Record<string, number> = {};
  const maxFails = num("FASTPUSH_MAX_FAILS", 10, 1);
  // the health file keeps the shape the monitors already read (health-all.sh: lastOkAt, consecutiveFails, lastError, ageSec), plus the fast pusher's own counters
  const stats: PusherStats = { startedAt: new Date().toISOString(), dry, pushes: 0, fails: 0, consecutiveFails: 0, lastOkAt: "", lastError: "", feedErrors: {}, ageSec: {}, lastPosted: [] };
  const p = new FastPusher({ rpc: conn, payer, feeds, cfg, shardId: shard, dry, ...(env.HERMES_URL ? { hermesUrl: env.HERMES_URL } : {}), ...(hermesKey ? { hermesKey } : {}), log,
    metrics: (r) => {
      for (const [k, v] of Object.entries(r.rpcCalls)) calls[k] = (calls[k] ?? 0) + v;
      if (r.ok) recordOk(stats, { ageSec: stats.ageSec, posted: r.feeds.map((f) => f.name), feedErrors: {} }, new Date().toISOString(), mask); else recordFail(stats, names, mask(r.error ?? "round failed"));
      if (mf) { try { fs.appendFileSync(mf, JSON.stringify(r) + "\n"); } catch { /* metrics are best effort */ } }
      if (stats.consecutiveFails >= maxFails && !p.stopped) { log(`${stats.consecutiveFails} rounds failed in a row: stopping with exit code 3 so the run script falls back to the old pusher`); process.exitCode = 3; p.stop(); }
      log(`${r.ok ? "posted" : "FAILED"} ${r.feeds.map((f) => `${f.name}(${f.reason}${f.bps ? " " + f.bps + "bps" : ""})`).join(",")} slot ${r.slot} in ${r.doneMs - r.decidedMs} ms, ${r.txs.length} tx${r.error ? ", " + r.error : ""}`);
    } });
  log(`fast pusher: payer ${payer.publicKey.toBase58()}, shard ${shard}, feeds ${names.join(",")}, ${JSON.stringify(cfg)}`);
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { log(`${s}: stopping`); p.stop(); });
  const hb = setInterval(() => { if (hf) { try { fs.writeFileSync(hf + ".tmp", JSON.stringify({ ...stats, ...(stats.consecutiveFails ? {} : { ageSec: Object.fromEntries(Object.entries(p.state).filter(([, v]) => v.lastPublish > 0n).map(([k, v]) => [k, Math.max(0, Math.round(Date.now() / 1000 - Number(v.lastPublish)))])) }), at: new Date().toISOString(), everyMs: cfg.maxGapMs, fast: { ...p.counts, calls }, state: Object.fromEntries(Object.entries(p.state).map(([k, v]) => [k, { lastPublish: Number(v.lastPublish), lastPostMs: v.lastPostMs }])) })); fs.renameSync(hf + ".tmp", hf); } catch { /* best effort */ } } }, 5_000);
  await p.run();
  clearInterval(hb);
}
main().catch((e) => { console.error(mask((e as Error)?.stack ?? e)); process.exit(1); });
