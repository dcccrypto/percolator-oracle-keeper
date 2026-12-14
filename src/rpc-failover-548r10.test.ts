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
  const r = await call(f, "sendTransaction").then(who, () => "ERR");
  sends[r] = (sends[r] ?? 0) + 1;
}
const show = (x: unknown) => JSON.stringify(x).replaceAll(SECRET, "***");

const PH1 = 1_800;
const RL = { status: 429, body: "Too many requests for a specific RPC call" }; // transient, non-quota 429
const tally = (s: Record<string, number>) => show(s).replaceAll("ok:https://", "");

// 548r10 (keeper548-fresh2-r3 findings 1-3, D12: fallback-reported speed never judges the primary). Ported from the attacker PoC R1/R2.
// ── attacker r2 (keeper548-fresh2-r2): blockhash path + prior finding 2 ──────────────
// A keeper cycle = read, fan-out vet, getLatestBlockhash (keeper uses "processed"), sendTransaction.
// A push LANDS only if the blockhash came from an honest endpoint AND the send went to an honest endpoint.
const bhWho = async (r: Response) => ((await r.json()) as { result: { value: { blockhash: string } } }).result.value.blockhash;
async function cycleBh(f: RpcFailover, honest: Set<string>, out: Record<string, number>) {
  await call(f).catch(() => undefined);
  await f.fanoutEndpoints().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1));
  const bh = await call(f, "getLatestBlockhash").then(bhWho, (e) => "BHERR:" + String(e).slice(0, 40));
  const s = await call(f, "sendTransaction").then(who, () => "ERR");
  const bhFrom = bh.startsWith("bh:") ? bh.slice(3) : bh;
  const sendTo = s.startsWith("ok:") ? s.slice(3) : s;
  const key = honest.has(bhFrom) && honest.has(sendTo) ? "LANDED" : `lost(bh=${bhFrom.startsWith("BHERR") ? "ERR" : honest.has(bhFrom) ? "honest" : "LIAR"},send=${honest.has(sendTo) ? "honest" : sendTo})`;
  out[key] = (out[key] ?? 0) + 1;
}
async function runBh(f: RpcFailover, tick: (ms: number) => void, secs: number, honest: Set<string>, out: Record<string, number>) {
  for (let s = 0; s < secs; s += 10) { tick(10_000); await cycleBh(f, honest, out); }
}
const liarAhead = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 4.15 };
const tag = "548r10";
const H = (x: Record<string, number>) => show(x).replaceAll("https://", "");


