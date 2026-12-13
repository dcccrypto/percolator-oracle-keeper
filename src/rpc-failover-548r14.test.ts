import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r14 (keeper548-r13 F1, F2, F4). D12: the primary (#0) is judged only by its own evidence; nothing a fallback reports or does
// (values OR timing) may change how #0 is judged, and #0's handling of its own 429 depends only on #0.
// The clock is virtual. A "hanging" host advances it by hangMs inside the call (then times out), which is how a slow fallback looks to
// the keeper: everything after the call happens `hangMs` later on the keeper's clock.
const T0 = 1_000_000;
type Seg = { at: number; rate: number };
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
  quotaSpent?: boolean; // every call: HTTP 429 "max usage reached"
  send429Every?: number; // every Nth sendTransaction answers a transient HTTP 429
  slotOffset?: number; // getSlot / blockhash context lie by this many slots
  ageExtraSec?: number;
  hangMs?: number; // matching calls hang this long (virtual), then time out
  hangMethods?: string[];
}
const P = "https://primary.example.com/";
const F1 = "https://fallback1.example.com/";
const F2 = "https://fallback2.example.com/";
function mk(hosts: Record<string, H>, segs: Seg[], urls: string[], extra: Record<string, unknown> = {}, skewMs = 0) {
  const clk = { t: T0 };
  const c = chain(segs);
  const sends: Record<string, number> = {};
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const h = hosts[url];
    const body = JSON.parse(String(init?.body)) as { method: string; params?: unknown[] };
    const m = body.method;
    if (!h || h.dead) throw new Error(`ECONNRESET ${url}`);
    if (h.hangMs && (!h.hangMethods || h.hangMethods.includes(m))) {
      clk.t += h.hangMs;
      throw new Error("This operation was aborted");
    }
    if (h.quotaSpent) return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32429, message: "max usage reached" } }), { status: 429 });
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
    const t = clk.t;
    const off = h.slotOffset ?? 0;
    if (m === "getGenesisHash") return ok(GENESIS_HASH.devnet);
    if (m === "getSlot") return ok(c.slotAt(t) + off);
    if (m === "getBlockTime") return ok(c.timeOf((body.params?.[0] as number) - off, t) - (h.ageExtraSec ?? 0));
    if (m === "getRecentPerformanceSamples") {
      return ok(Array.from({ length: 5 }, (_, i) => ({ slot: c.slotAt(t - i * 60_000), numSlots: c.slotAt(t - i * 60_000) - c.slotAt(t - (i + 1) * 60_000), numTransactions: 1, samplePeriodSecs: 60 })));
    }
    if (m === "getLatestBlockhash") {
      const s = c.slotAt(t) + off;
      return ok({ context: { slot: s }, value: { blockhash: `bh:${url}`, lastValidBlockHeight: s + 150 } });
    }
    if (m === "sendTransaction") {
      sends[url] = (sends[url] ?? 0) + 1;
      if (h.send429Every && sends[url] % h.send429Every === 0) return new Response("Too many requests for a specific RPC call", { status: 429 });
    }
    return ok(`ok:${url}`);
  };
  const logs: string[] = [];
  const f = new RpcFailover({
    cluster: "devnet",
    urls,
    base,
    now: () => clk.t - skewMs,
    log: (l) => logs.push(l),
    sleep: async (ms: number) => {
      clk.t += ms;
    },
    rateLimitJitterMs: 0,
    ...extra,
  });
  return { f, logs, tick: (ms: number) => (clk.t += ms), clock: () => clk.t };
}
const call = async (f: RpcFailover, method: string): Promise<unknown> => {
  try {
    const r = await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
    if (r.status !== 200) return `HTTP${r.status}`;
    return ((await r.json()) as { result?: unknown }).result ?? "NORESULT";
  } catch {
    return "ERR";
  }
};
// One keeper cycle: read, fan-out vet, blockhash, send. "via#0" = blockhash and send both served by #0, "other" = a fallback, LOST = an error.
async function cycle(f: RpcFailover, out: Record<string, number>) {
  await call(f, "getBalance");
  await f.fanoutEndpoints().catch(() => undefined);
  const bh = (await call(f, "getLatestBlockhash")) as { value?: { blockhash?: string } } | string;
  const bhs = typeof bh === "object" && bh?.value?.blockhash ? bh.value.blockhash : "BHERR";
  const s = await call(f, "sendTransaction");
  const k = bhs === "BHERR" || typeof s !== "string" || !s.startsWith("ok:") ? "LOST" : bhs === `bh:${P}` && s === `ok:${P}` ? "via#0" : "other";
  out[k] = (out[k] ?? 0) + 1;
}
const staleDemotions = (logs: string[]) => logs.filter((l) => /endpoint #0 .*DOWN \(stale/.test(l)).length;
const show = (x: unknown) => JSON.stringify(x);

// ── F1: a fallback that is SLOW must not age #0's block time (first vet, both branches) ─────────────────────────────────
// Chain 2.5 slots/s; #0's block 20 slots back is 8 s old plus ageExtra. The no-failover bound for #0 is 68 s. #0 at 66 s is fresh.
// A fallback whose probe takes `delay` ms makes #0's first vet finish `delay` later; #0's age must still be read when #0 answered.
describe("548r14 F1: #0's first-vet block age does not include a fallback's delay", () => {
  const firstVet = async (urls: string[], hosts: Record<string, H>) => {
    const { f, logs } = mk(hosts, [{ at: 0, rate: 2.5 }], urls);
    const out: Record<string, number> = {};
    await cycle(f, out); // the very first cycle: #0's first vet (no floor yet)
    return { out, stale: staleDemotions(logs), logs };
  };
  const cases: Array<[string, string[], (d: number) => Record<string, H>]> = [
    ["agree branch: honest F1 agrees, F2's getSlot hangs", [P, F1, F2], (d) => ({ [P]: { ageExtraSec: 58 }, [F1]: {}, [F2]: { hangMs: d, hangMethods: ["getSlot"] } })],
    ["no-agreement branch: the only fallback's getSlot hangs", [P, F1], (d) => ({ [P]: { ageExtraSec: 58 }, [F1]: { hangMs: d, hangMethods: ["getSlot"] } })],
    ["no-agreement branch: F2 lies far ahead and F1 hangs", [P, F1, F2], (d) => ({ [P]: { ageExtraSec: 58 }, [F1]: { hangMs: d, hangMethods: ["getSlot"] }, [F2]: { slotOffset: 5000 } })],
    ["genesis probe of a fallback hangs", [P, F1], (d) => ({ [P]: { ageExtraSec: 58 }, [F1]: { hangMs: d, hangMethods: ["getGenesisHash"] } })],
    ["every call of both fallbacks hangs", [P, F1, F2], (d) => ({ [P]: { ageExtraSec: 58 }, [F1]: { hangMs: d }, [F2]: { hangMs: d } })],
  ];
  for (const [name, urls, mkHosts] of cases) {
    for (const delay of [1_000, 3_000, 5_000]) {
      it(`${name}; delay ${delay} ms: #0 (66 s old, bound 68) is served exactly as with no failover`, async () => {
        const nf = await firstVet([P], { [P]: { ageExtraSec: 58 } });
        const fo = await firstVet(urls, mkHosts(delay));
        console.log(`F1 ${name} delay=${delay}: no-failover ${show(nf.out)} stale=${nf.stale} | failover ${show(fo.out)} stale=${fo.stale}`);
        assert.equal(nf.stale, 0, "setup: with no failover #0's 66 s old block is fresh");
        assert.equal(nf.out["via#0"], 1, "setup: with no failover #0 serves");
        assert.equal(fo.stale, 0, `a ${delay} ms fallback delay aged #0's block time: ${fo.logs.filter((l) => /#0 .*DOWN/.test(l))[0]}`);
        assert.equal(fo.out["via#0"], 1, `#0 was not served: ${show(fo.out)}`);
      });
    }
  }
  it("a stale #0 stays stale whatever the fallbacks do (a delay can only add age, never excuse it): 70 s old, bound 68", async () => {
    const nf = await firstVet([P], { [P]: { ageExtraSec: 62 } });
    const fo = await firstVet([P, F1, F2], { [P]: { ageExtraSec: 62 }, [F1]: {}, [F2]: { hangMs: 5_000, hangMethods: ["getSlot"] } });
    assert.ok(nf.stale >= 1, "setup");
    assert.ok(fo.stale >= 1, show(fo.out));
    assert.equal(fo.out["via#0"] ?? 0, 0, show(fo.out));
  });
});

// The attacker's realistic scenario (r13 verify-risk-hung3): a slow chain (0.30..0.31 slots/s, a block 20 slots back is 65-67 s old, bound 68) and
// [#0, honest F1, F2 whose getSlot hangs 5 s]. Run at every phase of the keeper's cycle against the chain's block grid. Lone #0 itself loses
// some pushes at some phases near the bound; that is the baseline. The invariants: where lone #0 lands everything, so does #0 with failover
// (a hanging fallback costs nothing), and a hanging fallback never costs #0 a push it would otherwise land. (Exact equality of the totals
// is not defined at the phases where #0 sits on the bound: its re-probe times then depend on how long each cycle takes.)
const PHASES = [0, 1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000, 9_000];
async function slow(rate: number, urls: string[], hosts: Record<string, H>, phaseMs: number, fromStartup: boolean) {
  const segs: Seg[] = fromStartup ? [{ at: 0, rate }] : [{ at: 0, rate: 2.5 }, { at: T0 + 300_000, rate }];
  const { f, logs, tick, clock } = mk(hosts, segs, urls);
  tick(phaseMs);
  // The keeper starts a cycle every 10 s of wall time, whatever the previous cycle took (a slow fallback makes a cycle LONGER, not the period
  // longer), so the phase of the cycle against the chain's block grid is the same with and without failover.
  const next = async (out: Record<string, number>) => {
    const t0 = clock();
    await cycle(f, out);
    tick(Math.max(0, 10_000 - (clock() - t0)));
  };
  const out: Record<string, number> = {};
  if (!fromStartup) for (let i = 0; i < 30; i++) await next({}); // 5 min warm-up at 2.5, then the chain slows
  for (let i = 0; i < 180; i++) await next(out);
  return { out, stale: staleDemotions(logs), logs };
}
describe("548r14 F1: slow chain, a hanging fallback never costs #0 a push, at every phase", () => {
  for (const fromStartup of [true, false]) {
    for (const rate of [0.3, 0.31, 0.32]) {
      it(`chain ${fromStartup ? "slow from startup" : "2.5 -> slow after 5 min"} at ${rate}/s, [#0, honest F1, F2 getSlot hangs 5 s] and [#0, F2 hangs]: all ${PHASES.length} phases`, async () => {
        const bad: string[] = [];
        for (const ph of PHASES) {
          const nf = await slow(rate, [P], { [P]: {} }, ph, fromStartup);
          const fo = await slow(rate, [P, F1, F2], { [P]: {}, [F1]: {}, [F2]: { hangMs: 5_000, hangMethods: ["getSlot"] } }, ph, fromStartup);
          const ho = await slow(rate, [P, F2], { [P]: {}, [F2]: { hangMs: 5_000, hangMethods: ["getSlot"] } }, ph, fromStartup);
          console.log(`F1 startup=${fromStartup} rate=${rate} phase=${ph}: no-failover ${show(nf.out)} stale=${nf.stale} | honest+hung ${show(fo.out)} stale=${fo.stale} | hung only ${show(ho.out)} stale=${ho.stale}`);
          for (const [name, r] of [["honest+hung", fo], ["hung only", ho]] as const) {
            const n = nf.out["via#0"] ?? 0;
            const v = r.out["via#0"] ?? 0;
            if (v < n) bad.push(`phase ${ph}: ${name} lands ${v} via #0, no failover lands ${n}: ${show(r.out)}`);
            if (n === 180 && (v !== 180 || r.stale !== 0)) bad.push(`phase ${ph}: ${name} ${show(r.out)} stale=${r.stale} but no failover lands all 180`);
          }
        }
        assert.deepEqual(bad, []);
      });
    }
  }
});

// ── F2: #0's transient-429 wait depends only on #0 ──────────────────────────────────────────────────────────────────────
// #0 answers every 4th send with a transient 429. With no failover the keeper waits out #0's cooldown and lands the send. A fallback that is down
// for any other reason (dead, quota spent, lying, hanging) must not cancel that wait.
describe("548r14 F2: a fallback that is down for a non-429 reason does not cancel #0's 429 wait", () => {
  const run = async (urls: string[], hosts: Record<string, H>) => {
    const { f, tick } = mk(hosts, [{ at: 0, rate: 2.5 }], urls);
    const out: Record<string, number> = {};
    for (let i = 0; i < 120; i++) {
      await cycle(f, out);
      tick(10_000);
    }
    return out;
  };
  const p = (): H => ({ send429Every: 4 });
  const fallbacks: Array<[string, H]> = [
    ["dead", { dead: true }],
    ["quota spent (HTTP 429 max usage)", { quotaSpent: true }],
    ["lying ahead by 5000 slots", { slotOffset: 5000 }],
    ["getSlot hangs 5 s", { hangMs: 5_000, hangMethods: ["getSlot"] }],
  ];
  for (const [name, h] of fallbacks) {
    it(`fallback ${name}: lands exactly what no failover lands`, async () => {
      const nf = await run([P], { [P]: p() });
      const fo = await run([P, F1], { [P]: p(), [F1]: { ...h } });
      console.log(`F2 ${name}: no-failover ${show(nf)} | failover ${show(fo)}`);
      assert.equal(nf["LOST"] ?? 0, 0, `setup: no failover waits out each 429 and loses nothing: ${show(nf)}`);
      assert.equal(fo["LOST"] ?? 0, 0, `a down fallback cancelled #0's 429 wait: ${show(fo)}`);
      assert.equal(fo["via#0"], nf["via#0"], `${show(fo)} vs ${show(nf)}`);
    });
  }
  it("two fallbacks, one dead and one quota-spent: still the no-failover result", async () => {
    const nf = await run([P], { [P]: p() });
    const fo = await run([P, F1, F2], { [P]: p(), [F1]: { dead: true }, [F2]: { quotaSpent: true } });
    assert.equal(fo["LOST"] ?? 0, 0, show(fo));
    assert.equal(fo["via#0"], nf["via#0"], `${show(fo)} vs ${show(nf)}`);
  });
});

// ── F4: #0's own block-age test is never switched off, not even by #0's own measured clock skew ───────────────────────
// The keeper's clock runs 30 s ahead of the chain. #0's blocks look 30 s older than they are (38 s, within the bound of 68), so #0 passes its
// first vet, and measureSkew (which an agreeing fallback triggers) reads a 30 s skew from #0, over the 10 s allowance. Later #0's node falls
// behind (its block time 50 s older: 88 s on the keeper's clock). With no failover #0 is demoted as stale; with failover it must be too.
describe("548r14 F4: a skew #0 itself measured over the allowance does not switch off #0's block-age test", () => {
  const run = async (urls: string[]) => {
    const hosts: Record<string, H> = { [P]: {}, [F1]: {}, [F2]: {} };
    const { f, logs, tick } = mk(hosts, [{ at: 0, rate: 2.5 }], urls, {}, -30_000);
    const before: Record<string, number> = {};
    for (let i = 0; i < 6; i++) {
      await cycle(f, before);
      tick(10_000);
    }
    hosts[P] = { ageExtraSec: 50 };
    const after: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      await cycle(f, after);
      tick(10_000);
    }
    return { before, after, stale: staleDemotions(logs), logs };
  };
  it("#0 serves while 38 s old; once 88 s old it is demoted and serves nothing, as with no failover", async () => {
    const nf = await run([P]);
    const fo = await run([P, F1, F2]);
    console.log(`F4 no-failover before ${show(nf.before)} after ${show(nf.after)} stale=${nf.stale} | failover before ${show(fo.before)} after ${show(fo.after)} stale=${fo.stale} ${fo.logs.filter((l) => /clock vs chain/.test(l)).join(" | ")}`);
    assert.equal(nf.before["via#0"], 6, "setup: #0 serves while its block is 38 s old");
    assert.equal(nf.after["via#0"] ?? 0, 0, "setup: with no failover a stale #0 serves nothing");
    assert.ok(fo.logs.some((l) => /keeper clock vs chain: (2[5-9]|3\d)\./.test(l)), `setup: #0 measured the 30 s skew: ${fo.logs.filter((l) => /clock/.test(l)).join(" | ")}`);
    assert.equal(fo.before["via#0"], 6, show(fo.before));
    assert.ok(fo.stale > 0, `#0's stale block was never judged stale after its own skew measurement: ${show(fo.after)}`);
    assert.equal(fo.after["via#0"] ?? 0, 0, `#0 served pushes with a block 88 s old: ${show(fo.after)}`);
  });
});
