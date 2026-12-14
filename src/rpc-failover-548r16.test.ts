import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { check, honest, runWorld, type Host, type World } from "./rpc-failover-548r15.harness.ts";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r16 (council keeper548-r15, A1): a fallback request that follows #0's own transient 429 is bounded by the moment #0's cooldown ends.
// D12 (timing): nothing a fallback does or takes may change when #0 is retried.
const world = (p0: Partial<Host>, fbs: Array<Partial<Host>>, over: Partial<World> = {}): World => ({
  seed: 7,
  segs: [{ at: 0, rate: 2.5 }],
  spacingMs: 30_000,
  steps: 3,
  p0: { ...honest(), ...p0 },
  fbs: fbs.map((f) => ({ ...honest(), ...f })),
  ...over,
});
const count = (xs: Array<{ landed: boolean; via: string }>, via?: string) => xs.filter((x) => x.landed && (via === undefined || x.via === via)).length;
/** A request that never completes is a failure of the test, not a hung test run. */
const guarded = async <T,>(p: Promise<T>, ms = 4_000): Promise<T | "HELD"> => {
  let timer: NodeJS.Timeout | undefined;
  const r = await Promise.race([p, new Promise<"HELD">((res) => (timer = setTimeout(() => res("HELD"), ms)))]);
  clearTimeout(timer);
  return r;
};

describe("548r16 A1: a fallback that never answers does not hold #0's retry after its 429", () => {
  it("a fallback send that never resolves: every push still lands via #0 (as with a lone #0), the request is not held", async () => {
    // #0 answers the first send of every step with a transient 429 (2 s cooldown) and lands the retry; the only fallback's send never answers.
    const w = world({ p429: 1, send429Second: 0 }, [{ pHang: 1, hangMs: Infinity, hangMethods: ["sendTransaction"] }]);
    const lone = await runWorld(w, false);
    assert.equal(count(lone, "#0"), w.steps, "setup: a lone #0 lands every push after waiting out its 429");
    const fo = await guarded(runWorld(w, true, undefined, lone.map((x) => x.starts)));
    assert.notEqual(fo, "HELD", "the request was held by a fallback send that never answers: #0 was never retried");
    if (fo === "HELD") return;
    console.log(`A1 never-resolving fallback send: lone landed ${count(lone)} (via #0 ${count(lone, "#0")}) | failover landed ${count(fo)} (via #0 ${count(fo, "#0")})`);
    assert.equal(count(fo, "#0"), w.steps, `failover lost ${w.steps - count(fo, "#0")} pushes that a lone #0 lands`);
  });
  for (const hangMs of [2_500, 3_000, 5_000]) {
    it(`a fallback send that hangs ${hangMs} ms (longer than #0's 2 s cooldown): #0 is retried when ITS cooldown ends, not when the fallback gives up`, async () => {
      const w = world({ p429: 1, send429Second: 0 }, [{ pHang: 1, hangMs, hangMethods: ["sendTransaction"] }]);
      const fo = await runWorld(w, true);
      const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
      const gaps = (xs: typeof fo) => xs.map((x) => x.p0Retry[3].map((r) => (r.nextAt === null ? null : r.nextAt - r.rlAt)));
      assert.deepEqual(gaps(lone), Array(w.steps).fill([2_000]), "setup: a lone #0 is retried 2 s after its 429");
      assert.deepEqual(gaps(fo), gaps(lone), "a fallback's send time moved #0's retry");
      const r = await check(w);
      assert.equal(r.diff, null, JSON.stringify(r.diff));
    });
  }
  it("two fallbacks, the first hangs past #0's cooldown: the second is not tried before #0's retry (the retry moment has passed)", async () => {
    const w = world({ p429: 1, send429Second: 0 }, [{ pHang: 1, hangMs: 5_000, hangMethods: ["sendTransaction"] }, {}]);
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    assert.deepEqual(fo.map((x) => x.p0Retry[3].map((r) => (r.nextAt === null ? null : r.nextAt - r.rlAt))), lone.map((x) => x.p0Retry[3].map((r) => (r.nextAt === null ? null : r.nextAt - r.rlAt))));
    assert.equal(count(fo, "#0"), w.steps);
  });
});

describe("548r16 (found by the retry-time property): a fallback that agrees with #0 does not give #0's own vet another request", () => {
  it("pinned world (property seed 20263692): #0 hangs 3 s on a fifth of its calls and 429s every send; a fallback agrees with its slot: #0's retry comes when a lone #0's does", async () => {
    // Before r16, #0's vet asked #0 for slot-20's block time a second time when a fallback agreed (measureSkew); the second request waited out #0's own
    // hang, so #0's retry after its 429 came 3 s later than a lone #0's. (A mutant that brings the second request back is in the planted set: MS.)
    const w: World = {
      seed: 20263692,
      segs: [{ at: 0, rate: 4.2 }, { at: 598000, rate: 5 }],
      spacingMs: 30_000,
      steps: 28,
      p0: { ...honest(), p429: 1, retryAfter: "2", pHang: 0.2, hangMs: 3_000 },
      fbs: [{ ...honest(), p429: 0.5 }],
    };
    const r = await check(w);
    assert.equal(r.invalid, false);
    assert.equal(r.diff, null, JSON.stringify(r.diff));
  });
});