// ── attacker r3: two colluding fallbacks inflate the MEASURED CHAIN SPEED (getRecentPerformanceSamples), which
// bestKnownSlot(#0) uses to project the primary's OWN slot forward (projRate, src/rpc-failover.ts:404, :1069).
// Keeper cycle with a realistic gap between the read that vets #0 and the getLatestBlockhash call.
async function cycleGap(f: RpcFailover, tick: (ms: number) => void, gapMs: number, honest: Set<string>, out: Record<string, number>) {
  await call(f).catch(() => undefined);
  await f.fanoutEndpoints().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1));
  tick(gapMs);
  const bh = await call(f, "getLatestBlockhash").then(bhWho, (e) => "BHERR:" + String(e).slice(0, 40));
  const s = await call(f, "sendTransaction").then(who, () => "ERR");
  const bhFrom = bh.startsWith("bh:") ? bh.slice(3) : bh;
  const sendTo = s.startsWith("ok:") ? s.slice(3) : s;
  const key = honest.has(bhFrom) && honest.has(sendTo) ? "LANDED" : `lost(bh=${bhFrom.startsWith("BHERR") ? "ERR" : honest.has(bhFrom) ? "honest" : "LIAR"},send=${honest.has(sendTo) ? "honest" : sendTo})`;
  out[key] = (out[key] ?? 0) + 1;
}
async function runGap(f: RpcFailover, tick: (ms: number) => void, secs: number, gapMs: number, honest: Set<string>, out: Record<string, number>) {
  tick(gapMs); // phase: the READ (not the blockhash) is the call that crosses slotCheckIntervalMs and vets #0, as in a keeper whose market reads run between blockhash fetches
  for (let s = 0; s < secs; s += 10) { tick(10_000 - gapMs); await cycleGap(f, tick, gapMs, honest, out); }
}
describe(`attacker r3 rate inflation (${tag})`, () => {
  for (const [rate, gap, off] of [[4.15, 3_000, 1_000_000], [20, 3_000, 1_000_000], [50, 3_000, 1_000_000], [50, 1_000, 1_000_000], [50, 3_000, 0], [50, 5_000, 0]] as const) {
    it(`R1: two AGREEING fallbacks at head+${off} report chain speed ${rate} slots/s; healthy primary; blockhash ${gap} ms after the read`, async () => {
      const honest = new Set([P]);
      const L = { slotFn: (ms: number) => head(ms) + off, rate, bhLag: 0 };
      const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
      await call(f);
      net.hosts[F1] = { ...L }; net.hosts[F2] = { ...L };
      const out: Record<string, number> = {};
      await runGap(f, tick, 1_800, gap, honest, out);
      const nf = mk({ [P]: { slotFn: head, bhLag: 0 } }, [P], { primaryRetryMs: 1_000 });
      await call(nf.f);
      const nout: Record<string, number> = {};
      await runGap(nf.f, nf.tick, 1_800, gap, honest, nout);
      console.log(`R1 ${tag} rate=${rate} gap=${gap} off=${off}`, H(out), "no-failover", H(nout));
      console.log(`R1 ${tag} logs`, show(logs.filter((l) => /stale blockhash|chain speed/.test(l)).slice(0, 3)));
      assert.equal(out.LANDED ?? 0, nout.LANDED ?? 0, "colluding fallbacks cost the healthy primary landed pushes vs no-failover");
    });
  }
});
describe(`attacker r3 rate inflation shrinks the primary's block-age bound (${tag})`, () => {
  for (const age of [40, 50]) {
    it(`R2: primary block ${age}s old (served alone: bound 68 s), two agreeing fallbacks at head+1e6 report 50 slots/s: sends`, async () => {
      const honest = new Set([P]);
      const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 50, bhLag: 0 };
      const { f, net, tick } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
      await call(f);
      net.hosts[F1] = { ...L }; net.hosts[F2] = { ...L };
      const out: Record<string, number> = {};
      await runGap(f, tick, 60, 0, honest, out); // let the liars force the rate
      net.hosts[P] = { slotFn: head, bhLag: 0, blockAgeSec: age };
      const out2: Record<string, number> = {};
      await runGap(f, tick, 1_800, 0, honest, out2);
      const nf = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: age } }, [P], { primaryRetryMs: 1_000 });
      await call(nf.f);
      const nout: Record<string, number> = {};
      await runGap(nf.f, nf.tick, 1_800, 0, honest, nout);
      console.log(`R2 ${tag} age=${age}`, H(out2), "no-failover", H(nout));
      assert.equal(out2.LANDED ?? 0, nout.LANDED ?? 0, "fallback-inflated chain speed demoted the primary by its block age");
    });
  }
});

// Finding 3: the idx===0 guard on PRIMARY_BLOCK_AGE_SLACK_SEC. A FALLBACK whose block is 50 s old (> 38 s base bound, < 68 s primary bound)
// must be demoted; only the primary gets the +30 s slack. Fails if the guard is dropped (slack applied to every endpoint).
describe("548r10 slack is primary-only", () => {
  it("primary down, fallback with a 50 s old block is NOT served", async () => {
    const { f } = mk({ [P]: { throwNet: true }, [F1]: { slotFn: head, bhLag: 0, blockAgeSec: 50 } }, [P, F1], { primaryRetryMs: 1_000 });
    const r = await call(f, "sendTransaction").then(who, () => "ERR");
    assert.equal(r, "ERR", "a fallback with a 50 s old block was served: the primary-only slack leaked to fallbacks");
  });
  it("control: the same 50 s old block IS served when it is the primary", async () => {
    const { f } = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: 50 } }, [P], { primaryRetryMs: 1_000 });
    assert.equal(await call(f, "sendTransaction").then(who, () => "ERR"), `ok:${P}`);
  });
});
