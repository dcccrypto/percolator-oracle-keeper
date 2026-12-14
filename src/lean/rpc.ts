/**
 * lean/rpc.ts — the Lean keeper's Connection: our RpcFailover (keeper#548: genesis-vetted ordered endpoints, slot-lag
 * rejection, transient-429 vs spent-quota handling, stale-blockhash refusal, re-probe of the primary) wrapped around
 * web3.js, and the genesis assertion that runs before anything is signed.
 *
 *   LEAN_RPC_URL            primary endpoint (never printed; keys are redacted in every log line)
 *   LEAN_RPC_FALLBACKS      comma list of fallback endpoints, `off` = none; default none for local, the public endpoint for devnet
 *   LEAN_LOCAL_GENESIS      local only: expected genesis hash of the simnet (default: read from the primary at boot)
 */
import { Connection } from "@solana/web3.js";
import { GENESIS_HASH, RpcFailover, parseFallbackUrls, redactUrl, registerRpcFailover, type FetchLike } from "../rpc-failover.ts";
import type { LeanCluster } from "./config.ts";

const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/;

async function rawGenesis(url: string, base: FetchLike): Promise<string> {
  const r = await base(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }) });
  const j: any = await r.json();
  if (typeof j?.result !== "string") throw new Error("getGenesisHash: no result");
  return j.result;
}

export interface LeanRpc { conn: Connection; failover: RpcFailover | null; genesis: string }

export async function buildLeanRpc(a: {
  cluster: LeanCluster; primary: string; env: Readonly<Record<string, string | undefined>>; base?: FetchLike; log?: (l: string) => void;
}): Promise<LeanRpc> {
  const base: FetchLike = a.base ?? ((i, init) => fetch(i, init));
  const dflt = a.cluster === "devnet" ? ["https://api.devnet.solana.com"] : [];
  const fallbacks = parseFallbackUrls(a.env.LEAN_RPC_FALLBACKS, dflt).filter((u) => u !== a.primary);
  if (a.cluster === "local" && !LOOPBACK.test(a.primary)) throw new Error("LEAN_CLUSTER=local needs a loopback LEAN_RPC_URL");
  const genesis = a.cluster === "local" ? (a.env.LEAN_LOCAL_GENESIS?.trim() || await rawGenesis(a.primary, base)) : GENESIS_HASH[a.cluster];
  if (a.cluster === "local" && (genesis === GENESIS_HASH.devnet || genesis === GENESIS_HASH.mainnet)) throw new Error("LEAN_CLUSTER=local but the RPC is devnet/mainnet (genesis hash)");
  let failover: RpcFailover | null = null;
  if (fallbacks.length) {
    failover = new RpcFailover({
      cluster: a.cluster === "mainnet" ? "mainnet" : "devnet", urls: [a.primary, ...fallbacks], base, expectedGenesis: genesis,
      ...(a.cluster === "local" ? { slotsPerSecond: 5 } : {}), log: a.log,
      ...(a.env.LEAN_RPC_BACKOFF_BASE_MS ? { backoffBaseMs: Number(a.env.LEAN_RPC_BACKOFF_BASE_MS) } : {}),
      ...(a.env.LEAN_RPC_PRIMARY_RETRY_MS ? { primaryRetryMs: Number(a.env.LEAN_RPC_PRIMARY_RETRY_MS) } : {}),
      ...(a.env.LEAN_RPC_SLOT_CHECK_MS ? { slotCheckIntervalMs: Number(a.env.LEAN_RPC_SLOT_CHECK_MS) } : {}),
    });
    registerRpcFailover(`lean-${a.cluster}`, failover);
    a.log?.(`[rpc-failover] ordered endpoints: ${[a.primary, ...fallbacks].map(redactUrl).join(" > ")}`);
  } else a.log?.(`[rpc] single endpoint ${redactUrl(a.primary)} (no fallback configured)`);
  const conn = new Connection(a.primary, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: (failover?.fetch ?? base) as typeof fetch });
  return { conn, failover, genesis };
}

/** Refuse to sign against the wrong cluster: mainnet/devnet by genesis hash, local = loopback + a genesis that is neither. */
export async function assertLeanCluster(conn: Pick<Connection, "getGenesisHash" | "rpcEndpoint">, cluster: LeanCluster): Promise<void> {
  const g = await conn.getGenesisHash();
  if (cluster === "local") {
    if (g === GENESIS_HASH.devnet || g === GENESIS_HASH.mainnet) throw new Error("refusing to sign: LEAN_CLUSTER=local but the RPC is a public cluster");
    return;
  }
  if (g !== GENESIS_HASH[cluster]) throw new Error(`refusing to sign: the RPC is not ${cluster} (genesis ${g})`);
}
