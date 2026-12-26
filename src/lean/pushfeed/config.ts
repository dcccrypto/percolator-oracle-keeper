/** Environment -> pusher config (pure apart from reading the named files). Secrets are returned separately so the entry point can register them for masking. */
import { execFileSync } from "node:child_process";
import { HERMES_URL } from "../vendor/percolator-cli/lean/pyth.js";
import { readSecretFile } from "../mainnet-guard.ts";
import { expectedGenesis } from "./endpoints.ts";
import { poolNodeUrls } from "./sources/pool-nodes.ts";

export interface PfpConfig {
  live: boolean; once: boolean; rpcUrls: string[]; genesis: string; keypairFile: string; programId: string; set: string; policyDir: string;
  tickMs: number; tickPhaseMs?: number; healthFile?: string; archiveDir?: string; lutFile?: string; sourceCacheDir?: string; poolRpcUrl?: string; landWaitMs: number; rpcShare: number; lowBalanceSol: number; allowFixed: boolean;
  /** PFP_USER_FEEDS=1: feeds announced in the feed log are picked up while running */
  userFeeds?: { everyMs: number; stateFile?: string; adapterProgram: string; coreProgram: string; /** PFP_RELAY_PROGRAM: the stack of the rewritten Core (then PFP_ADAPTER_PROGRAM is not needed) */ relayProgram?: string };
  /** PFP_WS_WAKE=1: a websocket on the feed log wakes the poll (wake.ts). `url` holds a key; `problem` says why there is none, without quoting it */
  wake?: { url?: string; problem?: string };
  /** PFP_WARM=1, only with PFP_WS_WAKE=1: warm notes are sampled ahead of their feed (warm.ts) */
  warm?: true;
  /** PFP_STANDBY=1: start and run with a key that the set does not name (yet): read and log, sign nothing until it is in the set (pusher.ts) */
  standby?: true;
  hermes: { url: string; key?: string }; jupiter: { url: string; key?: string }; coingecko: { url: string; key?: string; plan: "demo" | "pro" };
}
type Env = Readonly<Record<string, string | undefined>>;
const need = (env: Env, n: string): string => { const v = env[n]?.trim(); if (!v) throw new Error(`${n} is required`); return v; };
const numEnv = (env: Env, n: string, def: number, lo: number, hi: number): number => {
  const raw = env[n]?.trim(); if (!raw) return def;
  const v = Number(raw); if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${n} must be a number in [${lo}, ${hi}]`); return v;
};
const https = (u: string, n: string) => { if (!/^https:\/\//.test(u)) throw new Error(`${n} must be https`); return u.replace(/\/+$/, ""); };

/** HERMES: macOS keychain item (HERMES_KEYCHAIN_SERVICE [+ _ACCOUNT, default "percolator"]) > HERMES_KEY_FILE (first line) > HERMES_API_KEY; none = keyless */
export function readHermesKey(env: Env, keychain: (service: string, account: string) => string = (s, a) => execFileSync("security", ["find-generic-password", "-a", a, "-s", s, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()): string | undefined {
  const svc = env.HERMES_KEYCHAIN_SERVICE?.trim(), file = env.HERMES_KEY_FILE?.trim();
  if (svc) return keychain(svc, env.HERMES_KEYCHAIN_ACCOUNT?.trim() || "percolator");
  if (file) return readSecretFile(file, { cluster: "devnet", what: "HERMES_KEY_FILE" }).split("\n")[0]!.trim() || undefined;
  return env.HERMES_API_KEY?.trim() || undefined;
}

/** PFP_WS_URL, else PFP_WS_KEY_FILE (its first line is a Helius devnet key). A bad setting never stops the pusher: it then runs as without the switch. */
function wsWake(env: Env): { url?: string; problem?: string } {
  let url = env.PFP_WS_URL?.trim();
  const file = env.PFP_WS_KEY_FILE?.trim();
  if (!url && file) {
    let key: string;
    try { key = readSecretFile(file, { cluster: "devnet", what: "PFP_WS_KEY_FILE" }).split("\n")[0]!.trim(); } catch { return { problem: "PFP_WS_KEY_FILE cannot be read" }; }
    if (!/^[A-Za-z0-9_-]{8,}$/.test(key)) return { problem: "the first line of PFP_WS_KEY_FILE is not a key" };
    url = `wss://devnet.helius-rpc.com/?api-key=${key}`;
  }
  if (!url) return { problem: "neither PFP_WS_URL nor PFP_WS_KEY_FILE is set" };
  let u: URL;
  try { u = new URL(url); } catch { return { problem: "PFP_WS_URL is not a URL" }; }
  if (u.protocol !== "wss:" && !(u.protocol === "ws:" && ["127.0.0.1", "localhost"].includes(u.hostname))) return { problem: "PFP_WS_URL must be wss" };
  return { url };
}

