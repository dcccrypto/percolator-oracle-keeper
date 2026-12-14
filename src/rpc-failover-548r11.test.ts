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

// 548r11 (keeper548-final findings A and B, D12). Helpers copied from the 548r10 test and the attacker final-r4 PoC.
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
const tag = "548r11";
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

// Primary's own slot probe stalls twice (transient: it keeps serving on its last check), so #0's observation ages ~34 s when the
// blockhash is fetched. The projection of #0's own slot must use a rate no fallback can influence.
async function stallRun(f: RpcFailover, net: ReturnType<typeof makeNet>, tick: (ms: number) => void, honest: Set<string>, out: Record<string, number>) {
  for (let k = 0; k < 20; k++) {
    tick(10_000); await cycleGap(f, tick, 0, honest, {});
    net.hosts[P].slotProbeFailures = 2;
    tick(10_000); await call(f).catch(() => undefined); // strike 1 (probe stalled), keeps serving
    tick(15_000); await call(f).catch(() => undefined); // strike 2
    tick(9_000);
    await cycleGapNoRead(f, honest, out);
    net.hosts[P].slotProbeFailures = 0;
  }
}
async function cycleGapNoRead(f: RpcFailover, honest: Set<string>, out: Record<string, number>) {
  const bh = await call(f, "getLatestBlockhash").then(bhWho, (e) => "BHERR:" + String(e).slice(0, 40));
  const s = await call(f, "sendTransaction").then(who, () => "ERR");
  const bhFrom = bh.startsWith("bh:") ? bh.slice(3) : bh;
  const sendTo = s.startsWith("ok:") ? s.slice(3) : s;
  const key = honest.has(bhFrom) && honest.has(sendTo) ? "LANDED" : `lost(bh=${bhFrom.startsWith("BHERR") ? "ERR" : honest.has(bhFrom) ? "honest" : "LIAR"},send=${honest.has(sendTo) ? "honest" : sendTo})`;
  out[key] = (out[key] ?? 0) + 1;
}

describe("548r11 A: fallback-raised chain speed never projects the primary's own slot", () => {
  for (const liarRate of [50, 5] as const) {
    it(`a_liars_report_${liarRate}_slots_per_s_primary_probe_stalls_twice: primary lands as often as with no failover`, async () => {
      const honest = new Set([P]);
      const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: liarRate, bhLag: 0 };
      const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
      await call(f);
      net.hosts[F1] = { ...L }; net.hosts[F2] = { ...L };
      await runGap(f, tick, 60, 0, honest, {});
      const out: Record<string, number> = {};
      await stallRun(f, net, tick, honest, out);
      const nf = mk({ [P]: { slotFn: head, bhLag: 0 } }, [P], { primaryRetryMs: 1_000 });
      await call(nf.f);
      await runGap(nf.f, nf.tick, 60, 0, honest, {});
      const nout: Record<string, number> = {};
      await stallRun(nf.f, nf.net, nf.tick, honest, nout);
      console.log(`A ${tag} liarRate=${liarRate}`, H(out), "no-failover", H(nout));
      console.log("A logs", show(logs.filter((l) => /stale blockhash from endpoint .0/.test(l)).slice(0, 1)));
      assert.equal(nout.LANDED, 20, "setup: no-failover must land every push");
      assert.equal(out.LANDED ?? 0, nout.LANDED ?? 0, "failover lost primary-blockhash pushes vs no-failover (fallback-raised rate projected the primary's slot)");
    });
  }
  it("a_honest_fallbacks_same_stall_scenario_unchanged: primary lands every push", async () => {
    const honest = new Set([P]);
    const { f, net, tick } = mk({ [P]: { slotFn: head, bhLag: 0 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f);
    await runGap(f, tick, 60, 0, honest, {});
    const out: Record<string, number> = {};
    await stallRun(f, net, tick, honest, out);
    assert.equal(out.LANDED, 20, H(out));
  });
});

describe("548r11 B: fallback-measured clock skew never shifts the primary's block-age test", () => {
  for (const age of [45, 56] as const) {
    it(`b_two_liars_set_skew_at_startup_primary_block_${age}s_old: primary lands as often as with no failover`, async () => {
      const honest = new Set([P]);
      const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 2.5, bhLag: 0, blockAgeSec: -1 };
      const { f, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: age }, [F1]: { ...L }, [F2]: { ...L } }, [P, F1, F2], { primaryRetryMs: 1_000 });
      const out: Record<string, number> = {};
      await runGap(f, tick, 1_800, 0, honest, out);
      const nf = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: age } }, [P], { primaryRetryMs: 1_000 });
      const nout: Record<string, number> = {};
      await runGap(nf.f, nf.tick, 1_800, 0, honest, nout);
      console.log(`B ${tag} age=${age}`, H(out), "no-failover", H(nout));
      console.log("B logs", show(logs.filter((l) => /clock vs chain|#0.*stale: block time/.test(l)).slice(0, 2)));
      assert.equal(nout.LANDED, 180, "setup: no-failover must land every push");
      assert.equal(out.LANDED ?? 0, nout.LANDED ?? 0, "liar-set skew demoted the primary vs no-failover");
    });
  }
  it("b_liars_push_skew_past_the_allowance_blockTimeDisabled_does_not_demote_primary", async () => {
    // skew -100 s from the liars > allowance: block-time checks are disabled (unknown) for everyone; the primary is trusted as with no failover
    const honest = new Set([P]);
    const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 2.5, bhLag: 0, blockAgeSec: -100 };
    const { f, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: 56 }, [F1]: { ...L }, [F2]: { ...L } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    const out: Record<string, number> = {};
    await runGap(f, tick, 600, 0, honest, out);
    console.log("B-disabled logs", show(logs.filter((l) => /clock vs chain|DISABLED/.test(l)).slice(0, 2)));
    assert.equal(out.LANDED, 60, H(out));
  });
  it("b_honest_primary_measures_its_own_skew: with honest peers a 56 s block still lands and skew is measured from #0", async () => {
    const honest = new Set([P]);
    const { f, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: 8 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    const out: Record<string, number> = {};
    await runGap(f, tick, 600, 0, honest, out);
    assert.equal(out.LANDED, 60, H(out));
    assert.ok(logs.some((l) => /keeper clock vs chain/.test(l)), "skew was measured");
  });
});

describe("548r11 failover for fallbacks is unchanged", () => {
  it("primary down: an honest fallback is served; a fallback with a 50 s old block is not", async () => {
    const a = mk({ [P]: { throwNet: true }, [F1]: { slotFn: head, bhLag: 0 } }, [P, F1], { primaryRetryMs: 1_000 });
    assert.equal(await call(a.f, "sendTransaction").then(who, () => "ERR"), `ok:${F1}`);
    const b = mk({ [P]: { throwNet: true }, [F1]: { slotFn: head, bhLag: 0, blockAgeSec: 50 } }, [P, F1], { primaryRetryMs: 1_000 });
    assert.equal(await call(b.f, "sendTransaction").then(who, () => "ERR"), "ERR");
  });
});
