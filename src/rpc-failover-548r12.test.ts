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

// 548r12 (keeper548-r11 findings F1 and F2). Helpers copied from the 548r11 test and the r11 attacker PoC.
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
const tag = "548r12";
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
// Same as stallRun but the keeper's next call after strike 1 comes 19 s later (sparse calls): #0's last good slot is ~38.9 s old at the blockhash.
async function stallRun2(f: RpcFailover, net: ReturnType<typeof makeNet>, tick: (ms: number) => void, honest: Set<string>, out: Record<string, number>) {
  for (let k = 0; k < 20; k++) {
    tick(10_000); await cycleGap(f, tick, 0, honest, {});
    net.hosts[P].slotProbeFailures = 2;
    tick(10_000); await call(f).catch(() => undefined);
    tick(19_000); await call(f).catch(() => undefined);
    tick(9_900);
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


// ── F1 (r11 attacker PoC1): #0's own chain-speed report must refresh on #0's own clock ──────────────────────────────
// Two colluding fallbacks above the ceiling force measureRate on every vet of theirs, which resets the shared rateAt, so
// #0's ownRate used to stay frozen at its first value. The chain then slows (2.5 -> slowRate for > rateRefreshMs) and #0's own
// slot (projected with the stale, fast ownRate) is over-projected: its fresh blockhash is judged stale.
type Who = "liars" | "honest" | "none";
async function f1Scenario(withFallbacks: Who, slowRate: number, ageSec: number) {
  const honest = new Set([P]);
  let switchAt: number | null = null;
  let slow = false;
  const chain = (ms: number) => {
    if (!slow) return head(ms);
    if (switchAt === null) switchAt = ms;
    return head(switchAt) + Math.floor(((ms - switchAt) * slowRate) / 1000);
  };
  const urls = withFallbacks === "none" ? [P] : [P, F1, F2];
  const hosts: Record<string, Host> = { [P]: { slotFn: chain, bhLag: 0 } };
  if (withFallbacks !== "none") {
    hosts[F1] = { slotFn: chain };
    hosts[F2] = { slotFn: chain };
  }
  const { f, net, tick } = mk(hosts, urls, { primaryRetryMs: 1_000 });
  await call(f);
  await runGap(f, tick, 60, 0, honest, {}); // #0 reports 2.5 slots/s while everything is honest
  if (withFallbacks === "liars") {
    const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 2.5, bhLag: 0 };
    net.hosts[F1] = { ...L };
    net.hosts[F2] = { ...L };
  }
  slow = true; // degraded cluster: the honest chain (and #0's own samples) now run at slowRate; the slot-20 block is older
  net.hosts[P].rate = slowRate;
  net.hosts[P].blockAgeSec = ageSec;
  if (withFallbacks === "honest") {
    for (const u of [F1, F2]) {
      net.hosts[u].rate = slowRate;
      net.hosts[u].blockAgeSec = ageSec;
    }
  }
  await runGap(f, tick, 900, 0, honest, {}); // 15 min of normal cycles: longer than rateRefreshMs (600 s)
  const out: Record<string, number> = {};
  await stallRun2(f, net, tick, honest, out);
  const own0 = (f as unknown as { eps: Array<{ ownRate: number | null }> }).eps[0].ownRate;
  return { out, own0 };
}

describe("548r12 F1: colluding fallbacks cannot freeze the primary's own rate refresh (D12 timing)", () => {
  for (const [slowRate, age] of [[0.3, 60], [0.5, 40]] as const) {
    it(`f1_liars_force_measureRate_chain_slows_2.5_to_${slowRate}_primary_lands_as_often_as_no_failover`, async () => {
      const nf = await f1Scenario("none", slowRate, age);
      const li = await f1Scenario("liars", slowRate, age);
      console.log(`F1 ${tag} rate=${slowRate}`, H(li.out), "no-failover", H(nf.out), "own0", li.own0, nf.own0);
      assert.equal(nf.out.LANDED, 20, "setup: no-failover must land every push");
      assert.equal(li.out.LANDED ?? 0, nf.out.LANDED ?? 0, "failover with liars lands fewer pushes than no-failover (#0's rate refresh was delayed by fallbacks)");
      assert.ok(li.own0 !== null && Math.abs(li.own0 - slowRate) < 0.05, `#0's ownRate must follow #0's own samples (got ${li.own0}, want ~${slowRate})`);
    });
  }
  it("f1_honest_fallbacks_and_a_mild_slowdown_unchanged", async () => {
    const hon = await f1Scenario("honest", 1.0, 20);
    assert.equal(hon.out.LANDED, 20, H(hon.out));
  });
});

// ── F2: tests that pin each r11 hunk (mutants N1..N5 of the keeper548-r11 risk-prover) ─────────────────────────────
type Priv = {
  eps: Array<{ ownRate: number | null; ownRateAt: number | null }>;
  skewSec: number;
  skewFromPrimary: boolean;
  skewMeasured: boolean;
  blockTimeDisabled: boolean;
  primaryProjRate(): number;
};
const priv = (f: RpcFailover) => f as unknown as Priv;
const staleLogs = (logs: string[]) => logs.filter((l) => /#0.*stale: block time/.test(l)).map((l) => l.replaceAll(SECRET, "***"));
const clockLogs = (logs: string[]) => logs.filter((l) => /keeper clock vs chain/.test(l));

describe("548r12 F2 N1: #0's own rate is capped at the configured bound when it projects #0's slot", () => {
  it("n1_primary_reports_20_slots_per_s_with_bound_3_projection_stays_capped_and_primary_lands", async () => {
    const honest = new Set([P]);
    const cfg = { primaryRetryMs: 1_000, slotsPerSecond: 3 };
    const { f, net, tick } = mk({ [P]: { slotFn: head, bhLag: 0, rate: 20 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], cfg);
    await call(f);
    await runGap(f, tick, 60, 0, honest, {});
    assert.equal(priv(f).eps[0].ownRate, 20, "setup: #0 reported 20 slots/s");
    assert.equal(priv(f).primaryProjRate(), 3, "#0's projection speed must not exceed the configured bound");
    const out: Record<string, number> = {};
    await stallRun(f, net, tick, honest, out);
    const nf = mk({ [P]: { slotFn: head, bhLag: 0, rate: 20 } }, [P], cfg);
    await call(nf.f);
    await runGap(nf.f, nf.tick, 60, 0, honest, {});
    const nout: Record<string, number> = {};
    await stallRun(nf.f, nf.net, nf.tick, honest, nout);
    assert.equal(nout.LANDED, 20, "setup: no-failover must land every push");
    assert.equal(out.LANDED ?? 0, 20, H(out));
  });
});

describe("548r12 F2 N2/N5: the primary's block-age margin when ITS OWN clock skew was measured", () => {
  // maxAge(#0) = (maxSlotLag 50 + 20) / 2.5 + margin + 30 = 58 + margin. Margin 4 when the skew came from #0, 10 otherwise.
  // Keeper clock 2 s ahead of the chain (skewMs -2000): #0 measures skew +2 s from its own block time.
  const own = async (age: number) => {
    const honest = new Set([P]);
    const { f, net, tick, logs } = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: 8 }, [F1]: { slotFn: head, bhLag: 0 }, [F2]: { slotFn: head, bhLag: 0 } }, [P, F1, F2], { primaryRetryMs: 1_000 }, -2_000);
    await call(f);
    await runGap(f, tick, 60, 0, honest, {});
    assert.equal(priv(f).skewSec, 2, "setup: #0 measured a 2 s keeper clock error");
    net.hosts[P] = { slotFn: head, bhLag: 0, blockAgeSec: age };
    const out: Record<string, number> = {};
    await runGap(f, tick, 300, 0, honest, out);
    return { out, logs };
  };
  it("n2_n5_primary_with_own_skew_and_60s_old_block_lands_corrected_for_its_skew", async () => {
    const r = await own(60); // corrected age 60 <= 62
    assert.equal(r.out.LANDED, 30, H(r.out));
    assert.deepEqual(staleLogs(r.logs), []);
  });
  // (the 60 s test above no longer relies on a skew correction: #0's bound is the no-failover one, 68 s.)
  // 548r13 (keeper548-r12 N1, D12): fallback agreement turned on #0's skew measurement and so tightened #0's bound from 68 s to 62 s.
  // #0's bound is now always the no-failover one (68 s on the keeper's clock, which reads 2 s fast here), whatever the fallbacks say.
  it("n2_n5_primary_with_own_skew_and_65s_old_block_lands_exactly_as_with_no_failover_bound_68", async () => {
    const r = await own(65); // keeper-clock age 67 <= 68: passes, as with no failover (the old margin-4 bound 62 demoted it)
    const nf = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: 65 } }, [P], { primaryRetryMs: 1_000 }, -2_000);
    const nout: Record<string, number> = {};
    await call(nf.f).catch(() => undefined);
    await runGap(nf.f, nf.tick, 300, 0, new Set([P]), nout);
    assert.deepEqual(staleLogs(nf.logs), [], `setup: no failover lands a 67 s keeper-clock age: ${H(nout)}`);
    assert.deepEqual(staleLogs(r.logs), [], H(r.out));
    assert.equal(r.out.LANDED, 30, H(r.out));
  });
  it("n2_n5_primary_with_own_skew_and_67s_old_block_is_still_stale_at_the_no_failover_bound", async () => {
    const r = await own(67); // keeper-clock age 69 > 68: the stale check still bites, with and without fallbacks
    const nf = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: 67 } }, [P], { primaryRetryMs: 1_000 }, -2_000);
    const nout: Record<string, number> = {};
    await call(nf.f).catch(() => undefined);
    await runGap(nf.f, nf.tick, 300, 0, new Set([P]), nout);
    assert.ok(staleLogs(nf.logs).length > 0, `setup: no failover demotes a 69 s old block: ${H(nout)}`);
    assert.ok(staleLogs(r.logs).length > 0, `#0 must be demoted: ${H(r.out)}`);
    assert.ok((r.out.LANDED ?? 0) < 30, H(r.out));
  });
});

