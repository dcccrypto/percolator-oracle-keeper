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

// ── attacker r2 (keeper548-fresh2-r2): blockhash path + prior finding 2 ──────────────
// A keeper cycle = read, fan-out vet, getLatestBlockhash (keeper uses "processed"), sendTransaction.
// A push LANDS only if the blockhash came from an honest endpoint AND the send went to an honest endpoint.
const bhWho = async (r: Response) => ((await r.json()) as { result: { value: { blockhash: string } } }).result.value.blockhash;
async function cycleBh(f: RpcFailover, honest: Set<string>, out: Record<string, number>) {
  await call(f).catch(() => undefined);
  await f.fanoutEndpoints().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1));
  const bh = await call(f, "getLatestBlockhash").then(async (x) => (x.status === 200 ? bhWho(x) : `BHERR:HTTP${x.status}`), (e) => "BHERR:" + String(e).slice(0, 40));
  const s = await call(f, "sendTransaction").then(async (x) => (x.status === 200 ? who(x) : `HTTP${x.status}`), () => "ERR"); // r20: #0's own 429 comes back as a 429 (the caller retries it)
  const bhFrom = bh.startsWith("bh:") ? bh.slice(3) : bh;
  const sendTo = s.startsWith("ok:") ? s.slice(3) : s;
  const key = honest.has(bhFrom) && honest.has(sendTo) ? "LANDED" : `lost(bh=${bhFrom.startsWith("BHERR") ? "ERR" : honest.has(bhFrom) ? "honest" : "LIAR"},send=${honest.has(sendTo) ? "honest" : sendTo})`;
  out[key] = (out[key] ?? 0) + 1;
}
async function runBh(f: RpcFailover, tick: (ms: number) => void, secs: number, honest: Set<string>, out: Record<string, number>) {
  for (let s = 0; s < secs; s += 10) { tick(10_000); await cycleBh(f, honest, out); }
}
const liarAhead = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 4.15 };
const tag = "548r9";
const H = (x: Record<string, number>) => show(x).replaceAll("https://", "");