// ── the production default (real timers, a real AbortSignal), no harness ────────────────────────────────────────────────
const P = "https://primary.example.com/";
const F = "https://fallback.example.com/";
const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
function mini(onFallbackKeeper: (init: RequestInit | undefined, method: string) => Promise<Response>) {
  const seen: Array<{ host: string; method: string; hasSignal: boolean; keeper: boolean }> = [];
  const p0Sends = { n: 0 };
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as { method: string };
    const m = body.method;
    const keeper = init?.headers === undefined;
    seen.push({ host: url === P ? "p" : "f", method: m, hasSignal: init?.signal !== undefined, keeper });
    if (m === "getGenesisHash") return rpc(GENESIS_HASH.devnet);
    if (m === "getSlot") return rpc(500_000_000);
    if (m === "getBlockTime") return rpc(Math.floor(Date.now() / 1000) - 8);
    if (m === "getRecentPerformanceSamples") return rpc([{ numSlots: 150, numTransactions: 1, samplePeriodSecs: 60, slot: 1 }]);
    if (url === P && (m === "sendTransaction" || m === "getSignatureStatuses")) {
      if (m === "sendTransaction" ? p0Sends.n++ === 0 : p0Sends.n++ === 0) return new Response("Too many requests for a specific RPC call", { status: 429, headers: { "retry-after": "1" } });
      return rpc("sig:p");
    }
    if (url === F && keeper) return onFallbackKeeper(init, m);
    return rpc("ok");
  };
  return { base, seen };
}
const send = (f: RpcFailover, method = "sendTransaction", init: RequestInit = {}) => f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }), ...init });
const neverUnlessAborted = (init: RequestInit | undefined) => new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));

describe("548r16 A1 (production defaults: real timers and AbortSignal)", () => {
  it("a fallback send that never answers is abandoned when #0's 1 s cooldown ends; #0's retry lands; the fallback takes no strike", async () => {
    const { base } = mini(neverUnlessAborted);
    const f = new RpcFailover({ cluster: "devnet", urls: [P, F], base, log: () => undefined, rateLimitJitterMs: 0 });
    await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [] }) }); // vet #0
    await f.fanoutEndpoints(); // vet + confirm the fallback
    const t0 = Date.now();
    const r = await guarded(send(f), 5_000);
    assert.notEqual(r, "HELD", "the send was held by a fallback that never answers");
    if (r === "HELD") return;
    const ms = Date.now() - t0;
    assert.equal(r.status, 200);
    assert.match(await r.text(), /sig:p/, "the push must land via #0's retry");
    assert.ok(ms >= 900 && ms < 2_500, `#0's retry should come when its 1 s cooldown ends (took ${ms} ms)`);
    const snap = f.snapshot();
    assert.equal(snap.endpoints[1].consecutiveFailures, 0, "abandoning a request at #0's deadline is not a strike against the fallback");
  });
  it("a fallback that answers the headers and then never sends the body does not hold #0's retry either", async () => {
    const { base } = mini(async () => new Response(new ReadableStream({ start: () => undefined }), { status: 200 })); // 200, body never arrives
    const f = new RpcFailover({ cluster: "devnet", urls: [P, F], base, log: () => undefined, rateLimitJitterMs: 0 });
    await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [] }) });
    await f.fanoutEndpoints();
    const r = await guarded(send(f), 5_000);
    assert.notEqual(r, "HELD", "the send was held by a fallback whose body never arrives");
    if (r !== "HELD") assert.match(await r.text(), /sig:p/);
  });
  it("a transport that ignores its abort signal still cannot hold the request past #0's retry moment", async () => {
    const { base } = mini(() => new Promise<Response>(() => undefined)); // never answers, never looks at the signal
    const f = new RpcFailover({ cluster: "devnet", urls: [P, F], base, log: () => undefined, rateLimitJitterMs: 0 });
    await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [] }) });
    await f.fanoutEndpoints();
    const r = await guarded(send(f), 5_000);
    assert.notEqual(r, "HELD", "the send was held by a transport that ignores its signal");
    if (r !== "HELD") assert.match(await r.text(), /sig:p/);
  });
  it("a confirmation poll is not bounded (it follows its pin; a slow fallback may serve it)", async () => {
    const sigs: boolean[] = [];
    const { base } = mini(async (init, m) => {
      if (m === "getSignatureStatuses") sigs.push(init?.signal !== undefined);
      return rpc({ value: [null] });
    });
    const f = new RpcFailover({ cluster: "devnet", urls: [P, F], base, log: () => undefined, rateLimitJitterMs: 0 });
    await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [] }) });
    await f.fanoutEndpoints();
    // r18: the poll is pinned to the fallback by a send the fallback took after #0's 429 (a poll that is NOT pinned to a fallback is bounded like
    // any read since r18: rpc-failover-548r18.test.ts, the last case).
    assert.equal((await send(f, "sendTransaction")).status, 200);
    const r = await send(f, "getSignatureStatuses");
    assert.equal(r.status, 200);
    assert.deepEqual(sigs, [false], "the fallback's poll must not carry a deadline signal");
  });
  it("a caller's own signal is kept: aborting it aborts the fallback request too", async () => {
    let seenSignal: AbortSignal | undefined;
    const { base } = mini((init) => {
      seenSignal = init?.signal ?? undefined;
      return neverUnlessAborted(init);
    });
    const f = new RpcFailover({ cluster: "devnet", urls: [P, F], base, log: () => undefined, rateLimitJitterMs: 0 });
    await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [] }) });
    await f.fanoutEndpoints();
    const caller = new AbortController();
    const p = guarded(send(f, "sendTransaction", { signal: caller.signal }), 5_000);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(seenSignal, "the fallback request carries a signal");
    assert.equal(seenSignal?.aborted, false);
    caller.abort();
    assert.equal(seenSignal?.aborted, true, "the caller's abort must reach the fallback request");
    await p;
  });
});
