/**
 * lean-keeper.ts — entry point of the Lean keeper (Toly's Lean Core + oracle_adapter on devnet / local simnet).
 * A separate process from the v2.2 cross-cluster keeper: it shares its RPC failover, health file and alerting helpers,
 * and nothing of its wrapper-specific crank path.
 *
 *   pnpm lean-keeper [--live]          default is DRY: every transaction is simulated, nothing is signed or sent
 *                                      DRY_RUN / KEEPER_DRY_RUN / --dry-run (the shared switch, src/dry-run-switch.ts) win over --live and LEAN_LIVE=1
 *
 * Env (see src/lean/config.ts, src/lean/rpc.ts):
 *   LEAN_MANIFEST (required)  LEAN_CLUSTER  LEAN_SYMBOLS  LEAN_PRICE_SOURCE=pyth|mock  LEAN_TARGETS_FILE (mock)
 *   LEAN_RPC_URL (required)   LEAN_RPC_FALLBACKS  LEAN_KEYPAIR (required: liquidator / fee payer / takeover owner)
 *   LEAN_FEED_KEYPAIR (mock: signs the mock_pyth write; default LEAN_KEYPAIR)  LEAN_LOCAL_ADMIN_RPC (local mock: cheatcode URL)
 *   LEAN_RC_FILE (RiskController v8 markets: {"program","markets":[{"name","cfg"}]}; LEAN_ROLE=rc runs only that loop; LEAN_RC_CRANK_MS, LEAN_RC_SYNC_MS, LEAN_RC_POLL_MS),
 *   LEAN_RELAY_FILE (FeedRelay mode-1 markets: {"program","markets":[{"name","symbol","cfg","market"}]}; LEAN_RELAY_POLL_MS, LEAN_RELAY_FUND_MS, LEAN_RELAY_TARGETS_FILE = mock prices of the relay markets, default LEAN_TARGETS_FILE)
 *   LEAN_HEALTH_FILE (absolute path, JSON snapshot every LEAN_HEALTH_MS = 5000)
 * MAINNET: refused unless CONFIRM_MAINNET=yes AND --live; this branch is for local / devnet.
 */
import * as fs from "node:fs";
import { Keypair } from "@solana/web3.js";
import { maskSecrets } from "./lean/vendor/percolator-cli/lean/index.js";
import { loadLeanConfig } from "./lean/config.ts";
import { watchMarketFiles, filesSignature, reloadRefusal } from "./lean/reload.ts";
import { LeanKeeper } from "./lean/keeper.ts";
import { leanLiveDecision } from "./lean/live-switch.ts";
import { assertLeanCluster, buildLeanRpc, retryTransient } from "./lean/rpc.ts";
import { txDefaults } from "./lean/tx.ts";
import { writeHealthSnapshot } from "./cross-cluster/health-file.ts";
import { rpcFailoverHealth } from "./rpc-failover.ts";

const ts = () => new Date().toISOString();
const log = (l: string) => console.log(`${ts()} ${maskSecrets(l)}`);
const need = (name: string): string => { const v = process.env[name]?.trim(); if (!v) { console.error(`${name} is required`); process.exit(2); } return v; };
const loadKey = (p: string): Keypair => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));

