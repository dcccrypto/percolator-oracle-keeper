/**
 * lean/rpc.ts — the Lean keeper's Connection: our RpcFailover (keeper#548: genesis-vetted ordered endpoints, slot-lag
 * rejection, transient-429 vs spent-quota handling, stale-blockhash refusal, re-probe of the primary) wrapped around
 * web3.js, and the genesis assertion that runs before anything is signed.
 *
 *   LEAN_RPC_URL            primary endpoint (never printed; keys are redacted in every log line)
 *   LEAN_RPC_FALLBACKS      comma list of fallback endpoints, `off` = none; default none for local, the public endpoint for devnet
 *   LEAN_RPC_PACE           1|0: per-method client-side pacing under the failover (default 1 on devnet/mainnet, 0 local); see rpc-pacer.ts
 *   LEAN_RPC_KEEPALIVE / LEAN_RPC_SOCKETS  1|0 and max sockets per host for reads and status lookups (default 1 / 3): long keep-alive pools for public https endpoints;
 *                           simulations (4), sends (12) and portfolio scans (6) have pools of their own, see keepalive-fetch.ts
 *   LEAN_RPC_HOST_SCALE     "host=factor,..." multiplies the published free-tier limits for a keyed provider host (default none), see rpc-pacer.ts hostScale
 *   LEAN_RPC_SHARE          fraction of the free-tier per-method limit this keeper may use (default 0.6; other processes share the IP)
 *   LEAN_LOCAL_GENESIS      local only: expected genesis hash of the simnet (default: read from the primary at boot)
 */
import type { AgentOptions } from "node:https";
import { Connection } from "@solana/web3.js";
import { GENESIS_HASH, RpcFailover, isTransientRpcError, parseFallbackUrls, redactUrl, registerRpcFailover, type FetchLike } from "../rpc-failover.ts";
import type { LeanCluster } from "./config.ts";
import { assertMainnetRpcUrl } from "./mainnet-guard.ts";
import { createPacer, parseHostScale, type Pacer } from "./rpc-pacer.ts";
import { createKeepAliveFetch, laneOf, type KeepAliveStats } from "./keepalive-fetch.ts";

const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/;

async function rawGenesis(url: string, base: FetchLike): Promise<string> {
  const r = await base(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }) });
  // a 429 / 5xx answer (often a plain-text body) is an HTTP error the boot retry can classify, not a JSON parse failure that kills the process
  const status = typeof (r as { status?: unknown }).status === "number" ? (r as { status: number }).status : 200;
  let j: any = null;
  try { j = await r.json(); } catch { j = null; }
  if (status >= 400 || j === null) throw new Error(`getGenesisHash: HTTP ${status}${j === null ? " (no JSON answer)" : ""}`);
  if (typeof j?.result !== "string") throw new Error("getGenesisHash: no result");
  return j.result;
}

/** the keeper's https sockets: simulations, sends and portfolio scans apart from the rest */
export const keeperSockets = (env: Readonly<Record<string, string | undefined>>, agentOpts?: AgentOptions) => createKeepAliveFetch({ maxSockets: Number(env.LEAN_RPC_SOCKETS ?? 3), laneOf, ...(agentOpts ? { agentOpts } : {}) });

export interface LeanRpc { conn: Connection; failover: RpcFailover | null; genesis: string; pacer: Pacer | null; keepAlive: KeepAliveStats | null }

