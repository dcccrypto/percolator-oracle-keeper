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
const F3 = `https://fallback3.example.com/${SECRET}cd`;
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


describe("keeper#548 round-5 council findings", () => {
  const T0 = 1_000_000;
  const chain = (ms: number) => 500_000_000 + Math.floor(((ms - T0) * (ms - T0 <= 60_000 ? 2.85 : 4.15)) / 1000) + (ms - T0 > 60_000 ? Math.floor(60_000 * (2.85 - 4.15) / 1000) : 0);
  const sendCall = (f: RpcFailover) => call(f, "sendTransaction");

  it("LOW2: a lying fallback that holds the floor while the primary is quota-dead is overturned by two honest fallbacks that agree (r6: one fallback's block time alone never overturns)", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: chain, rate: 2.85 }, [F1]: { slotFn: chain, rate: 2.85 }, [F2]: { slotFn: chain, rate: 2.85 }, [F3]: { slotFn: chain, rate: 2.85 } }, [P, F1, F2, F3], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    net.hosts[F2] = { status: 429, body: "max usage reached" };
    net.hosts[F3] = { status: 429, body: "max usage reached" };
    net.hosts[F1] = { slotFn: (ms) => chain(ms) + 1_000_000, rate: 4.15 }; // liar ahead, fresh block time
    for (let s = 0; s < 1_200; s += 10) { tick(10_000); await call(f).catch(() => undefined); }
    assert.ok(logs.some((l) => /only endpoint answering .* re-seeding it to/.test(l)), "liar captured the floor");
    net.hosts[F2] = { slotFn: chain, rate: 4.15 }; // two honest fallbacks back; primary still dead
    net.hosts[F3] = { slotFn: chain, rate: 4.15 };
    let honest = 0;
    for (let s = 0; s < 3_600; s += 10) {
      tick(10_000);
      await call(f).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 1));
      const r = await sendCall(f).then(who, () => "ERR");
      if (r === `ok:${F2}` || r === `ok:${F3}`) honest++;
    }
    assert.ok(honest > 0, "honest F2 never took a send in 1 h: locked out by the liar-held floor");
  });

  for (const [name, body] of [
    ["IP not allowed", '{"jsonrpc":"2.0","error":{"code":-32003,"message":"IP not allowed"}}'],
    ["invalid token", '{"jsonrpc":"2.0","error":{"code":-32602,"message":"invalid token"}}'],
    ["plan", '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Access to this method is not allowed for your plan"}}'],
    ["not supported on plan", '{"jsonrpc":"2.0","error":{"code":-32601,"message":"method not supported on your plan"}}'],
  ] as const) {
    it(`LOW3: 403 '${name}' is an auth/plan/IP refusal, not request-shaped`, () => {
      assert.equal(RpcFailover.isRequestRejection(body), false);
    });
  }

  it("LOW3: a 403 whose body is a real request rejection is still request-shaped", () => {
    assert.equal(RpcFailover.isRequestRejection('{"jsonrpc":"2.0","error":{"code":-32602,"message":"A maximum of 10 accounts may be requested"}}'), true);
    assert.equal(RpcFailover.isRequestRejection('{"jsonrpc":"2.0","error":{"code":-32601,"message":"Method not found"}}'), true);
  });

  it("LOW3: an endpoint that answers every real call with an auth-style 403 is parked and served by the fallback", async () => {
    const body = '{"jsonrpc":"2.0","error":{"code":-32601,"message":"method not supported on your plan"},"id":1}';
    const { f, net, tick } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    await call(f);
    const base0 = net.base;
    (f as unknown as { base: FetchLike }).base = async (i, init) => {
      const m = JSON.parse(String((init as RequestInit).body)).method;
      if (String(i) === P && !["getSlot", "getGenesisHash", "getBlockTime", "getRecentPerformanceSamples"].includes(m)) return new Response(body, { status: 403 });
      return base0(i, init);
    };
    for (let s = 0; s < 120; s += 10) { tick(10_000); await call(f); }
    assert.equal(f.snapshot().endpoints[0].state, "down", "P still active after auth 403s: " + f.snapshot().endpoints[0].state);
  });
});
