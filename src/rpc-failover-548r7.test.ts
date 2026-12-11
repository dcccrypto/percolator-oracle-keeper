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

const head = (ms: number) => 500_000_000 + Math.floor(((ms - 1_000_000) * 2.5) / 1000);
async function cycle(f: RpcFailover, sends: Record<string, number>) {
  await call(f).catch(() => undefined);
  await f.fanoutEndpoints().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1));
  const r = await call(f, "sendTransaction").then(who, () => "ERR");
  sends[r] = (sends[r] ?? 0) + 1;
}
const show = (x: unknown) => JSON.stringify(x).replaceAll(SECRET, "***");

describe("548r7", () => {
  it("A2: honest primary + one honestly LAGGING fallback (120 slots behind): primary keeps every send (same as no failover)", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { slotFn: head } }, [P, F1]);
    await call(f);
    net.hosts[F1] = { slotFn: (ms) => head(ms) - 120, blockAgeSec: 56 };
    const sends: Record<string, number> = {};
    for (let s = 0; s < 1_800; s += 10) { tick(10_000); await cycle(f, sends); }
    assert.equal(sends[`ok:${P}`] ?? 0, 180, "primary lost sends to a lagging fallback: " + show(sends));
  });

  // Mutant kill for the MED1 idx===0 guard: with the guard deleted a fallback would overturn the floor on its own block
  // time. needsAgreement would still hide it from sends, so the observable is the floor overturn itself.
  it("MED1 guard idx===0: a lying-behind fallback's block time never overturns the floor (no overturn alert, floor not reset)", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slot: 500_000_000 }, [F1]: { slot: 500_000_000 }, [F2]: { slot: 500_000_000 } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    net.hosts[F2] = { status: 429, body: "Too many requests" };
    for (let s = 0; s < 120; s += 10) { tick(10_000); await call(f).catch(() => undefined); await call(f, "sendTransaction").catch(() => undefined); }
    net.hosts[F2] = { slotFn: (ms) => head(ms) - 5_000 };
    for (let s = 0; s < 600; s += 10) { tick(10_000); await call(f).catch(() => undefined); await new Promise((r) => setTimeout(r, 1)); }
    const overturns = logs.filter((l) => /overturned/.test(l));
    assert.equal(overturns.length, 0, "a fallback overturned the floor alone: " + show(overturns.slice(0, 2)));
    const floor = (f as unknown as { floorSlot: number }).floorSlot;
    assert.ok(floor > 500_000_000, "floor was reset down to the liar's slot (~499,996,800): " + floor);
  });

  // Mutant kill for the needsAgreement guard: an endpoint flagged needsAgreement stays send-less even with a fresh block time.
  it("needsAgreement guard: a flagged endpoint with a fresh block time is not confirmed for sends until a peer agrees", async () => {
    const { f } = mk({ [P]: { slotFn: head }, [F1]: { slotFn: head } }, [P, F1]);
    await call(f);
    const eps = (f as unknown as { eps: Array<{ idx: number; needsAgreement: boolean; verified: boolean; confirmed: boolean; slot: number | null; downUntil: number; slotAt: number }> }).eps;
    // F1 alone (no peer observation): flag it, force a re-vet, and ask for a write.
    eps[0].downUntil = Number.MAX_SAFE_INTEGER; eps[0].verified = false; eps[0].slot = null;
    eps[1].needsAgreement = true; eps[1].verified = false; eps[1].confirmed = false;
    const r = await call(f, "sendTransaction").then(who, () => "ERR");
    assert.notEqual(r, `ok:${F1}`, "a needsAgreement endpoint took a send: " + r);
  });
});