export async function buildLeanRpc(a: {
  cluster: LeanCluster; primary: string; env: Readonly<Record<string, string | undefined>>; base?: FetchLike; log?: (l: string) => void;
}): Promise<LeanRpc> {
  // public https endpoints: a long keep-alive pool (new connections are metered too); a test passes its own `base`
  const ka = !a.base && a.cluster !== "local" && (a.env.LEAN_RPC_KEEPALIVE ?? "1").trim() !== "0" ? keeperSockets(a.env) : null;
  const raw: FetchLike = a.base ?? ka?.fetch ?? ((i, init) => fetch(i, init));
  const paceOn = (a.env.LEAN_RPC_PACE ?? (a.cluster === "local" ? "0" : "1")).trim() !== "0";
  const pacer = paceOn ? createPacer(raw, { ...(a.env.LEAN_RPC_SHARE ? { share: Number(a.env.LEAN_RPC_SHARE) } : {}), hostScale: parseHostScale(a.env.LEAN_RPC_HOST_SCALE), log: a.log }) : null;
  const base: FetchLike = pacer?.fetch ?? raw;
  const dflt = a.cluster === "devnet" ? ["https://api.devnet.solana.com", "https://devnet.rpcpool.com"] : [];
  const fallbacks = parseFallbackUrls(a.env.LEAN_RPC_FALLBACKS, dflt).filter((u) => u !== a.primary);
  // mainnet: every endpoint is https (plain http only to loopback): a keyed url over http leaks its key, and a man in the middle could lie about the genesis
  if (a.cluster === "mainnet") { assertMainnetRpcUrl(a.primary, "LEAN_RPC_URL"); fallbacks.forEach((u, i) => assertMainnetRpcUrl(u, `LEAN_RPC_FALLBACKS entry ${i + 1}`)); }
  if (a.cluster === "local" && !LOOPBACK.test(a.primary)) throw new Error("LEAN_CLUSTER=local needs a loopback LEAN_RPC_URL");
  const genesis = a.cluster === "local" ? (a.env.LEAN_LOCAL_GENESIS?.trim() || await retryTransient(() => rawGenesis(a.primary, raw), { log: a.log, what: "local genesis read" })) : GENESIS_HASH[a.cluster];
  if (a.cluster === "local" && (genesis === GENESIS_HASH.devnet || genesis === GENESIS_HASH.mainnet)) throw new Error("LEAN_CLUSTER=local but the RPC is devnet/mainnet (genesis hash)");
  let failover: RpcFailover | null = null;
  // devnet/mainnet always get the failover wrapper, even with one endpoint: it carries the transient-429 handling and the sole-endpoint
  // freshness rules of #548 (a public free-tier endpoint 429s under load). Local simnets use it only when fallbacks are given.
  if (fallbacks.length || a.cluster !== "local") {
    failover = new RpcFailover({
      cluster: a.cluster === "mainnet" ? "mainnet" : "devnet", ...(a.cluster === "mainnet" ? { strictRedact: true } : {}), urls: [a.primary, ...fallbacks], base, expectedGenesis: genesis,
      ...(a.cluster === "local" ? { slotsPerSecond: 5 } : {}), log: a.log,
      ...(a.env.LEAN_RPC_BACKOFF_BASE_MS ? { backoffBaseMs: Number(a.env.LEAN_RPC_BACKOFF_BASE_MS) } : {}),
      ...(a.env.LEAN_RPC_PRIMARY_RETRY_MS ? { primaryRetryMs: Number(a.env.LEAN_RPC_PRIMARY_RETRY_MS) } : {}),
      ...(a.env.LEAN_RPC_ACCOUNTS_MS ? { accountsMs: Number(a.env.LEAN_RPC_ACCOUNTS_MS) } : {}),
      ...(a.env.LEAN_RPC_SLOT_CHECK_MS ? { slotCheckIntervalMs: Number(a.env.LEAN_RPC_SLOT_CHECK_MS) } : {}),
    });
    registerRpcFailover(`lean-${a.cluster}`, failover);
    a.log?.(`[rpc-failover] ordered endpoints: ${[a.primary, ...fallbacks].map((u) => redactUrl(u, a.cluster === "mainnet")).join(" > ")}`);
  } else a.log?.(`[rpc] single endpoint ${redactUrl(a.primary)} (no fallback configured)`);
  const conn = new Connection(a.primary, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: (failover?.fetch ?? base) as typeof fetch });
  return { conn, failover, genesis, pacer, keepAlive: ka?.stats ?? null };
}

/** Retry a boot-time RPC step on transient errors (429 / 5xx / network), up to `tries` times with a growing pause. */
export async function retryTransient<T>(f: () => Promise<T>, o: { tries?: number; baseMs?: number; log?: (l: string) => void; what?: string } = {}): Promise<T> {
  const tries = o.tries ?? 8;
  for (let i = 0; ; i++) {
    try { return await f(); } catch (e) {
      if (i + 1 >= tries || !isTransientRpcError(e)) throw e;
      const wait = Math.min(30_000, (o.baseMs ?? 1_000) * 2 ** i);
      o.log?.(`boot: ${o.what ?? "RPC call"} failed transiently (${String((e as Error).message).slice(0, 100)}); retry ${i + 1}/${tries - 1} in ${Math.round(wait / 1000)}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** Refuse to sign against the wrong cluster: mainnet/devnet by genesis hash, local = loopback + a genesis that is neither. */
export async function assertLeanCluster(conn: Pick<Connection, "getGenesisHash" | "rpcEndpoint">, cluster: LeanCluster, manifestGenesis: string | null = null): Promise<void> {
  const g = await conn.getGenesisHash();
  // the manifest's own genesis hash is asserted too (mainnet manifests must carry it, mainnet-guard.ts): a manifest of one cluster against an RPC of another never signs
  if (manifestGenesis && g !== manifestGenesis) throw new Error(`refusing to sign: the RPC's genesis (${g.slice(0, 8)}...) is not the manifest's (${manifestGenesis.slice(0, 8)}...)`);
  if (cluster === "local") {
    if (g === GENESIS_HASH.devnet || g === GENESIS_HASH.mainnet) throw new Error("refusing to sign: LEAN_CLUSTER=local but the RPC is a public cluster");
    return;
  }
  if (g !== GENESIS_HASH[cluster]) throw new Error(`refusing to sign: the RPC is not ${cluster} (genesis ${g})`);
}

/**
 * assertLeanCluster for boot: when EVERY endpoint was refused by the failover as another cluster (cluster mismatch is permanent, "it will never be used"), the check fails at once
 * instead of reading as "all endpoints down" and being retried as a transient fault for a minute and a half.
 */
export async function assertBootCluster(rpc: Pick<LeanRpc, "conn" | "failover">, cluster: LeanCluster, manifestGenesis: string | null): Promise<void> {
  try { await assertLeanCluster(rpc.conn, cluster, manifestGenesis); } catch (e) {
    const eps = rpc.failover?.snapshot().endpoints ?? [];
    if (eps.length > 0 && eps.every((x) => x.state === "refused")) throw new Error(`refusing to sign: every RPC endpoint answers for another cluster than ${cluster} (${eps.map((x) => x.lastError ?? "").join("; ").slice(0, 200)})`);
    throw e;
  }
}