export function parseConfig(env: Env, argv: string[], hermesKey?: string): PfpConfig {
  const live = argv.includes("--live"), once = argv.includes("--once");
  for (const a of argv) if (!["--live", "--once"].includes(a)) throw new Error(`unknown argument ${a}`);
  const rpcUrls = [need(env, "PFP_RPC_URL"), ...(env.PFP_RPC_FALLBACKS ?? "").split(",").map((s) => s.trim()).filter(Boolean)];
  const jkey = env.JUPITER_API_KEY?.trim() || undefined, ckey = env.COINGECKO_API_KEY?.trim() || undefined;
  const plan = (env.COINGECKO_PLAN?.trim() || "demo") as "demo" | "pro";
  if (plan !== "demo" && plan !== "pro") throw new Error("COINGECKO_PLAN must be demo or pro");
  const tickMs = numEnv(env, "PFP_TICK_MS", 2_000, 1_000, 60_000);
  return {
    live, once, rpcUrls, genesis: expectedGenesis(env.PFP_EXPECT_GENESIS), keypairFile: need(env, "PFP_KEYPAIR"), programId: need(env, "PFP_PROGRAM_ID"), set: need(env, "PFP_SET"),
    policyDir: need(env, "PFP_POLICY_DIR"), tickMs, ...(env.PFP_TICK_PHASE_MS?.trim() ? { tickPhaseMs: numEnv(env, "PFP_TICK_PHASE_MS", 0, 0, 3_600_000) } : {}),
    ...(env.PFP_HEALTH_FILE?.trim() ? { healthFile: env.PFP_HEALTH_FILE.trim() } : {}), ...(env.PFP_ARCHIVE_DIR?.trim() ? { archiveDir: env.PFP_ARCHIVE_DIR.trim() } : {}),
    ...(env.PFP_LUT_FILE?.trim() ? { lutFile: env.PFP_LUT_FILE.trim() } : {}), ...(env.PFP_SOURCE_CACHE_DIR?.trim() ? { sourceCacheDir: env.PFP_SOURCE_CACHE_DIR.trim() } : {}), ...(env.PFP_POOL_RPC_URL?.trim() ? { poolRpcUrl: env.PFP_POOL_RPC_URL.trim() } : {}),
    ...(env.PFP_USER_FEEDS === "1" ? { userFeeds: { everyMs: numEnv(env, "PFP_USER_FEEDS_MS", 10_000, 1_000, 600_000), ...(env.PFP_RELAY_PROGRAM?.trim() ? { relayProgram: env.PFP_RELAY_PROGRAM.trim(), adapterProgram: env.PFP_ADAPTER_PROGRAM?.trim() || env.PFP_RELAY_PROGRAM.trim() } : { adapterProgram: need(env, "PFP_ADAPTER_PROGRAM") }), coreProgram: need(env, "PFP_CORE_PROGRAM"), ...(env.PFP_USER_FEEDS_STATE?.trim() ? { stateFile: env.PFP_USER_FEEDS_STATE.trim() } : {}) } } : {}),
    ...(env.PFP_USER_FEEDS === "1" && env.PFP_WS_WAKE === "1" ? { wake: wsWake(env) } : {}),
    ...(env.PFP_USER_FEEDS === "1" && env.PFP_WS_WAKE === "1" && env.PFP_WARM === "1" ? { warm: true as const } : {}),
    ...(env.PFP_STANDBY === "1" ? { standby: true as const } : {}),
    landWaitMs: numEnv(env, "PFP_LAND_WAIT_MS", 10_000, 2_000, 120_000), rpcShare: numEnv(env, "PFP_RPC_SHARE", 0.3, 0.05, 1), lowBalanceSol: numEnv(env, "PFP_LOW_BALANCE_SOL", 0.5, 0, 1_000), allowFixed: env.PFP_ALLOW_FIXED === "1",
    hermes: { url: https(env.HERMES_URL?.trim() || HERMES_URL, "HERMES_URL"), ...(hermesKey ? { key: hermesKey } : {}) },
    // a keyed Jupiter account uses api.jup.ag; the free keyless endpoint is lite-api.jup.ag
    jupiter: { url: https(env.JUPITER_URL?.trim() || (jkey ? "https://api.jup.ag" : "https://lite-api.jup.ag"), "JUPITER_URL"), ...(jkey ? { key: jkey } : {}) },
    coingecko: { url: https(env.COINGECKO_URL?.trim() || (plan === "pro" && ckey ? "https://pro-api.coingecko.com" : "https://api.coingecko.com"), "COINGECKO_URL"), plan, ...(ckey ? { key: ckey } : {}) },
  };
}
/** token-like parts of an RPC URL (raw and percent-decoded): the password and query values of 4+ characters, whatever they are; the user, host labels and path segments of 12+, or 8+ with a digit */
export function urlSecrets(u: string): string[] {
  let url: URL; try { url = new URL(u); } catch { return []; }
  const dec = (x: string) => { try { return decodeURIComponent(x); } catch { return x; } };
  const tok = (x: string) => x.length >= 12 || (x.length >= 8 && /\d/.test(x));
  const typedHost = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/:?#]+)/i.exec(u)?.[1] ?? ""; // as typed: URL() lower-cases the host
  const said = [url.password, ...url.search.slice(1).split("&").map((kv) => kv.slice(kv.indexOf("=") + 1))], raw = [url.username, ...url.hostname.split("."), ...typedHost.split("."), ...url.pathname.split("/")], both = (x: string) => [x, dec(x)];
  return [...new Set([...said.flatMap(both).filter((x) => x.length >= 4), ...raw.flatMap(both).filter(tok)])];
}
export const secretsOf = (c: PfpConfig): string[] =>
  [...new Set([c.hermes.key, c.jupiter.key, c.coingecko.key, c.wake?.url, ...[...c.rpcUrls, ...poolNodeUrls(c.poolRpcUrl ?? "").map((n) => n.url), c.wake?.url ?? ""].flatMap(urlSecrets)].filter((x): x is string => !!x))];