describe(`548r9 blockhash path: peers never reject the primary blockhash (D12) (${tag})`, () => {
  it("A1: S4 timeline with blockhashes: liar-ahead F1 re-seeds while primary 429s 30 min; primary back: landed pushes vs no-failover", async () => {
    const honest = new Set([P]);
    const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { ...liarAhead, bhLag: 0 } }, [P, F1], { primaryRetryMs: 1_000 });
    await call(f);
    const ph0: Record<string, number> = {}, ph1: Record<string, number> = {}, ph2: Record<string, number> = {}, first: Record<string, number> = {};
    await runBh(f, tick, 600, honest, ph0);
    net.hosts[P] = RL;
    await runBh(f, tick, PH1, honest, ph1);
    net.hosts[P] = { slotFn: head, bhLag: 0 };
    await runBh(f, tick, 180, honest, first);
    await runBh(f, tick, 1_800 - 180, honest, ph2);
    console.log(`A1 ${tag} ph0`, H(ph0)); console.log(`A1 ${tag} ph1 (P 429)`, H(ph1));
    console.log(`A1 ${tag} first 3 min after P back`, H(first)); console.log(`A1 ${tag} rest`, H(ph2));
    console.log(`A1 ${tag} logs`, show(logs.filter((l) => /stale blockhash|re-seed|fresh again/.test(l)).slice(0, 6)));
    // no-failover (single endpoint): identical timeline
    const nf = mk({ [P]: { slotFn: head, bhLag: 0 } }, [P], { primaryRetryMs: 1_000 });
    await call(nf.f);
    const n0: Record<string, number> = {}, n1: Record<string, number> = {}, nfirst: Record<string, number> = {};
    await runBh(nf.f, nf.tick, 600, honest, n0);
    nf.net.hosts[P] = RL;
    await runBh(nf.f, nf.tick, PH1, honest, n1);
    nf.net.hosts[P] = { slotFn: head, bhLag: 0 };
    await runBh(nf.f, nf.tick, 180, honest, nfirst);
    console.log(`A1 no-failover first 3 min after P back`, H(nfirst));
    assert.equal(first.LANDED ?? 0, nfirst.LANDED ?? 0, "fewer landed pushes than no-failover right after the primary recovered");
  });
  it("A2: healthy primary (processed blockhash 30 slots behind its getSlot: pool jitter), fallback F1 claims head+49 with fresh block time: landed vs no-failover 180", async () => {
    const honest = new Set([P]);
    const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head, bhLag: 0 } }, [P, F1], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[P] = { slotFn: head, bhLag: 30 };
    net.hosts[F1] = { slotFn: (ms) => head(ms) + 49, bhLag: 0 };
    const out: Record<string, number> = {};
    await runBh(f, tick, 1_800, honest, out);
    console.log(`A2 ${tag}`, H(out), show(logs.filter((l) => /stale blockhash/.test(l)).slice(0, 2)));
    assert.equal(out.LANDED ?? 0, 180, "a fallback's slot claim made the healthy primary's blockhash 'stale'");
  });
  it("A2b: healthy primary, NO jitter (bhLag 0), fallback F1 at head+50 claiming rate 3.0 (agrees within 20%) with fresh block time", async () => {
    const honest = new Set([P]);
    const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head, bhLag: 0 } }, [P, F1], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[F1] = { slotFn: (ms) => head(ms) + 50, rate: 3.0, bhLag: 0 };
    const out: Record<string, number> = {};
    await runBh(f, tick, 1_800, honest, out);
    console.log(`A2b ${tag}`, H(out), show(logs.filter((l) => /stale blockhash/.test(l)).slice(0, 2)));
    assert.equal(out.LANDED ?? 0, 180, "a fallback's slot claim made the healthy primary's blockhash 'stale'");
  });
  it("A3 (prior finding 2): two AGREEING liar fallbacks far ahead (+1e6, fresh block time, rate 4.15) vs healthy primary: sends and blockhashes", async () => {
    const honest = new Set([P]);
    const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 4.15, bhLag: 0 };
    const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[F1] = { ...L }; net.hosts[F2] = { ...L };
    const out: Record<string, number> = {};
    await runBh(f, tick, 1_800, honest, out);
    console.log(`A3 ${tag}`, H(out), show(logs.filter((l) => /stale blockhash|agree at|overturn/.test(l)).slice(0, 3)));
    assert.equal(out.LANDED ?? 0, 180, "two agreeing fallbacks cost the healthy primary landed pushes");
  });
  it("A4 (prior finding 2, behind): two AGREEING liar fallbacks 5000 slots behind with fresh block time vs healthy primary", async () => {
    const honest = new Set([P]);
    const L = { slotFn: (ms: number) => head(ms) - 5_000, bhLag: 0 };
    const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[F1] = { ...L }; net.hosts[F2] = { ...L };
    const out: Record<string, number> = {};
    await runBh(f, tick, 1_800, honest, out);
    console.log(`A4 ${tag}`, H(out), show(logs.filter((l) => /overturn|stale/.test(l)).slice(0, 3)));
    assert.equal(out.LANDED ?? 0, 180, "two agreeing behind-liars cost the healthy primary landed pushes");
  });
});

// ── PRIMARY_BLOCK_AGE_SLACK_SEC (src/rpc-failover.ts): the primary's block-time age bound is (maxSlotLag+20)/2.5 + clock margin + SLACK ──
// Single endpoint, nominal 2.5 slots/s, default maxSlotLag 50: base bound 28 s + margin (10 s before the skew is measured) = 38 s; + 30 s slack = 68 s.
describe("548r9 PRIMARY_BLOCK_AGE_SLACK_SEC", () => {
  const sendOk = async (age: number) => {
    const { f } = mk({ [P]: { slotFn: head, blockAgeSec: age } }, [P], { primaryRetryMs: 1_000 });
    return call(f, "sendTransaction").then(who, (e) => "ERR:" + String(e).slice(0, 60));
  };
  it("primary whose block is 50 s old (> 38 s base bound, < 68 s) is still served (fails if the slack is 0)", async () => {
    assert.equal(await sendOk(50), `ok:${P}`);
  });
  it("boundary: 67 s old is served, 69 s old is demoted by its own block time", async () => {
    assert.equal(await sendOk(67), `ok:${P}`);
    assert.match(await sendOk(69), /^ERR/);
  });
});
