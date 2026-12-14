import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  GENESIS_HASH,
  RpcFailover,
  failoverFromEnv,
  parseFallbackUrls,
  redactText,
  redactUrl,
  registerRpcFailover,
  rpcFailoverHealth,
  type FetchLike,
} from "./rpc-failover.ts";

const SECRET = "SUPERSECRETKEY1234567890";
const P = `https://devnet.helius-rpc.com/?api-key=${SECRET}`;
const F1 = "https://api.devnet.solana.com";
const F2 = `https://fallback2.example.com/${SECRET}ab`;

interface Host {
  status?: number; // HTTP status for normal calls
  body?: string;
  throwNet?: boolean;
  throwOnCall?: boolean; // network error on real calls only; probes succeed
  genesis?: string;
  slot?: number;
  blockAgeSec?: number; // age of the block returned by getBlockTime (default 8)
  noBlockTime?: boolean;
  slotFn?: (nowMs: number) => number; // exact slot as a function of the clock
  frozen?: boolean; // slot does not advance with the clock (a stuck node)
  /** getLatestBlockhash answers with a context slot this far behind the host's own getSlot (2026-10-29 Helius). */
  bhLag?: number;
  callStatus?: number; // HTTP status for real calls only; probes (genesis/slot/block time) succeed
  /** Chain speed this host reports and (without slotFn) advances at. Default 2.5 (mainnet-like). */
  rate?: number;
  /** getLatestBlockhash context slot as a function of the clock (a frozen blockhash: a constant). */
  bhSlotFn?: (nowMs: number) => number;
  /** The next N getSlot probes fail like a 5 s probe timeout (public mainnet stalls 3-12 s on ~1 call in 10). */
  slotProbeFailures?: number;
  /** Refuse only this JSON-RPC method with this HTTP status + body (a per-request rejection, e.g. PublicNode's 10-key cap). */
  rejectMethod?: { method: string; status: number; body: string };
}

/** Scripted transport keyed by URL. Records every (url, method) it sees. */
function makeNet(hosts: Record<string, Host>, nowMs: () => number = () => 1_000_000) {
  const calls: Array<{ url: string; method: string }> = [];
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const h = hosts[url];
    const method = (JSON.parse(String(init?.body)) as { method: string }).method;
    calls.push({ url, method });
    if (!h || h.throwNet) throw new Error(`ECONNRESET ${url}`);
    const probe = method === "getGenesisHash" || method === "getSlot" || method === "getBlockTime" || method === "getRecentPerformanceSamples";
    if (h.throwOnCall && !probe) throw new Error(`ECONNRESET ${url}`);
    if (h.rejectMethod && h.rejectMethod.method === method) return new Response(h.rejectMethod.body, { status: h.rejectMethod.status });
    if (method === "getSlot" && (h.slotProbeFailures ?? 0) > 0) {
      h.slotProbeFailures = (h.slotProbeFailures as number) - 1;
      throw new Error("This operation was aborted");
    }
    const rate = h.rate ?? 2.5;
    const slotNow = () => (h.slotFn ? h.slotFn(nowMs()) : (h.slot ?? 1000) + (h.frozen ? 0 : Math.floor(((nowMs() - 1_000_000) * rate) / 1000)));
    if (method === "getRecentPerformanceSamples") {
      if (h.status && h.status !== 200) return new Response(h.body ?? "x", { status: h.status });
      // five 60 s samples at this host's rate (the chain reports its own speed: no keeper clock involved)
      const n = Math.round(rate * 60);
      const result = Array.from({ length: 5 }, (_, i) => ({ slot: slotNow() - i * n, numSlots: n, numTransactions: 1000, samplePeriodSecs: 60 }));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
    }
    if (method === "getBlockTime") {
      if (h.noBlockTime) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32004, message: "Block not available" } }), { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: Math.floor(nowMs() / 1000) - (h.blockAgeSec ?? 8) }), { status: 200 });
    }
    if (h.callStatus && !probe) return new Response("Internal server error", { status: h.callStatus });
    if (method === "getLatestBlockhash" && (h.bhLag !== undefined || h.bhSlotFn) && (h.status ?? 200) === 200) {
      const slot = h.bhSlotFn ? h.bhSlotFn(nowMs()) : slotNow() - (h.bhLag as number);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot }, value: { blockhash: `bh:${url}`, lastValidBlockHeight: slot + 150 } } }), { status: 200 });
    }
    if (method === "getGenesisHash" || method === "getSlot") {
      if (h.status && h.status !== 200) return new Response(h.body ?? "x", { status: h.status });
      const result = method === "getGenesisHash" ? (h.genesis ?? GENESIS_HASH.devnet) : slotNow();
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
    }
    return new Response(h.body ?? JSON.stringify({ jsonrpc: "2.0", id: 1, result: `ok:${url}` }), { status: h.status ?? 200 });
  };
  return { base, calls, hosts };
}

