import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r18 (council keeper548-r17b F5 + risk variants B/C + the unpinned confirmation poll): a fallback that `active` points at never stands in front
// of a #0 whose own state lets it serve. Production defaults, real timers, no harness; each case is run with a lone #0 and with one fallback, and
// the failover must serve the request no later than the lone #0 does (+ LATE_MS for real-timer noise). The first two are the r17b repros
// (evidence/builder-raw/F5-repro.mts and evidence/fresh/own429-active-fb.mts of council keeper548-r17b), unchanged in what they do.
const P = "https://primary.example.com/";
const F = "https://fallback.example.com/";
const LATE_MS = 300;
const HOLD_MS = 7_000;
const rpc = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
const tooMany = () => new Response("Too many requests for a specific RPC call", { status: 429, headers: { "retry-after": "2" } });
const never = () => new Promise<Response>(() => undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Ep = (url: string, m: string, keeper: boolean, init?: RequestInit) => Promise<Response> | Response | null;
function mk(urls: string[], ep: Ep) {
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const m = (JSON.parse(String(init?.body)) as { method: string }).method;
    const keeper = init?.headers === undefined; // the failover's own probes carry headers; the keeper's requests do not
    if (m === "getGenesisHash") return rpc(GENESIS_HASH.devnet);
    if (m === "getSlot") return rpc(500_000_000);
    if (m === "getBlockTime") return rpc(Math.floor(Date.now() / 1000) - 8);
    if (m === "getRecentPerformanceSamples") return rpc([{ numSlots: 150, numTransactions: 1, samplePeriodSecs: 60, slot: 1 }]);
    const r = await ep(url, m, keeper, init);
    return r ?? rpc(m === "sendTransaction" ? "sig" : m === "getSignatureStatuses" ? { context: { slot: 1 }, value: [null] } : "bal");
  };
  return new RpcFailover({ cluster: "devnet", urls, base, log: () => undefined, rateLimitJitterMs: 25 });
}
const call = (f: RpcFailover, method: string) => f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: ["x"] }) });
/** ms until the request is answered with HTTP 200, or Infinity when it is held past HOLD_MS (or fails). */
async function servedIn(p: Promise<Response>): Promise<number> {
  const t = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const r = await Promise.race([p.then((x) => (x.status === 200 ? Date.now() - t : Infinity), () => Infinity), new Promise<number>((res) => (timer = setTimeout(() => res(Infinity), HOLD_MS)))]);
  clearTimeout(timer);
  return r;
}

