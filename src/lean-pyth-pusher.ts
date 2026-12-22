/**
 * lean-pyth-pusher.ts — long-running devnet Pyth pusher (see src/lean/pyth-pusher.ts).
 *   env: LEAN_STACK_MANIFEST (stack manifest json: .pythFeeds, .genesisHash), LEAN_KEYPAIR (devnet payer key file),
 *        LEAN_RPC_URL (+ LEAN_RPC_FALLBACKS, comma list), PUSH_EVERY_MS (20000), PUSH_FEEDS (default BTC,SOL,ETH),
 *        PUSH_HEALTH_FILE (JSON snapshot), HERMES_URL, HERMES_KEYCHAIN_SERVICE (macOS keychain item, Bearer key; public Hermes answers 401 without one) or HERMES_KEY_FILE or HERMES_API_KEY
 *   Devnet only: the genesis hash of the RPC is checked against the manifest. Nothing secret is printed.
 */
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Connection, Keypair } from "@solana/web3.js";
import { maskPythSecrets } from "./lean/vendor/percolator-cli/lean/pyth.js";
import { PythPusher, type PusherFeed, type PusherMemory } from "./lean/pyth-pusher.ts";
import { leanLiveDecision } from "./lean/live-switch.ts";

/** maskPythSecrets plus the literal Hermes key and any api-key / key= in a URL path */
const mask = (x: unknown): string => { let t = maskPythSecrets(String(x)).replace(/(https?:\/\/[^\s"')]*?)\/[A-Za-z0-9_-]{24,}/g, "$1/***"); if (literalKey.length >= 8) t = t.split(literalKey).join("***"); return t; };
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
let literalKey = "";
const log = (l: string) => console.log(`${new Date().toISOString()} ${mask(l)}`);
const need = (n: string): string => { const v = process.env[n]?.trim(); if (!v) { console.error(`${n} is required`); process.exit(2); } return v; };

async function main() {
  // opt-in, exactly as the Lean keeper (live-switch.ts): it signs only when asked (--live, or LEAN_LIVE=1) AND the shared dry-run switch (DRY_RUN / KEEPER_DRY_RUN /
  // --dry-run) is off. Decided and logged before anything is read or asked over the network.
  const mode = leanLiveDecision(process.env, process.argv.slice(2)), dry = !mode.live;
  for (const w of mode.warnings) log(w);
  log(`pyth pusher mode: ${mode.notice}`);
  const env = process.env, m = JSON.parse(fs.readFileSync(need("LEAN_STACK_MANIFEST"), "utf8"));
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(need("LEAN_KEYPAIR"), "utf8"))));
  const urls = [need("LEAN_RPC_URL"), ...(env.LEAN_RPC_FALLBACKS ?? "").split(",").map((s) => s.trim()).filter(Boolean)];
  // Fail closed: the manifest MUST name the devnet genesis, and EVERY endpoint (primary and fallbacks, at start and before each switch) must report exactly that genesis.
  if (!m.genesisHash) throw new Error("refusing to run: the stack manifest has no genesisHash");
  if (m.genesisHash === MAINNET_GENESIS) throw new Error("refusing to run on mainnet");
  const genesisOk = async (u: string): Promise<boolean> => { try { return (await new Connection(u, "confirmed").getGenesisHash()) === m.genesisHash; } catch { return false; } };
  if (!(await genesisOk(urls[0]!))) throw new Error(`refusing to run: the primary RPC endpoint does not report the stack's devnet genesis`);
  let ci = 0, conn = new Connection(urls[0]!, "confirmed");
  const names = (env.PUSH_FEEDS ?? "BTC,SOL,ETH").split(",").map((s) => s.trim()).filter(Boolean);
  const feeds: PusherFeed[] = names.map((n) => { const f = m.pythFeeds?.[n]; if (!f) throw new Error(`manifest has no pythFeeds.${n}`); return { name: n, feedId: f.feedId, pda: f.pda }; });
  const hkFile = env.HERMES_KEY_FILE?.trim();
  // The key comes from, in order: the macOS keychain (HERMES_KEYCHAIN_SERVICE [+ HERMES_KEYCHAIN_ACCOUNT, default "percolator"]: read here, kept in memory only, never in the environment or a file), a key file, or HERMES_API_KEY.
  const kcService = env.HERMES_KEYCHAIN_SERVICE?.trim();
  const fromKeychain = (): string => execFileSync("security", ["find-generic-password", "-a", env.HERMES_KEYCHAIN_ACCOUNT?.trim() || "percolator", "-s", kcService!, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const hermesKey = kcService ? fromKeychain() : hkFile ? fs.readFileSync(hkFile, "utf8").split("\n")[0]!.trim() : env.HERMES_API_KEY?.trim();
  literalKey = hermesKey ?? "";
  if (env.HERMES_URL && !/^https:\/\//.test(env.HERMES_URL)) throw new Error("HERMES_URL must be https");
  const every = Number(env.PUSH_EVERY_MS ?? 20_000), hf = env.PUSH_HEALTH_FILE?.trim();
  log(`pyth pusher: devnet, payer ${payer.publicKey.toBase58()}, feeds ${names.join(",")}, every ${every} ms, ${urls.length} rpc endpoint(s)`);
  const stats = { startedAt: new Date().toISOString(), dry, pushes: 0, fails: 0, consecutiveFails: 0, lastOkAt: "", lastError: "", feedErrors: {} as Record<string, string>, ageSec: {} as Record<string, number>, lastPosted: [] as string[] };
  const write = () => { if (hf) { try { fs.writeFileSync(hf + ".tmp", JSON.stringify({ ...stats, at: new Date().toISOString(), everyMs: every })); fs.renameSync(hf + ".tmp", hf); } catch { /* health is best effort */ } } };
  let stop = false;
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { log(`${s}: stopping`); stop = true; });
  // one pusher across cycles (its bad-feed memory must survive); rebuilt only when the RPC connection changes, memory carried over
  const memory: PusherMemory = { badSince: new Map(), lastErr: new Map() };
  const build = () => new PythPusher({ conn, payer, feeds, memory, ...(dry ? { dry: true } : {}), ...(env.HERMES_URL ? { hermesUrl: env.HERMES_URL } : {}), ...(hermesKey ? { hermesKey } : {}), log });
  let pusher = build();
  while (!stop) {
    const t0 = Date.now();
    try {
      const r = await pusher.pushOnce();
      stats.pushes++; stats.consecutiveFails = 0; stats.lastOkAt = new Date().toISOString(); stats.ageSec = r.ageSec; stats.lastPosted = r.posted; stats.lastError = ""; stats.feedErrors = Object.fromEntries(Object.entries(r.feedErrors).map(([k, v]) => [k, mask(v)]));
      if (Object.keys(r.feedErrors).length) log(`feed errors: ${JSON.stringify(stats.feedErrors)}`);
      if (r.posted.length) log(`${dry ? "DRY planned (nothing signed or sent)" : "pushed"} ${r.posted.join(",")} in ${r.txs} tx (${Date.now() - t0} ms); ages ${JSON.stringify(r.ageSec)}`);
    } catch (e) {
      stats.fails++; stats.consecutiveFails++; stats.lastError = mask((e as Error)?.message ?? e).slice(0, 300);
      // a failed cycle must not leave the last good cycle's ages / feed errors in the health file: show the blackout per feed
      stats.lastPosted = []; stats.feedErrors = Object.fromEntries(names.map((n) => [n, `cycle failed: ${stats.lastError}`.slice(0, 160)]));
      log(`push failed (${stats.consecutiveFails} in a row): ${stats.lastError}`);
      if (stats.consecutiveFails % 2 === 0 && urls.length > 1) {
        const next = (ci + 1) % urls.length;
        if (await genesisOk(urls[next]!)) { ci = next; conn = new Connection(urls[ci]!, "confirmed"); pusher = build(); log(`switching to rpc endpoint #${ci}`); } else log(`not switching to rpc endpoint #${next}: it does not report the devnet genesis (or is unreachable)`);
      }
    }
    write();
    await new Promise((r) => setTimeout(r, Math.max(1_000, every - (Date.now() - t0))));
  }
}
main().catch((e) => { console.error(mask((e as Error)?.stack ?? e)); process.exit(1); });