function mk(hosts: Record<string, Host>, urls: string[], extra: Partial<ConstructorParameters<typeof RpcFailover>[0]> = {}, skewMs = 0) {
  let t = 1_000_000;
  const net = makeNet(hosts, () => t);
  const logs: string[] = [];
  const sleeps: number[] = [];
  const f = new RpcFailover({
    cluster: "devnet",
    urls,
    base: net.base,
    now: () => t - skewMs,
    log: (l) => logs.push(l),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    rateLimitJitterMs: 0,
    ...extra,
  });
  return { f, net, logs, sleeps, tick: (ms: number) => (t += ms) };
}

const call = (f: RpcFailover, method = "getBalance") =>
  f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
const who = async (r: Response) => ((await r.json()) as { result: string }).result;



describe("548r6", () => {
  it("MED1: a lying-BEHIND fallback (stale slot, fabricated fresh block time) cannot overturn an honest fallback's floor alone: it gets ~0 sends", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slot: 500_000_000 }, [F1]: { slot: 500_000_000 }, [F2]: { slot: 500_000_000 } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f); // all agree: corroborated floor, skew measured
    net.hosts[P] = { status: 429, body: "max usage reached" }; // primary quota-dead
    net.hosts[F2] = { status: 429, body: "Too many requests" }; // F2 drops out (transient 429) for > 60 s
    for (let s = 0; s < 120; s += 10) { tick(10_000); await call(f).catch(() => undefined); await call(f, "sendTransaction").catch(() => undefined); }
    // F1 has been raising the floor alone (uncorroborated, floorSource = F1). Now F2 returns, 5000 slots behind, lying about block time.
    net.hosts[F2] = { slotFn: (ms) => 500_000_000 + Math.floor(((ms - 1_000_000) * 2.5) / 1000) - 5_000 };
    const sends: Record<string, number> = {};
    for (let s = 0; s < 1_800; s += 10) {
      tick(10_000);
      await call(f).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1));
      const r = await call(f, "sendTransaction").then(who, (e) => "ERR");
      sends[r] = (sends[r] ?? 0) + 1;
    }
    const snap = f.snapshot();
    void logs; console.log("sends", JSON.stringify(sends).replaceAll(SECRET, "***"));
    console.log("alerts", logs.filter((l) => /overturned|suspect-ahead/.test(l)).slice(0, 3).map((l) => l.replaceAll(SECRET, "***")).join("\n"));
    console.log("eps", JSON.stringify(snap.endpoints.map((e: any) => ({ s: e.state, c: e.confirmed, err: String(e.lastError ?? "").slice(0, 70) }))));
    assert.ok((sends[`ok:${F2}`] ?? 0) <= 2, "liar-behind F2 took sends: " + JSON.stringify(sends));
  });

  for (const [name, body, park] of [
    ["method not allowed", '{"jsonrpc":"2.0","error":{"code":-32601,"message":"Method getTokenAccountsByOwner is not allowed"}}', false],
    ["token mint param", '{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid param: Token mint could not be unpacked"}}', false],
    ["request denied cap", '{"jsonrpc":"2.0","error":{"code":-32602,"message":"Request denied: a maximum of 100 accounts may be requested"}}', false],
    ["max 10 accounts", '{"jsonrpc":"2.0","error":{"code":-32602,"message":"A maximum of 10 accounts may be requested"}}', false],
    ["free plan", '{"jsonrpc":"2.0","error":{"code":-32601,"message":"getProgramAccounts is not available on the free plan"}}', true],
    ["plain Forbidden", "Forbidden", true],
    ["empty body", "", true],
  ] as const) {
    it(`LOW2: 403 '${name}' ${park ? "parks the endpoint" : "is request-shaped (no park)"}`, () => {
      assert.equal(RpcFailover.isRequestRejection(body), !park);
    });
  }
});