describe("548r12 F2 N3/N2: a skew measured from fallbacks is never subtracted from the primary's block age, margin stays 10", () => {
  // #0 is down at startup, two agreeing fallbacks measure skew -9 s (blockAge -1), then #0 recovers with a 66 s old block.
  // No failover: bound 68 -> lands. A subtracted -9 would make it 75 (> 68); a margin of 4 (bound 62) would reject 66.
  for (const liarAge of [-1] as const) {
    it(`n3_n2_primary_down_at_startup_liars_set_skew_then_primary_recovers_with_66s_block_lands_liarAge_${liarAge}`, async () => {
      const honest = new Set([P]);
      const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 2.5, bhLag: 0, blockAgeSec: liarAge };
      const { f, net, tick, logs } = mk({ [P]: { throwNet: true }, [F1]: { ...L }, [F2]: { ...L } }, [P, F1, F2], { primaryRetryMs: 1_000 });
      await runGap(f, tick, 60, 0, honest, {});
      assert.equal(priv(f).skewFromPrimary, false, "setup: skew measured from a fallback");
      assert.equal(priv(f).skewSec, -9, "setup: the liars measured -9 s");
      net.hosts[P] = { slotFn: head, bhLag: 0, blockAgeSec: 66 };
      const out: Record<string, number> = {};
      await runGap(f, tick, 600, 0, honest, out);
      const nf = mk({ [P]: { slotFn: head, bhLag: 0, blockAgeSec: 66 } }, [P], { primaryRetryMs: 1_000 });
      const nout: Record<string, number> = {};
      await runGap(nf.f, nf.tick, 600, 0, honest, nout);
      console.log(`N3 ${tag}`, H(out), "no-failover", H(nout), show(clockLogs(logs)));
      assert.equal(nout.LANDED, 60, "setup: no-failover lands every push (66 <= 68)");
      assert.deepEqual(staleLogs(logs), [], "#0 was demoted on a fallback-measured skew / the wrong margin");
      assert.ok((out.LANDED ?? 0) >= 55, `primary recovered but lands ${H(out)} of 60`);
    });
  }
  it("p_first_then_liars_with_skew_minus_100_cannot_disable_block_time_or_shift_the_primary", async () => {
    const honest = new Set([P]);
    const P0 = { slotFn: head, bhLag: 0, blockAgeSec: 8 };
    const { f, net, tick, logs } = mk({ [P]: { ...P0 }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await runGap(f, tick, 60, 0, honest, {});
    const L = { slotFn: (ms: number) => head(ms) + 1_000_000, rate: 2.5, bhLag: 0, blockAgeSec: -100 };
    net.hosts[F1] = { ...L };
    net.hosts[F2] = { ...L };
    net.hosts[P] = { ...P0, blockAgeSec: 56 };
    const out: Record<string, number> = {};
    await runGap(f, tick, 600, 0, honest, out);
    assert.equal(priv(f).blockTimeDisabled, false);
    assert.equal(out.LANDED, 60, H(out));
  });
});

describe("548r12 F2 N4: #0's own clock-skew measurement uses #0's own chain speed", () => {
  it("n4_slow_chain_primary_reports_0.5_fallbacks_say_2.5_skew_is_zero_not_32", async () => {
    const slowHead = (ms: number) => 500_000_000 + Math.floor(((ms - 1_000_000) * 0.5) / 1000);
    // 20 slots back at 0.5 slots/s is 40 s: every host's slot-20 block is 40 s old. #0 reports 0.5, the fallbacks 2.5 (they disagree).
    const { f, logs } = mk(
      { [P]: { slotFn: slowHead, rate: 0.5, bhLag: 0, blockAgeSec: 40 }, [F1]: { slotFn: slowHead, rate: 2.5, blockAgeSec: 40 }, [F2]: { slotFn: slowHead, rate: 2.5, blockAgeSec: 40 } },
      [P, F1, F2],
      { primaryRetryMs: 1_000 },
    );
    await call(f);
    assert.equal(priv(f).eps[0].ownRate, 0.5, "setup: #0's own report");
    assert.equal(priv(f).skewFromPrimary, true, "setup: skew measured from #0");
    assert.equal(priv(f).blockTimeDisabled, false, `skew measured against the fallbacks' speed: ${show(clockLogs(logs))}`);
    assert.equal(priv(f).skewSec, 0, show(clockLogs(logs)));
  });
});

describe("548r12 F1: #0's own rate refresh is rate-limited by #0's own attempts", () => {
  it("f1_failing_samples_call_on_the_primary_is_retried_once_per_rateRefreshMs_not_every_vet", async () => {
    const honest = new Set([P]);
    const noSamples = { method: "getRecentPerformanceSamples", status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }) };
    const { f, net, tick } = mk({ [P]: { slotFn: head, bhLag: 0, rejectMethod: noSamples }, [F1]: { slotFn: head }, [F2]: { slotFn: head } }, [P, F1, F2], { primaryRetryMs: 1_000 });
    await call(f);
    await runGap(f, tick, 1_300, 0, honest, {});
    const n = net.calls.filter((c) => c.url === P && c.method === "getRecentPerformanceSamples").length;
    assert.ok(n >= 1 && n <= 4, `#0 samples probes over 1300 s with rateRefreshMs 600 s: ${n}`);
    assert.equal(priv(f).eps[0].ownRate, null);
  });
});