async function main() {
  const env = process.env, mode = leanLiveDecision(env, process.argv), live = mode.live;
  for (const w of mode.warnings) log(w);
  log(`lean keeper mode: ${mode.notice}`);
  const manifest = JSON.parse(fs.readFileSync(need("LEAN_MANIFEST"), "utf8"));
  if (env.LEAN_RELAY_FILE?.trim()) manifest.feedRelay = JSON.parse(fs.readFileSync(env.LEAN_RELAY_FILE.trim(), "utf8"));
  if (env.LEAN_RC_FILE?.trim()) manifest.riskController = JSON.parse(fs.readFileSync(env.LEAN_RC_FILE.trim(), "utf8"));
  // the signature of the market files the keeper STARTS with: taken before anything slow, so a rewrite during startup is seen by the first poll
  const reloadFiles = [env.LEAN_RELAY_FILE?.trim(), env.LEAN_RC_FILE?.trim()].filter((f): f is string => !!f);
  const startSig = filesSignature(reloadFiles);
  const cfg = loadLeanConfig(manifest, env);
  if (cfg.cluster === "mainnet" && !(live && env.CONFIRM_MAINNET === "yes")) throw new Error("mainnet needs --live and CONFIRM_MAINNET=yes; this keeper is for local / devnet");
  txDefaults.pollMs = Number(env.LEAN_CONFIRM_POLL_MS ?? (cfg.cluster === "local" ? 400 : 1_500));
  const { conn, pacer, keepAlive } = await buildLeanRpc({ cluster: cfg.cluster, primary: need("LEAN_RPC_URL"), env, log });
  await retryTransient(() => assertLeanCluster(conn, cfg.cluster), { log, what: "genesis check" });
  const payer = loadKey(need("LEAN_KEYPAIR"));
  const feedKey = env.LEAN_FEED_KEYPAIR ? loadKey(env.LEAN_FEED_KEYPAIR) : undefined;
  log(`lean keeper "${cfg.name}" ${live ? "LIVE" : "DRY"} on ${cfg.cluster}: program ${cfg.percolator.toBase58()} dex ${cfg.dex.toBase58()} markets ${cfg.markets.map((m) => m.symbol).join(",")}${cfg.relay ? ` relay ${cfg.relay.program.toBase58()} markets ${cfg.relay.markets.map((m) => m.name).join(",")}` : ""} price source ${cfg.priceSource} signer ${payer.publicKey.toBase58()}`);
  const keeper = new LeanKeeper({ cfg, conn, payer, ...(feedKey ? { feedKey } : {}), live, env, log,
    ...(env.LEAN_TARGETS_FILE ? { targetsFile: env.LEAN_TARGETS_FILE } : {}),
    ...(cfg.cluster === "local" && cfg.priceSource === "mock" ? { localAdminRpc: env.LEAN_LOCAL_ADMIN_RPC ?? need("LEAN_RPC_URL") } : {}) });
  await retryTransient(() => keeper.init(), { log, what: "keeper init" });
  const ac = new AbortController();
  // the service rewrites relay.json / rc.json when the set of served markets changes: apply it in place (no restart, no lost cranks)
  const reloadMs = Number(env.LEAN_RELOAD_MS ?? 5_000), files = reloadFiles;
  const watcher = (cfg.role === "relay" || cfg.role === "rc") && files.length && reloadMs > 0
    ? watchMarketFiles({
      files, intervalMs: reloadMs, log, initial: startSig,
      load: () => {
        const m = JSON.parse(fs.readFileSync(need("LEAN_MANIFEST"), "utf8"));
        if (env.LEAN_RELAY_FILE?.trim()) m.feedRelay = JSON.parse(fs.readFileSync(env.LEAN_RELAY_FILE.trim(), "utf8"));
        if (env.LEAN_RC_FILE?.trim()) m.riskController = JSON.parse(fs.readFileSync(env.LEAN_RC_FILE.trim(), "utf8"));
        const next = loadLeanConfig(m, env);
        const why = reloadRefusal(cfg, next); if (why) throw new Error(why);
        return next;
      },
      apply: (next) => { const r = keeper.reload(next); const f = (n: string, x: { added: string[]; removed: string[] } | null) => (x ? `${n} +${x.added.length} -${x.removed.length}` : ""); return [f("relay", r.relay), f("rc", r.rc), f("liquidator", r.liquidator)].filter(Boolean).join(", "); },
    })
    : null;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { log(`${sig}: stopping`); ac.abort(); });
  const healthJson = async () => JSON.stringify({ ...keeper.health(), rpc: rpcFailoverHealth().fields });
  const hf = env.LEAN_HEALTH_FILE?.trim();
  let timer: NodeJS.Timeout | undefined;
  if (hf) {
    timer = setInterval(() => { void writeHealthSnapshot(healthJson, hf, "lean-keeper"); }, Number(env.LEAN_HEALTH_MS ?? 5_000));
    timer.unref?.();
  }
  const statsTimer = setInterval(() => { const h = keeper.health(); log(`health code ${h.code}${h.reasons.length ? ` (${h.reasons.join("; ").slice(0, 300)})` : ""} | crank ticks ${keeper.liquidator.stats.ticks} (${keeper.liquidator.stats.tickErrors} failed) liquidations m0 ${keeper.liquidator.stats.liquidations.mode0} m1 ${keeper.liquidator.stats.liquidations.mode1} refreshed ${keeper.liquidator.stats.refreshLegs} | ${pacer ? `rpc paced: ${Object.entries(pacer.stats.calls).map(([k, v]) => `${k.replace(/^get/, "")} ${v}`).join(" ")} | sockets ${keepAlive?.socketsCreated ?? "-"}/${keepAlive?.requests ?? "-"} req | delayed ${pacer.stats.delayed} (${Math.round(pacer.stats.waitedMs / 1000)}s) 429 ${pacer.stats.http429} (${pacer.stats.retried} absorbed by retry) overrun ${pacer.stats.overrun} | ` : ""}${cfg.markets.map((m) => `${m.symbol} pushes ${keeper.priceLoops.find((p) => p.symbol === m.symbol)?.keeper.stats.pushesTotal ?? 0}`).join(" ")}`); }, Number(env.LEAN_STATS_MS ?? 60_000));
  statsTimer.unref?.();
  try { await keeper.run(ac.signal); } finally { watcher?.stop(); clearInterval(statsTimer); if (timer) clearInterval(timer); if (hf) await writeHealthSnapshot(healthJson, hf, "lean-keeper"); }
  log("stopped");
}
main().then(() => process.exit(0)).catch((e) => { console.error(`${ts()} FATAL ${maskSecrets(String((e as Error)?.message ?? e)).slice(0, 600)}`); process.exit(1); });
