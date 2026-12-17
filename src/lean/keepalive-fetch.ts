/**
 * lean/keepalive-fetch.ts — a fetch over a small keep-alive socket pool.
 *
 * WHY: the free public devnet endpoints also meter NEW CONNECTIONS per window (`x-ratelimit-connrate-limit: 40`, answer
 * "429 Connection rate limits exceeded") and concurrent connections (`x-ratelimit-conn-limit: 40`). Node's global fetch
 * (undici) closes an idle socket after 4 s, so a keeper polling every few seconds on several loops keeps opening new ones.
 * Here: at most `maxSockets` per host, kept open for minutes, so the keeper's steady state is a handful of connections.
 * https only (loopback / http endpoints keep the global fetch).
 */
import * as https from "node:https";
import type { FetchLike } from "../rpc-failover.ts";

export interface KeepAliveStats { requests: number; socketsCreated: number }

export function createKeepAliveFetch(o: { maxSockets?: number; keepAliveMsecs?: number; timeoutMs?: number; fallback?: FetchLike; /** test seam: extra https.Agent options (a self-signed CA) */ agentOpts?: https.AgentOptions } = {}): { fetch: FetchLike; stats: KeepAliveStats; destroy(): void } {
  const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: o.keepAliveMsecs ?? 30_000, maxSockets: o.maxSockets ?? 3, maxFreeSockets: o.maxSockets ?? 3, scheduling: "fifo", ...(o.agentOpts ?? {}) });
  const stats: KeepAliveStats = { requests: 0, socketsCreated: 0 };
  const origCreate = (agent as any).createConnection.bind(agent);
  (agent as any).createConnection = (...a: unknown[]) => { stats.socketsCreated++; return origCreate(...a); };
  const fallback: FetchLike = o.fallback ?? ((i, init) => fetch(i, init));
  const f: FetchLike = (input, init) => {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL((input as Request).url);
    if (url.protocol !== "https:" || typeof init?.body !== "string") return fallback(input, init);
    stats.requests++;
    return new Promise<Response>((resolve, reject) => {
      const headers: Record<string, string> = {};
      new Headers(init.headers as HeadersInit | undefined).forEach((v, k) => { headers[k] = v; });
      headers["content-length"] = String(Buffer.byteLength(init.body as string));
      const req = https.request(url, { method: init.method ?? "POST", headers, agent }, (res) => {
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
      const sig = init.signal;
      if (sig) { if (sig.aborted) { req.destroy(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })); } else sig.addEventListener("abort", () => req.destroy(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), { once: true }); }
      req.on("error", reject);
      req.end(init.body as string);
    });
  };
  return { fetch: f, stats, destroy: () => agent.destroy() };
}
