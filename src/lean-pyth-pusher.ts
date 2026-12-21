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
import { PythPusher, type PusherFeed } from "./lean/pyth-pusher.ts";

const log = (l: string) => console.log(`${new Date().toISOString()} ${maskPythSecrets(l)}`);
const need = (n: string): string => { const v = process.env[n]?.trim(); if (!v) { console.error(`${n} is required`); process.exit(2); } return v; };

async function main() {
  const env = process.env, m = JSON.parse(fs.readFileSync(need("LEAN_STACK_MANIFEST"), "utf8"));
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(need("LEAN_KEYPAIR"), "utf8"))));
  const urls = [need("LEAN_RPC_URL"), ...(env.LEAN_RPC_FALLBACKS ?? "").split(",").map((s) => s.trim()).filter(Boolean)];
  let ci = 0, conn = new Connection(urls[0]!, "confirmed");
  const genesis = await conn.getGenesisHash();
  if (m.genesisHash && genesis !== m.genesisHash) throw new Error(`refusing to run: genesis ${genesis} is not the stack's devnet genesis`);
  if (genesis === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("refusing to run on mainnet");
  const names = (env.PUSH_FEEDS ?? "BTC,SOL,ETH").split(",").map((s) => s.trim()).filter(Boolean);
  const feeds: PusherFeed[] = names.map((n) => { const f = m.pythFeeds?.[n]; if (!f) throw new Error(`manifest has no pythFeeds.${n}`); return { name: n, feedId: f.feedId, pda: f.pda }; });
  const hkFile = env.HERMES_KEY_FILE?.trim();
  // The key comes from, in order: the macOS keychain (HERMES_KEYCHAIN_SERVICE [+ HERMES_KEYCHAIN_ACCOUNT, default "percolator"]: read here, kept in memory only, never in the environment or a file), a key file, or HERMES_API_KEY.
  const kcService = env.HERMES_KEYCHAIN_SERVICE?.trim();
  const fromKeychain = (): string => execFileSync("security", ["find-generic-password", "-a", env.HERMES_KEYCHAIN_ACCOUNT?.trim() || "percolator", "-s", kcService!, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const hermesKey = kcService ? fromKeychain() : hkFile ? fs.readFileSync(hkFile, "utf8").split("\n")[0]!.trim() : env.HERMES_API_KEY?.trim();
  const every = Number(env.PUSH_EVERY_MS ?? 20_000), hf = env.PUSH_HEALTH_FILE?.trim();
  log(`pyth pusher: devnet, payer ${payer.publicKey.toBase58()}, feeds ${names.join(",")}, every ${every} ms, ${urls.length} rpc endpoint(s)`);
  const stats = { startedAt: new Date().toISOString(), pushes: 0, fails: 0, consecutiveFails: 0, lastOkAt: "", lastError: "", ageSec: {} as Record<string, number>, lastPosted: [] as string[] };
  const write = () => { if (hf) { try { fs.writeFileSync(hf + ".tmp", JSON.stringify({ ...stats, at: new Date().toISOString(), everyMs: every })); fs.renameSync(hf + ".tmp", hf); } catch { /* health is best effort */ } } };
  let stop = false;
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { log(`${s}: stopping`); stop = true; });
  while (!stop) {
    const t0 = Date.now();
    try {
      const r = await new PythPusher({ conn, payer, feeds, ...(env.HERMES_URL ? { hermesUrl: env.HERMES_URL } : {}), ...(hermesKey ? { hermesKey } : {}), log }).pushOnce();
      stats.pushes++; stats.consecutiveFails = 0; stats.lastOkAt = new Date().toISOString(); stats.ageSec = r.ageSec; stats.lastPosted = r.posted; stats.lastError = "";
      if (r.posted.length) log(`pushed ${r.posted.join(",")} in ${r.txs} tx (${Date.now() - t0} ms); ages ${JSON.stringify(r.ageSec)}`);
    } catch (e) {
      stats.fails++; stats.consecutiveFails++; stats.lastError = maskPythSecrets((e as Error)?.message ?? e).slice(0, 300);
      log(`push failed (${stats.consecutiveFails} in a row): ${stats.lastError}`);
      if (stats.consecutiveFails % 2 === 0 && urls.length > 1) { ci = (ci + 1) % urls.length; conn = new Connection(urls[ci]!, "confirmed"); log(`switching to rpc endpoint #${ci}`); }
    }
    write();
    await new Promise((r) => setTimeout(r, Math.max(1_000, every - (Date.now() - t0))));
  }
}
main().catch((e) => { console.error(maskPythSecrets((e as Error)?.stack ?? e)); process.exit(1); });
