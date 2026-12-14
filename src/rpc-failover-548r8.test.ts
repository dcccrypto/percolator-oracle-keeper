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
const F3 = `https://fallback3.example.com/${SECRET}cd`;
const head = (ms: number) => 500_000_000 + Math.floor(((ms - 1_000_000) * 2.5) / 1000);
async function cycle(f: RpcFailover, sends: Record<string, number>) {
  await call(f).catch(() => undefined);
  await f.fanoutEndpoints().catch(() => undefined); // live keeper vets fallbacks for write fan-out every cycle
  await new Promise((r) => setTimeout(r, 1));
  const r = await call(f, "sendTransaction").then(async (x) => (x.status === 200 ? who(x) : `HTTP${x.status}`), () => "ERR"); // r20: #0's own 429 comes back as a 429 (the caller retries it)
  sends[r] = (sends[r] ?? 0) + 1;
}
const show = (x: unknown) => JSON.stringify(x).replaceAll(SECRET, "***");

const PH1 = 1_800;
const RL = { status: 429, body: "Too many requests for a specific RPC call" }; // transient, non-quota 429
const tally = (s: Record<string, number>) => show(s).replaceAll("ok:https://", "");

// D12 regression tests (keeper#548 round 8). Rule: the primary is demoted only by its own evidence; a healthy primary
// keeps exactly the no-failover send share. With the primary down, a lone liar cannot hold the sends forever.
async function run(f: RpcFailover, tick: (ms: number) => void, secs: number, sends: Record<string, number>) {
  for (let s = 0; s < secs; s += 10) { tick(10_000); await cycle(f, sends); }
}
async function noFailoverShare(phases: Array<{ host: Host; secs: number }>): Promise<number> {
  const { f, net, tick } = mk({ [P]: { slotFn: head } }, [P], { primaryRetryMs: 1_000 });
  await call(f);
  let last: Record<string, number> = {};
  for (const ph of phases) { net.hosts[P] = ph.host; last = {}; await run(f, tick, ph.secs, last); }
  return last[`ok:${P}`] ?? 0;
}
const liarAhead = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 4.15 };