describe("548r18 an active fallback never stands in front of a usable #0 (D12 timing, real timers)", () => {
  it("r17b F5: a read that FINDS #0 cooling while `active` is a fallback is retried on #0 at the cooldown end, not held by that fallback", { timeout: 30_000 }, async () => {
    const run = async (urls: string[]) => {
      let fbReads = 0;
      let p0Sends = 0;
      const f = mk(urls, (url, m, keeper) => {
        if (url === P && m === "sendTransaction" && p0Sends++ === 0) return tooMany();
        if (url === F && keeper && m === "getBalance") {
          if (fbReads++ === 0) return sleep(1000).then(() => Promise.reject(new Error("ECONNRESET")));
          return never();
        }
        return null;
      });
      await call(f, "getBalance");
      if (urls.length > 1) await f.fanoutEndpoints();
      const send = call(f, "sendTransaction"); // #0 429 (2 s); with a fallback the fallback serves it and becomes active
      await sleep(100);
      const read = await servedIn(call(f, "getBalance")); // the keeper's concurrent read finds #0 cooling
      await send;
      return read;
    };
    const lone = await run([P]);
    const fo = await run([P, F]);
    assert.ok(Number.isFinite(lone), "a lone #0 serves the read");
    assert.ok(fo <= lone + LATE_MS, `failover read served after ${fo} ms, a lone #0 after ${lone} ms`);
  });

  it("r17b own-429 read: #0's OWN 429 to a read while `active` is a fallback is retried on #0 at the cooldown end", { timeout: 30_000 }, async () => {
    const run = async (urls: string[]) => {
      let fbReads = 0;
      let p0Sends = 0;
      let p0Reads = 0;
      let phase = 0;
      const f = mk(urls, (url, m, keeper) => {
        if (url === P && m === "sendTransaction" && p0Sends++ === 0) return tooMany();
        if (url === P && keeper && m === "getBalance" && phase === 1 && p0Reads++ === 0) return tooMany();
        if (url === F && keeper && m === "getBalance" && phase === 1) return fbReads++ === 0 ? Promise.reject(new Error("ECONNRESET")) : never();
        return null;
      });
      await call(f, "getBalance");
      if (urls.length > 1) await f.fanoutEndpoints();
      await call(f, "sendTransaction"); // #0 429 -> the fallback serves the send and becomes active (lone: waits 2 s, #0 serves)
      await sleep(2300); // #0's cooldown is over
      phase = 1;
      return servedIn(call(f, "getBalance"));
    };
    const lone = await run([P]);
    const fo = await run([P, F]);
    assert.ok(Number.isFinite(lone), "a lone #0 serves the read");
    assert.ok(fo <= lone + LATE_MS, `failover read served after ${fo} ms, a lone #0 after ${lone} ms`);
  });

  it("risk variants B/C: reads issued after #0's cooldown ended go to #0 first, not to the fallback that served during the cooldown", { timeout: 30_000 }, async () => {
    const run = async (urls: string[]) => {
      let p0Sends = 0;
      let fbAfter = 0;
      let phase = 0;
      const f = mk(urls, (url, m, keeper) => {
        if (url === P && m === "sendTransaction" && p0Sends++ === 0) return tooMany();
        if (url === F && keeper && phase === 1) {
          fbAfter++;
          return never(); // from now on the fallback never answers
        }
        return null;
      });
      await call(f, "getBalance");
      if (urls.length > 1) await f.fanoutEndpoints();
      await call(f, "sendTransaction"); // rescued by the fallback: `active` moves to it
      await sleep(2300); // #0's own cooldown (2 s) is over; #0 was vetted < slotCheckIntervalMs ago
      phase = 1;
      const b = await servedIn(call(f, "getBalance"));
      const c = await servedIn(call(f, "getBalance"));
      return { b, c, fbAfter };
    };
    const lone = await run([P]);
    const fo = await run([P, F]);
    assert.ok(Number.isFinite(lone.b) && Number.isFinite(lone.c), "a lone #0 serves both reads");
    assert.ok(fo.b <= lone.b + LATE_MS, `read B: failover ${fo.b} ms, lone ${lone.b} ms`);
    assert.ok(fo.c <= lone.c + LATE_MS, `read C: failover ${fo.c} ms, lone ${lone.c} ms`);
    assert.equal(fo.fbAfter, 0, "the fallback is not asked while #0 serves");
  });

  it("a confirmation poll that is not pinned to a fallback and finds #0 cooling is bounded at #0's cooldown end like any read", { timeout: 30_000 }, async () => {
    const run = async (urls: string[]) => {
      let p0Reads = 0;
      const f = mk(urls, (url, m, keeper, init) => {
        if (url === P && keeper && m === "getBalance" && ++p0Reads === 2) return tooMany();
        if (url === F && keeper && m === "getSignatureStatuses") return never();
        if (url === F && keeper && m === "getBalance") return new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
        return null;
      });
      await call(f, "getBalance");
      if (urls.length > 1) await f.fanoutEndpoints();
      await call(f, "sendTransaction"); // #0 takes the send: the poll is pinned to #0
      const a = call(f, "getBalance"); // #0's 429 (2 s)
      await sleep(100);
      const poll = await servedIn(call(f, "getSignatureStatuses")); // finds #0 cooling
      await a;
      return poll;
    };
    const lone = await run([P]);
    const fo = await run([P, F]);
    assert.ok(Number.isFinite(lone), "a lone #0 serves the poll");
    assert.ok(fo <= lone + LATE_MS, `failover poll served after ${fo} ms, a lone #0 after ${lone} ms`);
  });
});
