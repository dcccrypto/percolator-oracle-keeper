import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";
import { check, honest, type World } from "./rpc-failover-548r15.harness.ts";
import { loadMutant } from "./rpc-failover-548r16.mutants.ts";

// 548r17 (council keeper548-r16, F1): a request that FINDS #0 cooling down from a transient 429 that ANOTHER request took waits for #0's cooldown
// exactly as the request that got the 429 does (D12 timing): a fallback it tries meanwhile is abandoned when #0's cooldown ends, so a fallback
// that never answers cannot hold it while a lone #0 serves it. (r16 bounded only the request that got the 429 itself, `p0Rl.res !== null`.)
// Production defaults, real timers and AbortSignal, no harness: the 429's retry-after is 1 s (cooldown 1 s, within rateLimitWaitMaxMs 3 s).
const P = "https://primary.example.com/";
const F = "https://fallback.example.com/";
const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
type Fb = "never" | "never-ignores-signal" | "never-send" | "answers";
function mk(urls: string[], fb: Fb, retryAfter = "1") {
  let p0Balances = 0;
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const m = (JSON.parse(String(init?.body)) as { method: string }).method;
    const keeper = init?.headers === undefined; // the failover's own probes carry headers; the keeper's requests do not
    if (m === "getGenesisHash") return rpc(GENESIS_HASH.devnet);
    if (m === "getSlot") return rpc(500_000_000);
    if (m === "getBlockTime") return rpc(Math.floor(Date.now() / 1000) - 8);
    if (m === "getRecentPerformanceSamples") return rpc([{ numSlots: 150, numTransactions: 1, samplePeriodSecs: 60, slot: 1 }]);
    if (url === P && keeper && m === "getBalance" && ++p0Balances === 2) {
      return new Response("Too many requests for a specific RPC call", { status: 429, headers: { "retry-after": retryAfter } });
    }
    if (url === P && m === "sendTransaction") return rpc("sig:p");
    if (url === F && keeper) {
      if (fb === "never-send" && m !== "sendTransaction") return rpc("bal:f"); // answers reads, never answers a send
      if (fb === "never" || fb === "never-send") return new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
      if (fb === "never-ignores-signal") return new Promise<Response>(() => undefined);
      return rpc(m === "sendTransaction" ? "sig:f" : "bal:f");
    }
    return rpc(m === "getBalance" ? "bal:p" : "ok");
  };
  // A few ms of wait jitter (the default has more): with none, a wait timer that fires 1 ms before #0's cooldown ends makes the retry find #0 still
  // cooling down, in a lone #0 as well (seen in 1 of 4 runs of a lone #0), which is a timer edge unrelated to what is tested here.
  return new RpcFailover({ cluster: "devnet", urls, base, log: () => undefined, rateLimitJitterMs: 25 });
}
const call = (f: RpcFailover, method: string) => f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: ["x"] }) });
const guarded = async <T,>(p: Promise<T>, ms: number): Promise<T | "HELD"> => {
  let t: NodeJS.Timeout | undefined;
  const r = await Promise.race([p, new Promise<"HELD">((res) => (t = setTimeout(() => res("HELD"), ms)))]);
  clearTimeout(t);
  return r;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Timed outcome of a request: status, body and how long it took. */
const timed = (p: Promise<Response>) => {
  const t0 = Date.now();
  return p.then(async (r) => ({ status: r.status, body: await r.text(), ms: Date.now() - t0 }));
};

/** A takes #0's 429 (cooldown 1 s) and waits it out; 100 ms later B (a concurrent request: the keeper's reads run concurrently) FINDS #0 cooling down. */
async function concurrent(urls: string[], fb: Fb, bMethod: string) {
  const f = mk(urls, fb);
  await call(f, "getBalance"); // vet #0 (its first balance read)
  if (urls.length > 1) await f.fanoutEndpoints(); // vet + confirm the fallback
  const A = timed(call(f, "getBalance")); // #0's second balance read answers 429
  await sleep(100);
  const B = timed(call(f, bMethod));
  const [a, b] = await Promise.all([guarded(A, 8_000), guarded(B, 8_000)]);
  return { f, a, b };
}

describe("548r17 F1: a request that finds #0 cooling down is bounded by #0's cooldown end like the one that got the 429", () => {
  for (const method of ["getBalance", "sendTransaction"]) {
    for (const fb of ["never", "never-ignores-signal"] as const) {
      it(`concurrent ${method}, fallback ${fb}: served by #0's retry when its 1 s cooldown ends, as with a lone #0; the fallback takes no strike`, async () => {
        const lone = await concurrent([P], "answers", method);
        assert.notEqual(lone.b, "HELD");
        if (lone.b === "HELD" || lone.a === "HELD") return;
        assert.equal(lone.b.status, 200, "setup: a lone #0 serves the request that found it cooling");
        assert.ok(lone.b.ms >= 800 && lone.b.ms < 2_500, `setup: a lone #0 serves it when its cooldown ends (${lone.b.ms} ms)`);
        const fo = await concurrent([P, F], fb, method);
        assert.notEqual(fo.a, "HELD", "the request that took #0's 429 was held");
        assert.notEqual(fo.b, "HELD", "the request that found #0 cooling was held by a fallback that never answers: #0 was never retried");
        if (fo.a === "HELD" || fo.b === "HELD") return;
        assert.equal(fo.b.status, 200);
        assert.ok(fo.b.ms >= 800 && fo.b.ms < 2_500, `B should be served when #0's cooldown ends, like a lone #0 (took ${fo.b.ms} ms, lone ${lone.b.ms} ms)`);
        assert.equal(fo.f.snapshot().endpoints[1].consecutiveFailures, 0, "abandoning a request at #0's deadline is not a strike against the fallback");
      });
    }
  }
  it("a push that finds #0 cooling from an earlier read's 429 (attacker PoC): a fallback that never answers sends does not hold it", async () => {
    const run = async (urls: string[]) => {
      const f = mk(urls, "never-send", "4"); // cooldown 4 s: not waited for by the read that took it (> rateLimitWaitMaxMs 3 s)
      await call(f, "getBalance");
      if (urls.length > 1) await f.fanoutEndpoints();
      const r1 = await call(f, "getBalance");
      if (urls.length === 1) assert.equal(r1.status, 429, "setup: a lone #0's read gets the 429 (with a fallback the read is served by it)");
      await sleep(1_500); // the next keeper cycle: the push finds #0 still cooling 2.5 s (<= 3 s: waited for)
      return { f, r: await guarded(timed(call(f, "sendTransaction")), 7_000) };
    };
    const lone = await run([P]);
    assert.notEqual(lone.r, "HELD");
    if (lone.r === "HELD") return;
    assert.match(lone.r.body, /sig:p/, "setup: a lone #0 lands the push after waiting out its cooldown");
    const fo = await run([P, F]);
    assert.notEqual(fo.r, "HELD", "the push was held by a never-answering fallback; #0 never retried (a lone #0 lands it)");
    if (fo.r === "HELD") return;
    assert.match(fo.r.body, /sig:p/);
    assert.ok(fo.r.ms >= 2_000 && fo.r.ms < 3_500, `the push should land when #0's cooldown ends (took ${fo.r.ms} ms, lone ${lone.r.ms} ms)`);
  });
  it("a fallback that answers at once still serves the request that found #0 cooling (not delayed to #0's cooldown end)", async () => {
    const { b } = await concurrent([P, F], "answers", "getBalance");
    assert.notEqual(b, "HELD");
    if (b === "HELD") return;
    assert.equal(b.status, 200);
    assert.match(b.body, /bal:f/, "served by the fallback");
    assert.ok(b.ms < 500, `took ${b.ms} ms`);
  });
});

// ── F3 (council keeper548-r16): P4 covers a call that FINDS #0 cooling down, and the property kills plant N1 ─────────────────────────────────
describe("548r17 F3: the retry-time property (P4) covers found-cooling retries", () => {
  // #0 rate-limits every send and its retry (cooldown 2 s), so each push ends with #0 cooling and nothing rescued it; the keeper's next request in the
  // cycle FINDS #0 cooling. The fallback rate-limits half its calls with a 5 s cooldown (longer than #0's).
  const pinned: World = { seed: 17, segs: [{ at: 0, rate: 2.5 }], spacingMs: 30_000, steps: 3, p0: { ...honest(), p429: 1, send429Second: 1, retryAfter: "2" }, fbs: [{ ...honest(), p429: 0.5, retryAfter: "5" }], followUp: true };
  it("pinned world: the real failover holds P4 on the found-cooling call, and the check looked at it (not vacuous)", async () => {
    const r = await check(pinned);
    assert.equal(r.invalid, false);
    assert.equal(r.diff, null, JSON.stringify(r.diff));
    assert.ok(r.stats.p4Found >= 1, `no found-cooling pair was compared (${r.stats.p4Found})`);
  });
  it("pinned world: plant N1 (the found-cooling wait is stretched by a fallback's longer cooldown) is killed by P4", async () => {
    const N1 = await loadMutant("N1-found-cooling-wait-stretched-by-fallback-cooldown");
    const r = await check(pinned, N1);
    assert.equal(r.diff?.kind, "P4", `the property did not notice N1: ${JSON.stringify(r.diff)}`);
    assert.match(r.diff?.lone ?? "", /found #0 cooling/);
  });
});
