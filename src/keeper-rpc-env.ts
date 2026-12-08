/**
 * Keeper-only RPC env (v2.2 devnet readiness item 9/10/17).
 *
 * The keeper reads its two RPC endpoints from MAINNET_RPC_URL / DEVNET_RPC_URL. Those names are generic: the same
 * deploy-tokens / platform env often also feeds the app, scripts and other services, so a host move or a copied .env can
 * silently put the keeper on a key it shares with the app (and the app's traffic then rate-limits the keeper's pushes).
 *
 * This module adds KEEPER-SCOPED names that win over the generic ones:
 *
 *   KEEPER_MAINNET_RPC_URL            > MAINNET_RPC_URL
 *   KEEPER_DEVNET_RPC_URL             > DEVNET_RPC_URL
 *   KEEPER_MAINNET_RPC_FALLBACK_URLS  > MAINNET_RPC_FALLBACK_URLS
 *   KEEPER_DEVNET_RPC_FALLBACK_URLS   > DEVNET_RPC_FALLBACK_URLS > RPC_FALLBACK_URLS
 *
 * and an opt-in strict mode:
 *
 *   KEEPER_RPC_DEDICATED_ONLY=true    refuse to boot unless BOTH primaries come from the KEEPER_* names, and unless neither
 *                                     shares an endpoint (host + path + api-key) with an app-side RPC variable
 *                                     (APP_RPC_ENV_NAMES below, plus any names in KEEPER_RPC_APP_ENV_NAMES, comma-separated).
 *
 * Unset KEEPER_* names = exactly today's behaviour (the generic names are used, nothing else changes). No key or URL value
 * is ever logged: `describe()` prints variable NAMES only.
 *
 * `applyKeeperRpcEnv(process.env)` resolves once at the top of an entrypoint and writes the chosen values back into the
 * generic names, so every downstream reader (rpc-failover, preflight, redaction lists) sees the keeper's own endpoints
 * without each having to know about this module.
 */

type Env = Record<string, string | undefined>;

/** App-side RPC variables a keeper endpoint must not equal in strict mode (names only; checked when present). */
export const APP_RPC_ENV_NAMES: readonly string[] = [
  "NEXT_PUBLIC_RPC_URL",
  "NEXT_PUBLIC_SOLANA_RPC_URL",
  "NEXT_PUBLIC_HELIUS_RPC_URL",
  "NEXT_PUBLIC_DEVNET_RPC_URL",
  "APP_RPC_URL",
  "APP_DEVNET_RPC_URL",
  "RPC_PROXY_UPSTREAM_URL",
];

export interface ResolvedRpc {
  /** The chosen value (never logged). */
  url: string | undefined;
  /** The env NAME it came from, or null when none is set. */
  source: string | null;
}

export interface KeeperRpcEnv {
  mainnet: ResolvedRpc;
  devnet: ResolvedRpc;
  mainnetFallbacks: ResolvedRpc;
  devnetFallbacks: ResolvedRpc;
  dedicatedOnly: boolean;
  /** Fatal in strict mode; reported as warnings otherwise. Names only, never values. */
  problems: string[];
}

function pick(env: Env, names: readonly string[]): ResolvedRpc {
  for (const n of names) {
    const v = env[n];
    if (v !== undefined && v.trim() !== "") return { url: v.trim(), source: n };
  }
  return { url: undefined, source: null };
}

/** host + path + api-key query: two keys on one host are different endpoints, a copied URL is the same one. */
export function endpointIdentity(u: string): string {
  try {
    const x = new URL(u.trim());
    const key = x.searchParams.get("api-key") ?? x.searchParams.get("apiKey") ?? x.searchParams.get("token") ?? "";
    return `${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, "")}?${key}`;
  } catch {
    return u.trim();
  }
}

function isTrue(v: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((v ?? "").trim());
}

export function resolveKeeperRpcEnv(env: Env): KeeperRpcEnv {
  const mainnet = pick(env, ["KEEPER_MAINNET_RPC_URL", "MAINNET_RPC_URL"]);
  const devnet = pick(env, ["KEEPER_DEVNET_RPC_URL", "DEVNET_RPC_URL"]);
  const mainnetFallbacks = pick(env, ["KEEPER_MAINNET_RPC_FALLBACK_URLS", "MAINNET_RPC_FALLBACK_URLS"]);
  const devnetFallbacks = pick(env, ["KEEPER_DEVNET_RPC_FALLBACK_URLS", "DEVNET_RPC_FALLBACK_URLS", "RPC_FALLBACK_URLS"]);
  const dedicatedOnly = isTrue(env.KEEPER_RPC_DEDICATED_ONLY);
  const problems: string[] = [];

  if (dedicatedOnly) {
    if (mainnet.source !== "KEEPER_MAINNET_RPC_URL") problems.push("KEEPER_RPC_DEDICATED_ONLY: KEEPER_MAINNET_RPC_URL is not set");
    if (devnet.source !== "KEEPER_DEVNET_RPC_URL") problems.push("KEEPER_RPC_DEDICATED_ONLY: KEEPER_DEVNET_RPC_URL is not set");
  }
  const extra = (env.KEEPER_RPC_APP_ENV_NAMES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[A-Z][A-Z0-9_]*$/.test(s));
  const appNames = [...new Set([...APP_RPC_ENV_NAMES, ...extra])];
  for (const [label, r] of [["mainnet", mainnet], ["devnet", devnet]] as const) {
    if (!r.url) continue;
    const id = endpointIdentity(r.url);
    for (const n of appNames) {
      const v = env[n];
      if (v && v.trim() !== "" && endpointIdentity(v) === id) {
        problems.push(`keeper ${label} RPC (${r.source}) is the same endpoint as app variable ${n}: give the keeper its own key`);
      }
    }
  }
  return { mainnet, devnet, mainnetFallbacks, devnetFallbacks, dedicatedOnly, problems };
}

/** One boot line: which NAME each endpoint came from (values never printed). */
export function describeKeeperRpcEnv(r: KeeperRpcEnv): string {
  const n = (x: ResolvedRpc): string => x.source ?? "unset";
  return (
    `rpc env: mainnet from ${n(r.mainnet)}, devnet from ${n(r.devnet)}, ` +
    `fallbacks mainnet ${n(r.mainnetFallbacks)} / devnet ${n(r.devnetFallbacks)}` +
    (r.dedicatedOnly ? " (KEEPER_RPC_DEDICATED_ONLY)" : "")
  );
}

/**
 * Resolve and write the chosen values back into the generic names (MAINNET_RPC_URL, DEVNET_RPC_URL and the fallback
 * lists), so the rest of the process reads the keeper's endpoints. Throws (message has names only) when strict mode has a
 * problem; otherwise problems are returned for the caller to log as warnings.
 */
export function applyKeeperRpcEnv(env: Env): KeeperRpcEnv {
  const r = resolveKeeperRpcEnv(env);
  if (r.dedicatedOnly && r.problems.length > 0) {
    throw new Error(`keeper RPC env refused: ${r.problems.join("; ")}`);
  }
  if (r.mainnet.url !== undefined) env.MAINNET_RPC_URL = r.mainnet.url;
  if (r.devnet.url !== undefined) env.DEVNET_RPC_URL = r.devnet.url;
  if (r.mainnetFallbacks.url !== undefined) env.MAINNET_RPC_FALLBACK_URLS = r.mainnetFallbacks.url;
  if (r.devnetFallbacks.url !== undefined) env.DEVNET_RPC_FALLBACK_URLS = r.devnetFallbacks.url;
  return r;
}