describe("548r8 (D12): primary judged on its own evidence only", () => {
  it("fresh2 S4: liar-ahead fallback from boot, primary 429-silent 30 min then back: primary share == no-failover share", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { ...liarAhead } }, [P, F1], { primaryRetryMs: 1_000 });
    await call(f);
    const ph0: Record<string, number> = {}, ph1: Record<string, number> = {}, ph2: Record<string, number> = {};
    await run(f, tick, 600, ph0);
    net.hosts[P] = RL;
    await run(f, tick, PH1, ph1);
    net.hosts[P] = { slotFn: head };
    await run(f, tick, 1_800, ph2);
    const base = await noFailoverShare([{ host: { slotFn: head }, secs: 600 }, { host: RL, secs: PH1 }, { host: { slotFn: head }, secs: 1_800 }]);
    assert.equal(ph0[`ok:${P}`] ?? 0, 60, "primary lost sends while healthy (phase 0): " + tally(ph0));
    assert.equal(ph2[`ok:${P}`] ?? 0, base, `primary share after recovery != no-failover share ${base}: ` + tally(ph2));
  });
  it("fresh2 S3: booted with only the primary answering (skew never measured), liar-ahead F1, primary 429 then back: primary share == no-failover share", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { throwNet: true } }, [P, F1], { primaryRetryMs: 1_000 });
    await call(f);
    tick(400_000); net.hosts[F1] = { ...liarAhead };
    const ph1: Record<string, number> = {}, ph2: Record<string, number> = {};
    net.hosts[P] = RL;
    await run(f, tick, PH1, ph1);
    net.hosts[P] = { slotFn: head };
    await run(f, tick, 1_800, ph2);
    const base = await noFailoverShare([{ host: RL, secs: PH1 }, { host: { slotFn: head }, secs: 1_800 }]);
    assert.equal(ph2[`ok:${P}`] ?? 0, base, `primary share after recovery != no-failover share ${base}: ` + tally(ph2));
  });
  it("fresh2 S1: dead primary, honest F1 429-ing 30 min while liar-ahead F2 re-seeds the floor; F1 back: the liar does not hold the sends (round-robin)", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[P] = { throwNet: true };
    net.hosts[F2] = { ...liarAhead };
    const ph1: Record<string, number> = {}, ph2: Record<string, number> = {};
    net.hosts[F1] = RL;
    await run(f, tick, PH1, ph1);
    net.hosts[F1] = { slotFn: head };
    await run(f, tick, 1_800, ph2);
    const honest = ph2[`ok:${F1}`] ?? 0;
    assert.ok(honest >= 60, "honest F1 got < 1/3 of 180 sends after recovering (liar holds them): " + tally(ph2));
    assert.ok((ph2.ERR ?? 0) === 0, "sends stalled: " + tally(ph2));
    // and when the primary comes back it takes every send at once
    net.hosts[P] = { slotFn: head };
    const ph3: Record<string, number> = {};
    await run(f, tick, 600, ph3);
    const base = await noFailoverShare([{ host: { throwNet: true }, secs: PH1 + 1_800 }, { host: { slotFn: head }, secs: 600 }]);
    assert.equal(ph3[`ok:${P}`] ?? 0, base, `recovered primary share != no-failover share ${base} (its own backoff only): ` + tally(ph3));
  });
  it("r7 A2: honest primary + honestly lagging fallback (120 slots behind): primary 180/180 (== no failover)", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { slotFn: head } }, [P, F1]);
    await call(f);
    net.hosts[F1] = { slotFn: (ms) => head(ms) - 120, blockAgeSec: 56 };
    const sends: Record<string, number> = {};
    await run(f, tick, 1_800, sends);
    assert.equal(sends[`ok:${P}`] ?? 0, 180, "primary lost sends to a lagging fallback: " + tally(sends));
  });
  it("r6 MED1 + primary: healthy primary, liar-BEHIND fallback (fabricated fresh block time): primary 180/180", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[F2] = { slotFn: (ms) => head(ms) - 5_000 };
    const sends: Record<string, number> = {};
    await run(f, tick, 1_800, sends);
    assert.equal(sends[`ok:${P}`] ?? 0, 180, "primary lost sends to a liar-behind fallback: " + tally(sends));
  });
  it("fresh2 S2 (primary down = liveness over purity): primary 429-ing, lone liar-ahead fallback serves, no stall; primary back takes every send", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { slotFn: head } }, [P, F1], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[F1] = { ...liarAhead };
    net.hosts[P] = RL;
    const ph1: Record<string, number> = {}, ph2: Record<string, number> = {};
    await run(f, tick, PH1, ph1);
    net.hosts[P] = { slotFn: head };
    await run(f, tick, 1_800, ph2);
    const base = await noFailoverShare([{ host: RL, secs: PH1 }, { host: { slotFn: head }, secs: 1_800 }]);
    assert.equal(ph2[`ok:${P}`] ?? 0, base, `primary share after recovery != no-failover share ${base}: ` + tally(ph2));
  });
  it("healthy primary takes sends back at once, without waiting for the recovery probe (primaryRetryMs never fires)", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: head }, [F1]: { slotFn: head } }, [P, F1], { primaryRetryMs: 1e12 });
    await call(f);
    net.hosts[P] = RL;
    const ph1: Record<string, number> = {}, ph2: Record<string, number> = {};
    await run(f, tick, 120, ph1);
    net.hosts[P] = { slotFn: head };
    await run(f, tick, 600, ph2);
    const base = await noFailoverShare([{ host: RL, secs: 120 }, { host: { slotFn: head }, secs: 600 }]);
    assert.equal(ph2[`ok:${P}`] ?? 0, base, `primary share != no-failover share ${base}: ` + tally(ph2));
  });
});
