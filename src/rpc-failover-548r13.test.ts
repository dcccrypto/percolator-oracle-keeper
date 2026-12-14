import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r13 (keeper548-r12 N1-N4). Realistic chain model: ONE chain whose slot(t) is piecewise linear, getBlockTime(slot) is the
// wall time that slot was produced (so the block 20 slots back is 20/rate seconds old), and getRecentPerformanceSamples are
// the chain's real last five 60 s windows. Every endpoint is honest unless a host option says otherwise.
const T0 = 1_000_000;
type Seg = { at: number; rate: number }; // from wall ms `at` the chain runs at `rate` slots/s
function chain(segs: Seg[], slot0 = 500_000_000) {
  const slotAt = (ms: number) => {
    let s = slot0;
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i].at;
      const b = i + 1 < segs.length ? segs[i + 1].at : Infinity;
      if (ms <= a) break;
      s += ((Math.min(ms, b) - a) / 1000) * segs[i].rate;
    }
    return Math.floor(s);
  };
  const timeOf = (s: number, nowMs: number) => {
    let lo = T0 - 3_600_000;
    let hi = nowMs;
    for (let k = 0; k < 60; k++) {
      const m = (lo + hi) / 2;
      if (slotAt(m) >= s) hi = m;
      else lo = m;
    }
    return Math.floor(hi / 1000);
  };
  return { slotAt, timeOf };
}

interface H {
  dead?: boolean;
  noSamples?: boolean; // getRecentPerformanceSamples answers "method not found"
  ageExtraSec?: number; // this host's block times are this many seconds older than the chain's
  reportRate?: number; // getRecentPerformanceSamples reports this speed instead of the chain's
  slotFails?: number; // the next N getSlot calls fail like a probe timeout
}
function makeNet(hosts: Record<string, H>, c: ReturnType<typeof chain>, now: () => number) {
  const calls: Array<{ url: string; method: string }> = [];
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const h = hosts[url];
    const body = JSON.parse(String(init?.body)) as { method: string; params?: unknown[] };
    const method = body.method;
    calls.push({ url, method });
    if (!h || h.dead) throw new Error(`ECONNRESET ${url}`);
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
    if (method === "getSlot" && (h.slotFails ?? 0) > 0) {
      h.slotFails = (h.slotFails as number) - 1;
      throw new Error("This operation was aborted");
    }
    const t = now();
    if (method === "getGenesisHash") return ok(GENESIS_HASH.devnet);
    if (method === "getSlot") return ok(c.slotAt(t));
    if (method === "getBlockTime") return ok(c.timeOf(body.params?.[0] as number, t) - (h.ageExtraSec ?? 0));
    if (method === "getRecentPerformanceSamples") {
      if (h.noSamples) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }), { status: 200 });
      return ok(Array.from({ length: 5 }, (_, i) => ({ slot: c.slotAt(t - i * 60_000), numSlots: h.reportRate !== undefined ? Math.round(h.reportRate * 60) : c.slotAt(t - i * 60_000) - c.slotAt(t - (i + 1) * 60_000), numTransactions: 1, samplePeriodSecs: 60 })));
    }
    if (method === "getLatestBlockhash") {
      const slot = c.slotAt(t);
      return ok({ context: { slot }, value: { blockhash: `bh:${url}`, lastValidBlockHeight: slot + 150 } });
    }
    return ok(`ok:${url}`);
  };
  return { base, calls };
}

