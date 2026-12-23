/**
 * lean/keepalive-fetch.ts — a fetch over a small keep-alive socket pool.
 *
 * WHY: the free public devnet endpoints also meter NEW CONNECTIONS per window (`x-ratelimit-connrate-limit: 40`, answer
 * "429 Connection rate limits exceeded") and concurrent connections (`x-ratelimit-conn-limit: 40`). Node's global fetch
 * (undici) closes an idle socket after 4 s, so a keeper polling every few seconds on several loops keeps opening new ones.
 * Here: at most `maxSockets` per host, kept open for minutes, so the keeper's steady state is a handful of connections.
 * https only (loopback / http endpoints keep the global fetch).
 *
 * LANES: a request that gets no answer keeps its socket until its timeout, and whatever queues behind it waits as long. So the requests that may hang while others matter have sockets of their own:
 * simulations, sends, portfolio scans and the questions about our own transactions (status, block height) never hold up a read or each other. The keeper's RPC client uses them (`laneOf`, rpc.ts); without that option there is one pool for all. Nobody needs an answer of those that comes after `deadlineMs` (counted from the call,
 * the wait for a socket included), so it is ended then and its socket is free again.
 */
import * as https from "node:https";
import type { FetchLike } from "../rpc-failover.ts";

export interface Lane { name: string; sockets: number; deadlineMs: number | null }
const OWN_LANE: Readonly<Record<string, Lane>> = {
  simulateTransaction: { name: "simulate", sockets: 4, deadlineMs: 8_000 },
  sendTransaction: { name: "send", sockets: 12, deadlineMs: 20_000 },
  getProgramAccounts: { name: "scan", sockets: 6, deadlineMs: null },
  // the fate of our own transactions
  getSignatureStatuses: { name: "status", sockets: 3, deadlineMs: 8_000 },
  getEpochInfo: { name: "height", sockets: 2, deadlineMs: 8_000 },
};
/** the lane of everything else: `maxSockets` (LEAN_RPC_SOCKETS, default 3) */
export const MAIN_LANE: Lane = { name: "main", sockets: 3, deadlineMs: null };
/** the lane of a JSON-RPC method (the simulator in sim/world.ts reads this too) */
export const laneOf = (method: string): Lane => OWN_LANE[method] ?? MAIN_LANE;
const methodOf = (body: string): string => { try { const j = JSON.parse(body); return typeof j?.method === "string" ? j.method : ""; } catch { return ""; } };

export interface KeepAliveStats { requests: number; socketsCreated: number }

export function createKeepAliveFetch(o: { maxSockets?: number; keepAliveMsecs?: number; timeoutMs?: number; fallback?: FetchLike; /** which sockets a method uses; default: all share MAIN_LANE */ laneOf?: (method: string) => Lane; /** test seam: extra https.Agent options (a self-signed CA) */ agentOpts?: https.AgentOptions } = {}): { fetch: FetchLike; stats: KeepAliveStats; destroy(): void } {
  const stats: KeepAliveStats = { requests: 0, socketsCreated: 0 }, agents = new Map<string, https.Agent>();
  const agentOf = (lane: Lane): https.Agent => {
    let agent = agents.get(lane.name); if (agent) return agent;
    const n = lane === MAIN_LANE ? o.maxSockets ?? lane.sockets : lane.sockets;
    agent = new https.Agent({ keepAlive: true, keepAliveMsecs: o.keepAliveMsecs ?? 30_000, maxSockets: n, maxFreeSockets: n, scheduling: "fifo", ...(o.agentOpts ?? {}) });
    const origCreate = (agent as any).createConnection.bind(agent);
    (agent as any).createConnection = (...a: unknown[]) => { stats.socketsCreated++; return origCreate(...a); };
    agents.set(lane.name, agent); return agent;
  };
  const fallback: FetchLike = o.fallback ?? ((i, init) => fetch(i, init));
  const f: FetchLike = (input, init) => {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL((input as Request).url);
    if (url.protocol !== "https:" || typeof init?.body !== "string") return fallback(input, init);
    stats.requests++;
    const lane = o.laneOf ? o.laneOf(methodOf(init.body)) : MAIN_LANE; let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise<Response>((resolve, reject) => {
      const headers: Record<string, string> = {};
      new Headers(init.headers as HeadersInit | undefined).forEach((v, k) => { headers[k] = v; });
      headers["content-length"] = String(Buffer.byteLength(init.body as string));
      const req = https.request(url, { method: init.method ?? "POST", headers, agent: agentOf(lane) }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : v);
          const status = res.statusCode ?? 0;
          resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: h }));
        });
        res.on("error", reject);
      });
      req.setTimeout(o.timeoutMs ?? 30_000, () => req.destroy(new Error("request timed out")));
      // (a request that still waits for a socket reports nothing when it is destroyed, so the promise is settled here)
      if (lane.deadlineMs !== null) timer = setTimeout(() => { const e = new Error("request timed out"); reject(e); req.destroy(e); }, lane.deadlineMs);
      const sig = init.signal;
      if (sig) { if (sig.aborted) { req.destroy(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })); } else sig.addEventListener("abort", () => req.destroy(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), { once: true }); }
      req.on("error", reject);
      req.end(init.body as string);
    }).finally(() => clearTimeout(timer));
  };
  return { fetch: f, stats, destroy: () => { for (const a of agents.values()) a.destroy(); } };
}