const P = "https://primary.example.com/";
const F1 = "https://fallback1.example.com/";
const F2 = "https://fallback2.example.com/";
function mk(hosts: Record<string, H>, segs: Seg[], urls: string[], extra: Record<string, unknown> = {}, skewMs = 0) {
  let t = T0;
  const c = chain(segs);
  const net = makeNet(hosts, c, () => t);
  const logs: string[] = [];
  const f = new RpcFailover({
    cluster: "devnet",
    urls,
    base: net.base,
    now: () => t - skewMs,
    log: (l) => logs.push(l),
    sleep: async (ms: number) => {
      t += ms;
    },
    rateLimitJitterMs: 0,
    ...extra,
  });
  return { f, net, logs, tick: (ms: number) => (t += ms) };
}
const call = (f: RpcFailover, method: string) => f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
// One keeper cycle: read, fan-out vet, blockhash, send. "via#0" = blockhash and send both served by #0, "other" = a fallback, LOST = an error.
async function cycle(f: RpcFailover, out: Record<string, number>) {
  await call(f, "getBalance").catch(() => undefined);
  await f.fanoutEndpoints().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1));
  const bh = await call(f, "getLatestBlockhash").then(async (r) => ((await r.json()) as { result: { value: { blockhash: string } } }).result.value.blockhash, () => "BHERR");
  const s = await call(f, "sendTransaction").then(async (r) => ((await r.json()) as { result: string }).result, () => "ERR");
  const k = bh === "BHERR" || s === "ERR" ? "LOST" : bh === `bh:${P}` && s === `ok:${P}` ? "via#0" : "other";
  out[k] = (out[k] ?? 0) + 1;
}
const staleDemotions = (logs: string[]) => logs.filter((l) => /endpoint #0 .*DOWN \(stale/.test(l)).length;
const show = (x: unknown) => JSON.stringify(x);
type Priv = { eps: Array<{ ownRate: number | null; ownRateAt: number | null }>; primaryProjRate(): number };
const priv = (f: RpcFailover) => f as unknown as Priv;

// ── N1: a fallback that agrees with #0's slot must never tighten #0's block-age bound (D12) ──────────────────────────────
// The chain really slows from 2.5 to `rate` slots/s and every endpoint is honest. The block 20 slots back is 20/rate s old
// (66.7 s at 0.3), which the no-failover bound (68 s) accepts. With failover the primary's bound used to drop to 62 s.
// r14 F3: the keeper's cycle runs at some phase against the chain's block grid and lone #0 itself loses a few pushes near the bound at some phases,
// so every comparison is failover == no failover at EVERY phase (PHASES), never a fixed number at one phase.
const PHASES = [0, 2_000, 4_000, 6_000, 8_000];
async function slowdown(rate: number, urls: string[], hosts: Record<string, H>, phaseMs = 0) {
  const { f, logs, tick } = mk(hosts, [{ at: 0, rate: 2.5 }, { at: T0 + 900_000, rate }], urls);
  tick(phaseMs);
  for (let i = 0; i < 90; i++) {
    await cycle(f, {});
    tick(10_000);
  } // 15 min warm-up at 2.5
  const out: Record<string, number> = {};
  for (let i = 0; i < 180; i++) {
    await cycle(f, out);
    tick(10_000);
  } // 30 min slow
  return { out, stale: staleDemotions(logs), logs };
}

describe("548r13 N1: genuine chain slowdown, all endpoints honest: failover lands as often as no failover", () => {
  for (const rate of [1.0, 0.5, 0.4, 0.35, 0.3]) {
    it(`chain 2.5 -> ${rate} slots/s for 30 min: an honest agreeing fallback lands exactly what no failover lands, at every phase`, async () => {
      for (const ph of PHASES) {
        const nf = await slowdown(rate, [P], { [P]: {} }, ph);
        const fo = await slowdown(rate, [P, F1], { [P]: {}, [F1]: {} }, ph);
        console.log(`N1 rate=${rate} phase=${ph} no-failover ${show(nf.out)} stale=${nf.stale} | failover(honest fb) ${show(fo.out)} stale=${fo.stale}`);
        if (ph === 0) assert.equal(nf.out["via#0"], 180, "setup: no failover lands every push at phase 0");
        assert.equal(fo.stale, nf.stale, `phase ${ph}: #0 demoted as stale ${fo.stale} times vs ${nf.stale} alone: ${fo.logs.filter((l) => /#0 .*DOWN/.test(l))[0]}`);
        // what #0 lands is the invariant; when #0 itself is judged stale the fallbacks legitimately serve the rest
        assert.equal(fo.out["via#0"] ?? 0, nf.out["via#0"] ?? 0, `phase ${ph}: failover ${show(fo.out)} vs no failover ${show(nf.out)}`);
      }
    });
  }
  it("chain 2.5 -> 0.3: two honest agreeing fallbacks land exactly as often as no failover and as a dead fallback, at every phase", async () => {
    for (const ph of PHASES) {
      const nf = await slowdown(0.3, [P], { [P]: {} }, ph);
      const two = await slowdown(0.3, [P, F1, F2], { [P]: {}, [F1]: {}, [F2]: {} }, ph);
      const dead = await slowdown(0.3, [P, F1], { [P]: {}, [F1]: { dead: true } }, ph);
      assert.equal(dead.out["via#0"] ?? 0, nf.out["via#0"] ?? 0, `phase ${ph}: a dead fallback changed what #0 lands ${show(dead.out)} vs ${show(nf.out)}`);
      assert.equal(two.out["via#0"] ?? 0, nf.out["via#0"] ?? 0, `phase ${ph}: two honest fallbacks ${show(two.out)} vs no failover ${show(nf.out)}`);
      assert.equal(two.stale, nf.stale, `phase ${ph}: two honest fallbacks changed #0's stale count`);
    }
  });
});

// The invariant behind N1 (D12), over slow chains, block ages around the bound and keeper clocks off the chain's: #0's stale verdict is the
// same alone, with one agreeing fallback and with two. Fallback agreement may neither tighten nor loosen it.
describe("548r13 N1: #0's stale verdict does not depend on agreeing fallbacks", () => {
  const run = async (rate: number, ageExtra: number, skewMs: number, urls: string[], phaseMs = 0) => {
    const hosts: Record<string, H> = { [P]: { ageExtraSec: ageExtra }, [F1]: {}, [F2]: {} };
    const { f, logs, tick } = mk(hosts, [{ at: 0, rate }], urls, {}, skewMs);
    tick(phaseMs);
    const out: Record<string, number> = {};
    for (let i = 0; i < 60; i++) {
      await cycle(f, out);
      tick(10_000);
    }
    return { out, stale: staleDemotions(logs) > 0 };
  };
  // Block 20 slots back is 20/rate s old (66.7 s at 0.3); ageExtra adds to that; no-failover bound = 58 + 10 = 68 s on the keeper's clock.
  for (const rate of [0.3, 0.35]) {
    for (const skewMs of [0, -4_000, 4_000]) {
      for (const ageExtra of [-4, -2, 0, 1]) {
        it(`chain ${rate}/s, block ${(20 / rate + ageExtra).toFixed(1)}s old, keeper clock ${-skewMs / 1000}s ahead: #0 stale verdict is the same alone, with 1 and with 2 agreeing fallbacks`, async () => {
          for (const ph of [0, 5_000]) {
            const alone = await run(rate, ageExtra, skewMs, [P], ph);
            const one = await run(rate, ageExtra, skewMs, [P, F1], ph);
            const two = await run(rate, ageExtra, skewMs, [P, F1, F2], ph);
            console.log(`N1 rate=${rate} extra=${ageExtra} skew=${skewMs / 1000}s phase=${ph} alone stale=${alone.stale} one stale=${one.stale} two stale=${two.stale}`);
            assert.equal(one.stale, alone.stale, `phase ${ph}: one honest fallback changed #0's verdict (alone stale=${alone.stale}): ${show(one.out)}`);
            assert.equal(two.stale, alone.stale, `phase ${ph}: two honest fallbacks changed #0's verdict (alone stale=${alone.stale}): ${show(two.out)}`);
          }
        });
      }
    }
  }
});

// ── N2: no endpoint reports a chain speed: #0 must not ask for one on every vet ─────────────────────────────────────────
describe("548r13 N2: chain-speed samples call is rate-limited when nobody answers it", () => {
  it("every endpoint refuses getRecentPerformanceSamples: #0 asks at most once per rateRefreshMs, not once per vet (1 h, vet every 10 s)", async () => {
    const { f, net, tick } = mk({ [P]: { noSamples: true }, [F1]: { noSamples: true } }, [{ at: 0, rate: 2.5 }], [P, F1]);
    const out: Record<string, number> = {};
    for (let i = 0; i < 360; i++) {
      await cycle(f, out);
      tick(10_000);
    }
    const n0 = net.calls.filter((c) => c.url === P && c.method === "getRecentPerformanceSamples").length;
    const n1 = net.calls.filter((c) => c.url === F1 && c.method === "getRecentPerformanceSamples").length;
    console.log(`N2 samples calls in 1 h with no endpoint reporting: #0=${n0} fallback=${n1} landed=${show(out)}`);
    assert.ok(n0 >= 1, "setup: #0 is asked at least once");
    assert.ok(n0 <= 7, `#0 samples calls in 1 h: ${n0} (one per 600 s is 6)`);
    assert.ok(n1 <= 7, `fallback samples calls in 1 h: ${n1}`);
    assert.equal(out["via#0"], 360, "landings are unaffected");
    assert.equal(priv(f).eps[0].ownRate, null);
  });
});

// ── D12 (found while fixing N1): a fallback's bogus block time must not switch off #0's freshness test ───────────────────
// #0 is down at startup, two fallbacks agree and one of them (here both) measure the keeper's clock from their own block time. A block time
// 500 s old is a skew far over the allowance, which sets the global blockTimeDisabled. #0 then recovers with a stale block (88 s old, bound 68):
// with no failover it is demoted, so it must be demoted here too.
describe("548r13 D12: a fallback-measured clock skew over the allowance cannot disable #0's block-age test", () => {
  const run = async (urls: string[]) => {
    const hosts: Record<string, H> = { [P]: { dead: true }, [F1]: { ageExtraSec: 500 }, [F2]: { ageExtraSec: 500 } };
    const { f, logs, tick } = mk(hosts, [{ at: 0, rate: 2.5 }], urls);
    for (let i = 0; i < 6; i++) {
      await cycle(f, {});
      tick(10_000);
    } // #0 down: the fallbacks agree and measure the skew
    hosts[P] = { ageExtraSec: 80 };
    const out: Record<string, number> = {};
    for (let i = 0; i < 30; i++) {
      await cycle(f, out);
      tick(10_000);
    }
    return { out, stale: staleDemotions(logs), logs };
  };
  it("#0 recovers with a block 88 s old: demoted as stale with 2 lying fallbacks, as with no failover", async () => {
    const nf = await run([P]);
    const fo = await run([P, F1, F2]);
    console.log(`D12 disable no-failover ${show(nf.out)} stale=${nf.stale} | failover ${show(fo.out)} stale=${fo.stale} ${fo.logs.filter((l) => /clock/.test(l)).join(" | ")}`);
    assert.ok(nf.stale > 0, "setup: with no failover #0's 88 s old block is stale");
    assert.ok(fo.stale > 0, `#0's stale block was trusted after a fallback disabled block-time checks: ${show(fo.out)}`);
    assert.equal(fo.out["via#0"] ?? 0, 0, `#0 served pushes with a stale block: ${show(fo.out)}`);
  });
});

// ── N4: the cap on #0's own reported speed, pinned through behaviour ────────────────────────────────────────────────────
// #0 reports 20 slots/s (the configured bound is 3, the chain really runs 2.5). Its slot probe then stalls twice, so its last observation is
// ~34 s old when the blockhash is fetched. The blockhash (a fresh one from the real chain) is judged against #0's own slot projected from that
// observation: at the capped 3/s that is +102 slots (true +85, within maxSlotLag 50); at the reported 20/s it is +680 and a good blockhash looks stale.
describe("548r13 N4: #0's reported chain speed is capped at the configured bound when it projects #0's own slot", () => {
  const stalls = async (urls: string[], hosts: Record<string, H>) => {
    const { f, tick } = mk(hosts, [{ at: 0, rate: 2.5 }], urls, { primaryRetryMs: 1_000, slotsPerSecond: 3 });
    const out: Record<string, number> = {};
    for (let k = 0; k < 12; k++) {
      await cycle(f, {});
      tick(10_000);
      hosts[P].slotFails = 2;
      await call(f, "getBalance").catch(() => undefined); // strike 1 (probe stalled), keeps serving on the last check
      tick(15_000);
      await call(f, "getBalance").catch(() => undefined); // strike 2
      tick(9_000);
      const bh = await call(f, "getLatestBlockhash").then(async (r) => ((await r.json()) as { result?: { value: { blockhash: string } } }).result?.value.blockhash ?? "BHERR", () => "BHERR");
      const s = await call(f, "sendTransaction").then(async (r) => ((await r.json()) as { result: string }).result, () => "ERR");
      const key = bh === `bh:${P}` && s === `ok:${P}` ? "via#0" : bh === "BHERR" || s === "ERR" ? "LOST" : "other";
      out[key] = (out[key] ?? 0) + 1;
      hosts[P].slotFails = 0;
      tick(10_000);
    }
    return { out, f };
  };
  it("n4_primary_reports_20_per_s_bound_3_a_blockhash_after_a_probe_stall_is_still_accepted", async () => {
    const nf = await stalls([P], { [P]: { reportRate: 20 } });
    const fo = await stalls([P, F1, F2], { [P]: { reportRate: 20 }, [F1]: {}, [F2]: {} });
    console.log(`N4 no-failover ${show(nf.out)} failover ${show(fo.out)} own=${priv(fo.f).eps[0].ownRate}`);
    assert.equal(priv(fo.f).eps[0].ownRate, 20, "setup: #0 reported 20 slots/s");
    assert.equal(fo.out["via#0"], 12, `#0's blockhash was judged stale on an uncapped speed: ${show(fo.out)}`);
    assert.equal(nf.out["via#0"], 12, "no failover serves every push");
  });
});

// ── D12: the first vet (no floor yet) judges #0 by its own block time even when a fallback agrees with its slot ──────────
describe("548r13 D12: an agreeing fallback does not excuse a stale #0 on the first vet", () => {
  it("#0's block is 88 s old at startup (bound 68) and two fallbacks agree with its slot: #0 serves nothing, as with no failover", async () => {
    const run = async (urls: string[]) => {
      const { f, logs } = mk({ [P]: { ageExtraSec: 80 }, [F1]: {}, [F2]: {} }, [{ at: 0, rate: 2.5 }], urls);
      const out: Record<string, number> = {};
      await cycle(f, out); // the very first cycle: #0's first vet
      return { out, stale: staleDemotions(logs) };
    };
    const nf = await run([P]);
    const fo = await run([P, F1, F2]);
    console.log(`D12 first-vet no-failover ${show(nf.out)} stale=${nf.stale} | failover ${show(fo.out)} stale=${fo.stale}`);
    assert.equal(nf.stale, 1, "setup: with no failover #0's 88 s old block is stale on the first vet");
    assert.equal(fo.stale, 1, `#0 was trusted on its first vet: ${show(fo.out)}`);
    assert.equal(fo.out["via#0"] ?? 0, 0, `#0 served a push with a stale block: ${show(fo.out)}`);
  });
});
