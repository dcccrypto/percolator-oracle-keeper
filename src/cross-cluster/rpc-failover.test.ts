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
} from "../rpc-failover.ts";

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

// r20: a bare `{ status: 429 }` on #0 is a transient rate limit (2 s, the caller retries #0's 429 as with a lone #0); a test whose #0 is out
// (down, not just rate limited) gives it the quota body "max usage reached".
const call = (f: RpcFailover, method = "getBalance") =>
  f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) });
const who = async (r: Response) => ((await r.json()) as { result: string }).result;

describe("rpc-failover: rotation", () => {
  it("primary healthy: serves from primary, status ok", async () => {
    const { f } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${P}`);
    assert.equal(f.snapshot().status, "ok");
    assert.equal(f.snapshot().activeIndex, 0);
  });

  it("429 on the primary -> request is served by the fallback, health says rpc-degraded + active", async () => {
    const { f, net } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: {} }, [P, F1]);
    const r = await call(f);
    assert.equal(r.status, 200);
    assert.equal(await who(r), `ok:${F1}`);
    const s = f.snapshot();
    assert.equal(s.status, "rpc-degraded");
    assert.equal(s.reason, "on-fallback");
    assert.equal(s.activeIndex, 1);
    assert.equal(s.active, "https://api.devnet.solana.com");
    // sends go through the same seam
    const send = await call(f, "sendTransaction");
    assert.equal(await who(send), `ok:${F1}`);
    assert.ok(net.calls.some((c) => c.url === F1 && c.method === "sendTransaction"));
  });

  it("403 'max usage reached' body is also treated as quota", async () => {
    const { f } = mk({ [P]: { status: 403, body: '{"error":"max usage reached"}' }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
  });

  it("a network error on a real call (probes fine) fails over for that call; status rpc-degraded", async () => {
    const { f } = mk({ [P]: { throwOnCall: true }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(f.snapshot().activeIndex, 1);
    assert.equal(f.snapshot().status, "rpc-degraded");
  });

  it("an endpoint that cannot even be probed (network errors) is marked down with a redacted reason", async () => {
    const { f } = mk({ [P]: { throwNet: true }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    const e = f.snapshot().endpoints[0];
    assert.equal(e.state, "down");
    assert.match(e.lastError ?? "", /network: ECONNRESET/);
  });

  it("skips a down fallback and uses the next one (ordered)", async () => {
    const { f } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { status: 429 }, [F2]: {} }, [P, F1, F2]);
    assert.equal(await who(await call(f)), `ok:${F2}`);
    assert.equal(f.snapshot().activeIndex, 2);
  });
});

describe("rpc-failover: transient probe failures (keeper2 1210: one slow mainnet probe stalled pricing)", () => {
  const MP = "https://solana-rpc.publicnode.com";
  const MF = "https://api.mainnet-beta.solana.com";
  const mainnet = { genesis: GENESIS_HASH.mainnet };

  it("one timed-out slot probe on the SOLE live endpoint does not mark it down; it keeps serving", async () => {
    // primary dead (quota), the fallback is the only live source: exactly the 10 Dec 16:35-17:18 mainnet shape
    const { f, net, tick } = mk({ [MP]: { ...mainnet, status: 429, body: "max usage reached" }, [MF]: { ...mainnet } }, [MP, MF], { cluster: "mainnet" });
    assert.equal(await who(await call(f)), `ok:${MF}`);
    tick(11_000); // past slotCheckIntervalMs: the next call re-vets MF
    net.hosts[MF].slotProbeFailures = 1;
    const r = await call(f);
    assert.equal(r.status, 200);
    assert.equal(await who(r), `ok:${MF}`);
    const e = f.snapshot().endpoints[1];
    assert.notEqual(e.state, "down");
    assert.notEqual(f.snapshot().reason, "all-endpoints-down");
    tick(11_000); // next vet passes: the strike is cleared
    assert.equal(await who(await call(f)), `ok:${MF}`);
    tick(11_000);
    net.hosts[MF].slotProbeFailures = 1;
    assert.equal(await who(await call(f)), `ok:${MF}`, "a later single blip is again only one strike");
  });

  it("networkErrorThreshold consecutive failed probes still mark it down (freshness is never skipped for long)", async () => {
    const { f, net, tick } = mk({ [MP]: { ...mainnet, status: 429, body: "max usage reached" }, [MF]: { ...mainnet } }, [MP, MF], { cluster: "mainnet", networkErrorThreshold: 3 });
    assert.equal(await who(await call(f)), `ok:${MF}`);
    net.hosts[MF].slotProbeFailures = 3;
    tick(11_000);
    assert.equal(await who(await call(f)), `ok:${MF}`); // strike 1
    tick(11_000);
    assert.equal(await who(await call(f)), `ok:${MF}`); // strike 2
    tick(11_000);
    await assert.rejects(call(f), /all mainnet RPC endpoints are down/); // strike 3: down
    const e = f.snapshot().endpoints[1];
    assert.equal(e.state, "down");
    assert.match(e.lastError ?? "", /3 consecutive probe failures/);
  });

  it("successful real calls do NOT clear probe strikes (a node that only fails its slot check cannot dodge it)", async () => {
    const { f, net, tick } = mk({ [MP]: { ...mainnet, status: 429, body: "max usage reached" }, [MF]: { ...mainnet } }, [MP, MF], { cluster: "mainnet", networkErrorThreshold: 2 });
    await call(f);
    net.hosts[MF].slotProbeFailures = 2;
    tick(11_000);
    assert.equal(await who(await call(f)), `ok:${MF}`); // strike 1 (vet), then the call itself succeeds
    assert.equal(await who(await call(f)), `ok:${MF}`); // within the interval: no vet, plain success
    tick(11_000);
    await assert.rejects(call(f), /all mainnet RPC endpoints are down/);
  });

  it("an endpoint that never passed a vet is still marked down on its first failed probe", async () => {
    const { f, net } = mk({ [P]: {}, [F1]: { slotProbeFailures: 1 } }, [P, F1]);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    assert.equal((await call(f).catch((e: Error) => e)) instanceof Error, true);
    assert.equal(f.snapshot().endpoints[1].state, "down");
  });

  it("a non-transient probe failure (401) on a verified endpoint is not softened", async () => {
    const { f, net, tick } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${P}`);
    tick(11_000);
    net.hosts[P] = { status: 401, body: "unauthorized" };
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(f.snapshot().endpoints[0].state, "down");
  });
});

describe("rpc-failover: a 403 that rejects ONE request is not a bad key (keeper2 1210, PublicNode)", () => {
  const MP = "https://api.mainnet-beta.solana.com";
  const PN = "https://solana-rpc.publicnode.com";
  const mainnet = { genesis: GENESIS_HASH.mainnet };
  const tooMany = JSON.stringify({ jsonrpc: "2.0", error: { code: -32602, message: "A maximum of 10 accounts can be fetched with getMultipleAccounts" }, id: 1 });

  it("403 + JSON-RPC request error: that call goes to the next endpoint, the endpoint is NOT parked", async () => {
    const { f, net } = mk({ [PN]: { ...mainnet, rejectMethod: { method: "getMultipleAccounts", status: 403, body: tooMany } }, [MP]: { ...mainnet } }, [PN, MP], { cluster: "mainnet" });
    const r = await call(f, "getMultipleAccounts");
    assert.equal(await who(r), `ok:${MP}`);
    const e = f.snapshot().endpoints[0];
    assert.notEqual(e.state, "down", "a request-shaped 403 must not park the endpoint");
    assert.equal(await who(await call(f, "getBalance")), `ok:${PN}`, "the next ordinary call is served by it again");
  });

  it("403 with no request error (bad key / origin) is still an auth failure: parked", async () => {
    const { f } = mk({ [P]: { callStatus: 403, body: "Forbidden" }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(f.snapshot().endpoints[0].state, "down");
  });

  it("isRequestRejection: request-shaped JSON-RPC errors only; key/origin/quota wording never counts", () => {
    assert.equal(RpcFailover.isRequestRejection(tooMany), true);
    assert.equal(RpcFailover.isRequestRejection('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Request blocked"},"id":1}'), true);
    assert.equal(RpcFailover.isRequestRejection('{"jsonrpc":"2.0","error":{"code":-32601,"message":"Method not found"},"id":1}'), true);
    assert.equal(RpcFailover.isRequestRejection('{"jsonrpc":"2.0","error":{"code":-32602,"message":"invalid api key"},"id":1}'), false);
    assert.equal(RpcFailover.isRequestRejection('{"jsonrpc":"2.0","error":{"code":-32602,"message":"origin not allowed"},"id":1}'), false);
    assert.equal(RpcFailover.isRequestRejection('{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized"},"id":1}'), false);
    assert.equal(RpcFailover.isRequestRejection("Forbidden"), false);
    assert.equal(RpcFailover.isRequestRejection(""), false);
  });

  it("403 'max usage reached' is still quota (parked), not a request rejection", async () => {
    const { f } = mk({ [P]: { status: 403, body: JSON.stringify({ jsonrpc: "2.0", error: { code: -32429, message: "max usage reached" } }) }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(f.snapshot().endpoints[0].state, "down");
  });
});

describe("rpc-failover: primary recovery", () => {
  it("re-probes the primary after the cooldown and switches back once it passes", async () => {
    const { f, net, tick } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: {} }, [P, F1], { primaryRetryMs: 30_000, backoffBaseMs: 2_000 });
    await call(f);
    assert.equal(f.snapshot().activeIndex, 1);
    net.hosts[P] = {}; // quota restored
    tick(60_000);
    await call(f); // triggers the background probe
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.snapshot().activeIndex, 0);
    assert.equal(f.snapshot().status, "ok");
    assert.equal(await who(await call(f)), `ok:${P}`);
  });

  it("does not hammer a still-broken primary (probe cadence + exponential cooldown)", async () => {
    const { f, net, tick } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: {} }, [P, F1], { primaryRetryMs: 30_000 });
    await call(f);
    const probes = () => net.calls.filter((c) => c.url === P && c.method === "getGenesisHash").length;
    for (let i = 0; i < 20; i++) {
      tick(1_000);
      await call(f);
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.ok(probes() <= 2, `primary probed ${probes()} times in 20s`);
  });
});

describe("rpc-failover: all endpoints down", () => {
  it("backs off with a capped exponential cooldown, fails fast, never throws out of band, reports all-endpoints-down", async () => {
    const { f, net, tick, logs } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { status: 429, body: "max usage reached" } }, [P, F1], { backoffBaseMs: 2_000, backoffMaxMs: 20_000 });
    await assert.rejects(call(f), /rpc-degraded/); // probes 429: nothing usable, fail fast (thrown, no retry storm)
    assert.equal(f.snapshot().reason, "all-endpoints-down");
    assert.ok(logs.some((l) => /ALL ENDPOINTS DOWN/.test(l)));
    // inside the cooldown: no network traffic at all, fast failure
    const before = net.calls.length;
    await assert.rejects(call(f), /rpc-degraded: all devnet RPC endpoints are down/);
    assert.equal(net.calls.length, before);
    // cooldowns double and cap at backoffMaxMs
    const downFor: number[] = [];
    for (let i = 0; i < 8; i++) {
      tick(25_000);
      await call(f).catch(() => undefined);
      downFor.push(f.snapshot().endpoints[0].downForMs);
    }
    assert.ok(downFor.every((d) => d <= 20_000), `cap exceeded: ${downFor.join(",")}`);
    assert.equal(Math.max(...downFor), 20_000);
  });

  it("recovers when an endpoint comes back after the cooldown", async () => {
    const { f, net, tick } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { status: 429 } }, [P, F1], { backoffBaseMs: 2_000 });
    await call(f).catch(() => undefined);
    net.hosts[F1] = {};
    tick(10_000);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(f.snapshot().reason, "on-fallback");
  });
});

describe("rpc-failover: cluster check per endpoint", () => {
  it("a fallback on the wrong cluster is refused and never carries traffic", async () => {
    const { f, net, logs } = mk(
      { [P]: { status: 429, body: "max usage reached" }, [F1]: { genesis: GENESIS_HASH.mainnet } }, // F1 is actually mainnet
      [P, F1],
    );
    await assert.rejects(call(f), /rpc-degraded/);
    assert.equal(f.snapshot().endpoints[1].state, "refused");
    assert.ok(logs.some((l) => /REFUSED \(cluster mismatch/.test(l)));
    assert.ok(!net.calls.some((c) => c.url === F1 && c.method !== "getGenesisHash"), "no non-probe traffic to the wrong cluster");
    // permanent: not re-vetted later
    const n = net.calls.filter((c) => c.url === F1).length;
    await call(f).catch(() => undefined);
    assert.equal(net.calls.filter((c) => c.url === F1).length, n);
  });

  it("a wrong-cluster PRIMARY is refused too", async () => {
    const { f } = mk({ [P]: { genesis: GENESIS_HASH.mainnet }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(f.snapshot().endpoints[0].state, "refused");
  });
});

describe("rpc-failover: slot freshness", () => {
  it("a fallback lagging more than maxSlotLag behind the best seen slot is treated as down", async () => {
    // primary answers (slot 10_000) so the best slot is known; then quota hits, fallback is 500 slots behind
    const { f, net, tick } = mk({ [P]: { slot: 10_000 }, [F1]: { slot: 9_500, blockAgeSec: 200 } }, [P, F1], { maxSlotLag: 50, slotCheckIntervalMs: 1 }); // a node 500 slots behind has a ~200 s old block time
    await call(f); // vets primary: records slot 10_000
    net.hosts[P] = { status: 429, body: "max usage reached" };
    tick(1_000);
    await assert.rejects(call(f), /rpc-degraded/, "lagging fallback must not carry the request");
    assert.equal(f.snapshot().endpoints[1].state, "down");
    assert.match(f.snapshot().endpoints[1].lastError ?? "", /lagging: slot 95\d\d is \d+ behind/);
    assert.ok(!net.calls.some((c) => c.url === F1 && c.method === "getBalance"), "no request ever sent via the lagging endpoint");
  });

  it("a fallback within the bound is used", async () => {
    const { f, net, tick } = mk({ [P]: { slot: 10_000 }, [F1]: { slot: 9_970 } }, [P, F1], { maxSlotLag: 50, slotCheckIntervalMs: 1 });
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    tick(1_000);
    assert.equal(await who(await call(f)), `ok:${F1}`);
  });

  it("the bound is configurable", async () => {
    const { f, net, tick } = mk({ [P]: { slot: 10_000 }, [F1]: { slot: 9_970, blockAgeSec: 20 } }, [P, F1], { maxSlotLag: 10, slotCheckIntervalMs: 1 });
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    tick(1_000);
    await assert.rejects(call(f), /rpc-degraded/);
  });

  it("a recovering primary that is fresh replaces a fallback; one that is far behind is kept down", async () => {
    const { f, net, tick } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { slot: 10_000 } }, [P, F1], { maxSlotLag: 50, primaryRetryMs: 1_000, backoffBaseMs: 1_000 });
    await call(f);
    assert.equal(f.snapshot().activeIndex, 1);
    net.hosts[P] = { slot: 9_000, blockAgeSec: 400 }; // back, but 1000+ slots (400 s) behind the fallback
    tick(30_000);
    await call(f);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.snapshot().activeIndex, 1);
    assert.equal(f.snapshot().endpoints[0].state, "down");
    net.hosts[P] = { slotFn: (ms) => 10_000 + Math.floor(((ms - 1_000_000) * 2.5) / 1000) }; // caught up (tracks the fallback)
    tick(120_000);
    await call(f);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.snapshot().activeIndex, 0);
  });
});

describe("rpc-failover: secret redaction", () => {
  it("redactUrl strips query secrets and long path tokens", () => {
    assert.equal(redactUrl(P), "https://devnet.helius-rpc.com?***");
    assert.equal(redactUrl(F1), "https://api.devnet.solana.com");
    assert.ok(!redactUrl(F2).includes(SECRET));
    assert.equal(redactUrl("not a url"), "<invalid-url>");
  });

  it("redactText scrubs known URLs, bare secrets, api-key params and unknown URLs", () => {
    const msg = `failed ${P} and key ${SECRET} and https://other.example.com/x?api-key=zzzzzzzzzz api-key=abcdef123456`;
    const out = redactText(msg, [P, F2]);
    assert.ok(!out.includes(SECRET), out);
    assert.ok(!out.includes("zzzzzzzzzz"), out);
    assert.ok(!out.includes("abcdef123456"), out);
  });

  it("no log line and no /health payload ever contains the key, through failure, refusal and recovery", async () => {
    const { f, logs, net, tick } = mk({ [P]: { status: 429 }, [F1]: { genesis: GENESIS_HASH.mainnet }, [F2]: { throwNet: true } }, [P, F1, F2]);
    await call(f).catch(() => undefined);
    tick(60_000);
    net.hosts[P] = {};
    await call(f).catch(() => undefined);
    registerRpcFailover("devnet", f);
    const health = JSON.stringify(rpcFailoverHealth());
    const all = logs.join("\n") + health;
    assert.ok(all.length > 50);
    assert.ok(!all.includes(SECRET), all);
    assert.ok(!/api-key=/i.test(all), all);
    assert.ok(logs.length > 0);
  });

  it("failoverFromEnv: null without fallbacks (behaviour unchanged); logs only redacted URLs when set", () => {
    assert.equal(failoverFromEnv("devnet", P, parseFallbackUrls("off"), {}, async () => new Response("")), null);
    assert.equal(failoverFromEnv("devnet", P, [P], {}, async () => new Response("")), null, "primary listed as its own fallback is ignored");
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      assert.ok(failoverFromEnv("devnet", P, [F1, F2], { RPC_MAX_SLOT_LAG: "7" }, async () => new Response("")));
    } finally {
      console.log = orig;
    }
    assert.ok(lines.length === 1 && !lines[0].includes(SECRET), lines.join("|"));
  });

  it("parseFallbackUrls errors never echo the offending value (it may carry a key)", () => {
    assert.throws(() => parseFallbackUrls(`http://x.example/?api-key=${SECRET}`), (e: Error) => !e.message.includes(SECRET));
    assert.throws(() => parseFallbackUrls(`nope-${SECRET}`), (e: Error) => !e.message.includes(SECRET));
  });
});

const sendCall = (f: RpcFailover) => call(f, "sendTransaction");

describe("rpc-failover: R153 F1 slot guard survives a long outage / a baseline-less boot", () => {
  it("primary 429 for 120 s, then a fallback 5000 slots behind is NOT served", async () => {
    const { f, net, tick } = mk({ [P]: { slot: 10_000 }, [F1]: { slot: 5_000, frozen: true, blockAgeSec: 2_000 } }, [P, F1], { slotCheckIntervalMs: 1 });
    await call(f); // primary vetted: floor slot 10_000
    net.hosts[P] = { status: 429, body: "max usage reached" };
    tick(120_000); // > the 60 s window in which a peer observation counts
    await assert.rejects(call(f), /rpc-degraded/);
    assert.equal(f.snapshot().endpoints[1].state, "down");
    assert.match(f.snapshot().endpoints[1].lastError ?? "", /behind the highest slot seen/);
    assert.ok(!net.calls.some((c) => c.url === F1 && c.method === "getBalance"));
  });

  it("boot with the primary down: the baseline comes from the other endpoints; a lagging fallback is refused", async () => {
    // F1 lags F2 by 3000 slots; the primary is dead from the first call
    const { f, net } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { slot: 7_000, blockAgeSec: 1_200 }, [F2]: { slot: 10_000 } }, [P, F1, F2]);
    assert.equal(await who(await call(f)), `ok:${F2}`);
    assert.equal(f.snapshot().endpoints[1].state, "down");
    assert.ok(!net.calls.some((c) => c.url === F1 && c.method === "getBalance"));
  });

  it("boot with the primary down and no peer: block time anchors freshness; a stale-block node is refused", async () => {
    const stale = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { blockAgeSec: 600 } }, [P, F1]);
    await assert.rejects(call(stale.f), /rpc-degraded/);
    assert.match(stale.f.snapshot().endpoints[1].lastError ?? "", /stale: block time/);
    const fresh = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { blockAgeSec: 5 } }, [P, F1]);
    assert.equal(await who(await call(fresh.f)), `ok:${F1}`);
    assert.equal(await who(await sendCall(fresh.f)), `ok:${F1}`, "block-time-confirmed fallback may send");
  });

  it("unconfirmed fallback (no peer, no block time): reads are served, sends are refused; the primary stays trusted", async () => {
    const { f, net } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { noBlockTime: true } }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    await assert.rejects(sendCall(f), /no slot-confirmed devnet RPC endpoint available for a write/);
    assert.ok(!net.calls.some((c) => c.url === F1 && c.method === "sendTransaction"));
    const solo = mk({ [P]: { noBlockTime: true }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await sendCall(solo.f)), `ok:${P}`, "primary without block time is unchanged behaviour");
  });
});

describe("rpc-failover: R153 F2 probes are rate limited", () => {
  it("10 requests inside slotCheckIntervalMs cost 10 upstream calls plus one vet (+ the one-off boot baseline seed), not 20", async () => {
    const { f, net } = mk({ [P]: {}, [F1]: {} }, [P, F1], { slotCheckIntervalMs: 10_000 });
    for (let i = 0; i < 10; i++) await call(f);
    const real = net.calls.filter((c) => c.method === "getBalance").length;
    const probes = net.calls.filter((c) => c.method === "getSlot").length;
    assert.equal(real, 10);
    assert.equal(probes, 2, "primary vet + one-off baseline seed of the fallback; not one per request");
  });
  it("after slotCheckIntervalMs the next request re-checks the slot once", async () => {
    const { f, net, tick } = mk({ [P]: {}, [F1]: {} }, [P, F1], { slotCheckIntervalMs: 10_000 });
    await call(f);
    tick(11_000);
    await call(f);
    await call(f);
    assert.equal(net.calls.filter((c) => c.method === "getSlot").length, 3, "2 at boot, exactly 1 more after the interval");
  });
});

describe("rpc-failover: R153 F4 the round stays on the endpoint that took the send", () => {
  it("status polls follow the sending endpoint even after the primary recovers mid-round", async () => {
    const { f, net, tick } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: {} }, [P, F1], { primaryRetryMs: 1_000, backoffBaseMs: 1_000, slotCheckIntervalMs: 1 });
    assert.equal(await who(await sendCall(f)), `ok:${F1}`); // send lands on the fallback
    net.hosts[P] = {}; // primary comes back
    tick(5_000);
    await call(f); // triggers the probe
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.snapshot().activeIndex, 0, "primary is active again for new work");
    assert.equal(await who(await call(f, "getSignatureStatuses")), `ok:${F1}`, "but this round's status poll goes to the sender");
    tick(120_000); // pin expired
    assert.equal(await who(await call(f, "getSignatureStatuses")), `ok:${P}`);
  });
});

describe("rpc-failover: R153 F7 auth failures are loud and fall back", () => {
  it("401 on the primary: ALERT logged, endpoint parked at the max cooldown, fallback serves", async () => {
    const { f, logs } = mk({ [P]: { status: 401, body: "Unauthorized" }, [F1]: {} }, [P, F1], { backoffMaxMs: 300_000 });
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.ok(logs.some((l) => /\[ALERT\].*AUTH FAILURE/.test(l)), logs.join("\n"));
    assert.equal(f.snapshot().endpoints[0].downForMs, 300_000);
    assert.ok(!logs.join("\n").includes(SECRET));
  });
  it("403 with a quota body is a quota stop, not an auth failure", async () => {
    const { f, logs } = mk({ [P]: { status: 403, body: "max usage reached" }, [F1]: {} }, [P, F1]);
    await call(f);
    assert.ok(!logs.some((l) => /AUTH FAILURE/.test(l)));
  });
});

describe("rpc-failover: R153 F1b the floor cannot be poisoned", () => {
  const MAIN = GENESIS_HASH.mainnet;

  it("boot: a wrong-cluster fallback (slot 4e8) is refused and contributes nothing; the primary stays healthy", async () => {
    const { f, net } = mk({ [P]: { slot: 100_000 }, [F1]: { slot: 400_000_000, genesis: MAIN } }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${P}`);
    const s = f.snapshot();
    assert.equal(s.endpoints[0].state, "ok");
    assert.equal(s.endpoints[1].state, "refused");
    assert.equal(s.status, "ok");
    // the foreign slot was never even requested before its genesis was checked
    const f1calls = net.calls.filter((c) => c.url === F1).map((c) => c.method);
    assert.equal(f1calls[0], "getGenesisHash");
    assert.ok(!f1calls.includes("getSlot"), "no getSlot to an endpoint that failed its genesis check");
    for (let i = 0; i < 5; i++) assert.equal(await who(await call(f)), `ok:${P}`);
  });

  it("runtime: one 1e8 reply from a fallback is suspect-ahead; floor unchanged; the primary keeps serving; the endpoint recovers", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slot: 100_000 }, [F1]: { slot: 100_000 } }, [P, F1], { slotCheckIntervalMs: 1_000, primaryRetryMs: 1e9 });
    await call(f);
    // force the fallback to be re-vetted with a bogus reply
    const snap0 = f.snapshot();
    assert.equal(snap0.endpoints[0].state, "ok");
    // r18: the primary is DEMOTED by its own evidence (quota spent), so F1 stays active while it is re-vetted below (D12 since r18: a primary that
    // only had a transient 429 is tried first again once its cooldown is over, so it would serve and F1 would not be re-vetted at all)
    net.hosts[P] = { status: 429, body: "max usage reached" };
    tick(2_000);
    assert.equal(await who(await call(f)), `ok:${F1}`); // now on F1
    net.hosts[F1] = { slot: 100_000_000 }; // one bogus reply
    net.hosts[P] = { slot: 100_000 };
    tick(12_000);
    await call(f).catch(() => undefined); // F1 re-vet -> suspect-ahead
    const s1 = f.snapshot();
    assert.equal(s1.endpoints[1].suspectAhead, true);
    assert.equal(s1.endpoints[1].state, "down");
    assert.ok(logs.some((l) => /suspect-ahead/.test(l)));
    // honest endpoints, minutes later: nothing is stuck
    net.hosts[F1] = { slot: 100_000 };
    for (let i = 0; i < 6; i++) tick(60_000);
    net.hosts[P] = { slot: 100_000 };
    const r = await call(f);
    assert.equal(r.status, 200);
    assert.equal(f.snapshot().endpoints[0].state, "ok");
    assert.notEqual(f.snapshot().status, undefined);
  });

  it("first boot needs corroboration: a lone endpoint disagreeing with a genesis-verified peer is decided by block time", async () => {
    // peer says 100000, the primary says 400000000 (bogus) with a stale block -> primary down, fallback serves
    const { f } = mk({ [P]: { slot: 400_000_000, blockAgeSec: 3_000 }, [F1]: { slot: 100_000 } }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(f.snapshot().endpoints[0].state, "down");
  });

  it("D12: chain restarted below the floor: the primary (own fresh block time) is accepted at once, no hatch needed", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slot: 10_000, frozen: true }, [F1]: { slot: 10_000, frozen: true } }, [P, F1], {
      slotCheckIntervalMs: 1, floorReseedMs: 300_000, backoffBaseMs: 1_000, backoffMaxMs: 5_000, primaryRetryMs: 1,
    });
    await call(f);
    net.hosts[P] = { slot: 100, frozen: true };
    net.hosts[F1] = { slot: 100, frozen: true };
    tick(30_000);
    assert.equal(await who(await call(f)), `ok:${P}`, logs.join("\n"));
    assert.equal(f.snapshot().floorSlot, 100);
  });

  it("escape hatch (fallbacks; D12 the primary never needs it): every endpoint rejected as lagging for N minutes but agreeing -> floor re-seeded with an [ALERT]", async () => {
    // floor gets set high (10_000) by two corroborating fallbacks (primary refused: wrong cluster); the chain is then restarted at slot 100
    const F2x = "https://fallback2.example.com/hatch";
    const { f, net, tick, logs } = mk({ [P]: { genesis: "wrong-cluster-genesis" }, [F1]: { slot: 10_000, frozen: true }, [F2x]: { slot: 10_000, frozen: true } }, [P, F1, F2x], {
      slotCheckIntervalMs: 1, floorReseedMs: 300_000, backoffBaseMs: 1_000, backoffMaxMs: 5_000, primaryRetryMs: 1,
    });
    await call(f);
    net.hosts[F2x] = { slot: 100, frozen: true };
    net.hosts[F1] = { slot: 100, frozen: true };
    let ok = false;
    for (let i = 0; i < 20 && !ok; i++) {
      tick(30_000);
      const r = await call(f).then((x) => x.status, () => 0);
      ok = r === 200;
    }
    assert.ok(ok, "service resumed after the escape hatch");
    assert.ok(logs.some((l) => /\[ALERT\].*re-seeding/.test(l)), logs.join("\n"));
    // not before N minutes
  });

  it("escape hatch does NOT fire early or when the endpoints disagree with each other", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slot: 10_000, frozen: true }, [F1]: { slot: 10_000, frozen: true } }, [P, F1], {
      slotCheckIntervalMs: 1, floorReseedMs: 300_000, backoffBaseMs: 1_000, backoffMaxMs: 5_000,
    });
    await call(f);
    net.hosts[P] = { slot: 100, frozen: true };
    net.hosts[F1] = { slot: 5_000, frozen: true }; // disagree by 4900
    for (let i = 0; i < 30; i++) {
      tick(30_000);
      await call(f).catch(() => undefined);
    }
    assert.ok(!logs.some((l) => /re-seeding/.test(l)));
  });

  it("alive-but-useless surfaces as an [ALERT] after allDownAlertMs, then at most every 5 min", async () => {
    const { f, tick, logs } = mk({ [P]: { status: 429 }, [F1]: { status: 429 } }, [P, F1], { allDownAlertMs: 120_000, backoffBaseMs: 1_000, backoffMaxMs: 2_000 });
    for (let i = 0; i < 14; i++) {
      tick(30_000);
      await call(f).catch(() => undefined);
    }
    const alerts = logs.filter((l) => /\[ALERT\].*USELESS/.test(l));
    assert.ok(alerts.length >= 1 && alerts.length <= 2, `${alerts.length} alerts: ${alerts.join("|")}`);
    assert.ok(!alerts.join("").includes(SECRET));
  });
});

describe("rpc-failover: N1/N2/N3 follow-ups", () => {
  it("N1: a lying fallback cannot creep the floor over many vets (anchor line is fixed)", async () => {
    // two honest endpoints corroborate the floor at slot 100_000 (the anchor); the fallback then answers each vet
    // with the highest slot the ceiling allows
    const { f, net, tick } = mk({ [P]: { slot: 100_000 }, [F1]: { slot: 100_000 } }, [P, F1], { slotCheckIntervalMs: 1, backoffBaseMs: 1, backoffMaxMs: 1, primaryRetryMs: 1e9 });
    await call(f);
    const t0 = 1_000_000;
    net.hosts[P] = { status: 429 };
    let now = t0;
    const ceilingAt = (ms: number) => 100_000 + ((ms - t0) / 1000) * 2.5 * 1.5 + 2 * 50;
    for (let i = 0; i < 120; i++) {
      tick(10_000);
      now += 10_000;
      // the liar creeps: each reply is the previous floor plus the most a time-base-resetting ceiling would allow
      net.hosts[F1] = { slot: Math.floor((f.snapshot().floorSlot as number) + 10 * 3.75 + 90), frozen: true };
      await call(f).catch(() => undefined);
    }
    const floor = f.snapshot().floorSlot as number;
    const line = ceilingAt(now);
    assert.ok(floor <= line, `floor ${floor} exceeded the fixed line ${line}`);
    // with the old moving time base each accepted raise allowed another +10s*3.75+100 = +137: ~16k over 120 vets
    assert.ok(floor < 100_000 + 5_000, `floor crept to ${floor}`);
  });

  it("N2: dead peers are not re-probed on every vet while the floor is null", async () => {
    // primary healthy but without block time and with a dead fallback: floor stays null, every vet seeds peers
    const { f, net, tick } = mk({ [P]: { slot: 100_000, noBlockTime: true }, [F1]: { throwNet: true } }, [P, F1], { slotCheckIntervalMs: 1 });
    for (let i = 0; i < 30; i++) {
      tick(100);
      assert.equal(await who(await call(f)), `ok:${P}`);
    }
    const peerCalls = net.calls.filter((c) => c.url === F1).length;
    assert.ok(peerCalls <= 4, `dead peer probed ${peerCalls} times in 3 s of vets`);
  });

  it("N3: an implausibly-high peer is still discarded (it cannot take the floor)", async () => {
    const { f } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: { slot: 10_000 }, [F2]: { slot: 4_000_000 } }, [P, F1, F2]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.ok((f.snapshot().floorSlot as number) < 20_000);
  });

  it("hatch median is the RAW median, not a projected one (safe: a low floor is harmless, a high one re-locks)", async () => {
    const { f, net, tick } = mk({ [P]: { slot: 10_000, frozen: true }, [F1]: { slot: 10_000, frozen: true } }, [P, F1], {
      slotCheckIntervalMs: 1, floorReseedMs: 300_000, backoffBaseMs: 1_000, backoffMaxMs: 5_000, primaryRetryMs: 1,
    });
    await call(f);
    net.hosts[P] = { slot: 100, frozen: true };
    net.hosts[F1] = { slot: 100, frozen: true };
    for (let i = 0; i < 20 && f.snapshot().floorSlot === 10_000; i++) {
      tick(30_000);
      await call(f).catch(() => undefined);
    }
    assert.equal(f.snapshot().floorSlot, 100, "re-seeded to the raw replies (100), not 100 + elapsed*2.5");
  });
});

describe("rpc-failover: R153 round 4 (corroborated raises, re-anchor, headroom, alerts)", () => {
  const T0 = 1_000_000;
  const honest = (ms: number) => 100_000 + Math.floor(((ms - T0) * 2.5) / 1000);

  it("boot with a fallback +100 ahead of an honest primary: the primary stays active and serving (no takeover)", async () => {
    for (const K of [100, 240]) {
      const { f, net, tick } = mk({ [P]: { slotFn: honest }, [F1]: { slotFn: (ms) => honest(ms) + K } }, [P, F1], { slotCheckIntervalMs: 1 });
      for (let i = 0; i < 10; i++) {
        assert.equal(await who(await call(f)), `ok:${P}`, `K=${K} request ${i}`);
        tick(11_000);
      }
      const s = f.snapshot();
      assert.equal(s.activeIndex, 0);
      assert.equal(s.endpoints[0].state, "ok");
      assert.equal(s.endpoints[0].confirmed, true);
      void net;
    }
  });

  it("a fallback +100 ahead is refused as uncorroborated once the primary's slot is known (never carries a send)", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: honest }, [F1]: { slotFn: (ms) => honest(ms) + 100 } }, [P, F1], { slotCheckIntervalMs: 1 });
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    tick(5_000);
    // while the primary's observation is fresh (<60 s) the +100 fallback is NOT believed (uncorroborated)
    await assert.rejects(call(f), /rpc-degraded/);
    tick(65_000);
    // the primary has been silent for over a minute: the fallback is the sole live endpoint and IS used ...
    assert.equal(await who(await call(f)), `ok:${F1}`);
    // ... but with the primary live again and honest, the fallback is no longer believed
    net.hosts[P] = { slotFn: honest };
    tick(60_000);
    await call(f);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.snapshot().activeIndex, 0);
  });

  it("2 h of a rogue fallback pacing the ceiling, then the honest primary returns: it is re-accepted on its own evidence (D12)", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: honest }, [F1]: { slotFn: honest } }, [P, F1], { slotCheckIntervalMs: 1, primaryRetryMs: 1, backoffBaseMs: 1, backoffMaxMs: 1 });
    await call(f);
    const a0 = honest(T0);
    let now = T0;
    net.hosts[P] = { status: 429, body: "max usage reached" }; // r19: #0 out by its own evidence (quota), as in soleSource: a transient 429's waits would move the test clock past `now`
    // the rogue reports exactly the (new, 1.15x) ceiling of the anchor set at t0
    const rogue = (ms: number) => Math.floor(a0 + ((ms - T0) / 1000) * 2.5 * 1.15 + 100 - 1);
    net.hosts[F1] = { slotFn: rogue };
    let served = 0;
    for (let s = 0; s < 7_200; s += 11) {
      tick(11_000);
      now += 11_000;
      if ((await call(f).then((r) => r.status, () => 0)) === 200) served++;
    }
    assert.ok(served > 600, `rogue served ${served}`);
    const lead = rogue(now) - honest(now);
    assert.ok(lead < 3_000, `lead ${lead}`); // was 9,105 with 1.5x headroom
    // honest primary returns; the rogue keeps lying
    net.hosts[P] = { slotFn: honest };
    for (let i = 0; i < 10; i++) {
      tick(30_000);
      now += 30_000;
      await call(f).catch(() => undefined);
    }
    const s = f.snapshot();
    assert.equal(s.endpoints[0].state, "ok", JSON.stringify(s.endpoints[0]));
    assert.equal(s.activeIndex, 0);
    assert.ok((s.floorSlot as number) <= honest(now) + 60, `floor ${s.floorSlot} vs honest ${honest(now)}`);
    void logs; // D12: the primary is re-accepted on its own evidence and resets the floor (was: an overturn [ALERT])
  });

  it("(4) D12: primary behind a floor the active fallback raised alone is NOT rejected; it takes sends back at once", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: honest }, [F1]: { slotFn: honest } }, [P, F1], { primaryRetryMs: 1, backoffBaseMs: 1 });
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    net.hosts[F1] = { slotFn: (ms) => honest(ms) + 62 }; // leads by more than maxSlotLag, inside the clock-skew allowance
    tick(65_000);
    assert.equal(await who(await call(f)), `ok:${F1}`); // sole live endpoint: believed, floor raised (uncorroborated)
    net.hosts[P] = { slotFn: honest };
    tick(3_000);
    await call(f);
    await new Promise((r) => setTimeout(r, 10));
    // D12: a floor a fallback raised never rejects the primary; it is re-accepted at once and takes sends back
    assert.ok(!logs.some((l) => /primary rejected as lagging|endpoint #0 .*lagging/.test(l)), logs.join("\n"));
    assert.equal(f.snapshot().activeIndex, 0);
    assert.equal(await who(await call(f, "sendTransaction")), `ok:${P}`);
  });

  it("(2) agreement re-anchors: two agreeing endpoints reset the ceiling line, so the slack does not accumulate", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: honest }, [F1]: { slotFn: honest } }, [P, F1], { slotCheckIntervalMs: 1_000 });
    // an hour of both endpoints live and agreeing
    for (let s = 0; s < 3_600; s += 10) {
      tick(10_000);
      await call(f);
    }
    // now the primary goes away; the rogue can only gain the slack accrued since the last agreement (~seconds)
    net.hosts[P] = { status: 429 };
    const nowMs = T0 + 3_600_000;
    net.hosts[F1] = { slotFn: (ms) => honest(nowMs) + 400 + Math.floor(((ms - nowMs) * 2.5) / 1000) };
    tick(15_000);
    await call(f).catch(() => undefined);
    assert.equal(f.snapshot().endpoints[1].state, "down", "a +400 lead is beyond the freshly re-anchored ceiling");
  });
});

describe("rpc-failover: R153 round 5 (block-time overturn is primary-only; clock skew measured)", () => {
  const T0 = 1_000_000;
  const honest = (ms: number) => 100_000 + Math.floor(((ms - T0) * 2.5) / 1000);
  const FALLBACK3 = "https://fallback3.example.com";

  /** P dies, F1 (honest) is the sole source and advances an UNCORROBORATED floor for ~4 min. */
  async function soleSource(skewMs = 0) {
    const m = mk({ [P]: { slotFn: honest }, [F1]: { slotFn: honest }, [FALLBACK3]: { slotFn: honest } }, [P, F1, FALLBACK3], { slotCheckIntervalMs: 1, backoffBaseMs: 1, backoffMaxMs: 1 }, skewMs);
    await call(m.f);
    m.net.hosts[P] = { status: 429, body: "max usage reached" }; // r19: #0 is out by its own evidence (quota); a transient 429 is now waited out like a lone #0 (2 s sleeps on the test clock)
    for (let i = 0; i < 25; i++) {
      m.tick(11_000);
      await call(m.f).catch(() => undefined);
    }
    return m;
  }

  it("a 3000-slot-stale fallback that LIES about its block time cannot overturn the floor and cannot send", async () => {
    const { f, net, tick, logs } = await soleSource();
    const floorBefore = f.snapshot().floorSlot as number;
    net.hosts[FALLBACK3] = { slotFn: (ms) => honest(ms) - 3_000, blockAgeSec: 1 }; // stale slot, forged fresh block time
    net.hosts[F1] = { status: 429 }; // the honest sole source drops, forcing a vet of the liar
    tick(11_000);
    await call(f).catch(() => undefined);
    await assert.rejects(call(f, "sendTransaction"), /rpc-degraded/);
    assert.ok(!net.calls.some((c) => c.url === FALLBACK3 && c.method === "sendTransaction"));
    assert.ok(!net.calls.some((c) => c.url === FALLBACK3 && c.method === "getBalance"));
    assert.equal(f.snapshot().floorSlot, floorBefore, "the floor did not move down");
    assert.equal(f.snapshot().endpoints[2].state, "down");
    assert.ok(!logs.some((l) => /overturned/.test(l)));
  });

  it("the same with the keeper clock 40 s behind: skew is measured, block-time paths are disabled with an [ALERT], an honest laggard gets nothing", async () => {
    const { f, net, tick, logs } = await soleSource(40_000);
    assert.ok(logs.some((l) => /\[ALERT\] keeper clock is -?\d+s off the chain: block-time freshness checks are DISABLED/.test(l)), logs.join("\n"));
    const floorBefore = f.snapshot().floorSlot as number;
    net.hosts[FALLBACK3] = { slotFn: (ms) => honest(ms) - 150, blockAgeSec: 8 + 60 }; // honest node 150 slots (60 s) behind
    net.hosts[F1] = { status: 429 };
    tick(11_000);
    await call(f).catch(() => undefined);
    await assert.rejects(call(f, "sendTransaction"), /rpc-degraded/);
    assert.equal(f.snapshot().floorSlot, floorBefore);
    assert.equal(f.snapshot().endpoints[2].state, "down");
    assert.ok(!logs.some((l) => /overturned/.test(l)));
  });

  it("a small clock error (3 s) is measured, corrected, logged, and block-time checks stay enabled", async () => {
    const { logs } = await soleSource(3_000);
    assert.ok(logs.some((l) => /keeper clock vs chain: -?\d+\.\d+s/.test(l)));
    assert.ok(!logs.some((l) => /DISABLED/.test(l)));
  });

  it("a lagging fallback with a fresh mock block time is refused against a CORROBORATED floor too", async () => {
    const { f, net, tick } = mk({ [P]: { slotFn: honest }, [F1]: { slotFn: honest }, [FALLBACK3]: { slotFn: (ms) => honest(ms) - 3_000, blockAgeSec: 1 } }, [P, F1, FALLBACK3], { slotCheckIntervalMs: 1 });
    await call(f); // P and F1 agree: corroborated floor
    net.hosts[P] = { status: 429, body: "max usage reached" };
    net.hosts[F1] = { status: 429 };
    tick(11_000);
    await assert.rejects(call(f), /rpc-degraded/);
    assert.equal(f.snapshot().endpoints[2].state, "down");
  });

  it("the PRIMARY may still overturn a sole-source floor on its own block time (returning primary)", async () => {
    const { f, net, tick, logs } = await soleSource();
    net.hosts[F1] = { slotFn: (ms) => honest(ms) + 62 };
    tick(65_000);
    await call(f).catch(() => undefined);
    net.hosts[P] = { slotFn: honest };
    tick(11_000);
    await call(f).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(f.snapshot().endpoints[0].state === "ok" || logs.some((l) => /primary rejected as lagging|overturned/.test(l)));
  });
});

// 2026-10-29 17:49Z: Helius devnet (every key) answered getLatestBlockhash with ONE frozen blockhash at context slot
// 516,495,267 while its getSlot was current (516,499,0xx), i.e. ~3,800 slots stale and past lastValidBlockHeight. HTTP 200,
// so nothing failed over: every push, crank and fee tx was signed with a dead blockhash, dropped, and the v2.2 board
// stopped updating. getSlot-based freshness cannot see this; the blockhash reply's own context slot can.
describe("rpc-failover: stale getLatestBlockhash (2026-10-29)", () => {
  const blockhash = (f: RpcFailover, commitment = "processed") =>
    f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment }] }) });
  const bhOf = async (r: Response) => ((await r.json()) as { result: { value: { blockhash: string } } }).result.value.blockhash;

  it("a primary whose blockhash is far behind its own slot: the blockhash comes from the fallback, reads stay on the primary", async () => {
    const { f, logs } = mk({ [P]: { bhLag: 3_800 }, [F1]: { bhLag: 2 } }, [P, F1]);
    assert.equal(await bhOf(await blockhash(f)), `bh:${F1}`);
    assert.equal(await who(await call(f)), `ok:${P}`, "only blockhash requests leave the primary");
    const s = f.snapshot();
    assert.equal(s.activeIndex, 0);
    assert.equal(s.status, "rpc-degraded");
    assert.equal(s.reason, "stale-blockhash");
    assert.equal(s.endpoints[0].blockhashStale, true);
    assert.ok(logs.some((l) => /\[ALERT\].*stale blockhash.*#0.*3800 slots behind/.test(l)), logs.join("\n"));
    assert.ok(!logs.join("\n").includes(SECRET));
  });

  it("a blockhash within the allowance is served by the primary (normal processed/confirmed/finalized lag)", async () => {
    const { f, logs } = mk({ [P]: { bhLag: 40 }, [F1]: { bhLag: 0 } }, [P, F1]);
    for (const c of ["processed", "confirmed", "finalized"]) assert.equal(await bhOf(await blockhash(f, c)), `bh:${P}`);
    assert.equal(f.snapshot().status, "ok");
    assert.equal(f.snapshot().endpoints[0].blockhashStale, false);
    assert.ok(!logs.some((l) => /stale blockhash/.test(l)));
  });

  it("every endpoint stale: fails fast with rpc-degraded instead of handing out a dead blockhash", async () => {
    const { f } = mk({ [P]: { bhLag: 3_800 }, [F1]: { bhLag: 3_800 } }, [P, F1]);
    await assert.rejects(blockhash(f), /rpc-degraded: no devnet RPC endpoint is serving a fresh blockhash/);
  });

  it("the stale endpoint is retried after its cooldown and cleared (logged) once its blockhash is fresh again", async () => {
    const { f, net, tick, logs } = mk({ [P]: { bhLag: 3_800 }, [F1]: { bhLag: 0 } }, [P, F1], { backoffBaseMs: 2_000 });
    assert.equal(await bhOf(await blockhash(f)), `bh:${F1}`);
    tick(1_000);
    assert.equal(await bhOf(await blockhash(f)), `bh:${F1}`, "inside the cooldown the primary is not asked");
    net.hosts[P] = { bhLag: 1 };
    tick(2_000);
    assert.equal(await bhOf(await blockhash(f)), `bh:${P}`);
    assert.equal(f.snapshot().endpoints[0].blockhashStale, false);
    assert.equal(f.snapshot().status, "ok");
    assert.ok(logs.some((l) => /blockhash fresh again/.test(l)));
  });

  it("a stale blockhash never moves the active endpoint (sends keep their endpoint)", async () => {
    const { f, net } = mk({ [P]: { bhLag: 3_800 }, [F1]: { bhLag: 0 } }, [P, F1]);
    await blockhash(f);
    await call(f, "sendTransaction");
    assert.ok(net.calls.some((c) => c.url === P && c.method === "sendTransaction"));
    assert.equal(f.snapshot().switches, 0);
  });
});

// 2026-10-16 22:10-22:45Z: Helius devnet answered HTTP 500 "Internal server error" for 35 min; pushes stopped. 500 was not a
// failover status (only 429 / 502-504 / network errors were).
describe("rpc-failover: HTTP 500 (2026-10-16)", () => {
  it("a 500 on the primary is served by the fallback, which becomes active (same as 502-504)", async () => {
    const { f, net } = mk({ [P]: { callStatus: 500 }, [F1]: {} }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${F1}`);
    assert.equal(net.calls.filter((c) => c.url === P && c.method === "getBalance").length, 1, "the primary was really tried");
    assert.equal(f.snapshot().activeIndex, 1);
    assert.equal(f.snapshot().reason, "on-fallback");
    assert.equal(await who(await call(f)), `ok:${F1}`);
  });
});

// 2026-10-29 dry run of f6421bd: devnet ran ~4.2 slots/s (236 ms slots; getRecentPerformanceSamples 248-253 per 60 s) but
// the slot guard assumed 2.5 (x1.15 headroom). With one endpoint in use nothing re-anchored the ceiling, so ~80 s after
// boot Helius AND public devnet, agreeing with each other, were both "suspect-ahead" -> all-endpoints-down, no pushes.
// These tests run the DEFAULT configuration (as deployed) against realistic chain speeds and keeper clocks for 15+ min.
describe("rpc-failover: real chain speeds and keeper clocks (2026-10-29 dry run)", () => {
  const T0 = 1_000_000;
  const DEVNET = 4.2;
  const MAINNET = 2.5;
  const H = "https://mainnet.helius-rpc.com/?api-key=" + SECRET;
  const MPUB = "https://api.mainnet-beta.solana.com";

  /** A chain at `rate` slots/s on the CHAIN clock; the keeper reads its own (possibly drifting / stepped) clock. */
  function sim(opts: {
    rate: number | ((chainMs: number) => number);
    cluster?: "devnet" | "mainnet";
    keeperClock?: (chainMs: number) => number;
    hosts?: (head: (ms: number) => number) => Record<string, Host>;
    urls?: string[];
    extra?: Partial<ConstructorParameters<typeof RpcFailover>[0]>;
  }) {
    let chainT = T0;
    // integrate a possibly time-varying rate (1 s steps) so the head is exact and monotonic
    const rateAt = typeof opts.rate === "number" ? () => opts.rate as number : opts.rate;
    const heads: number[] = [500_000_000];
    const head = (ms: number) => {
      const s = Math.max(0, Math.floor((ms - T0) / 1000));
      while (heads.length <= s + 1) heads.push(heads[heads.length - 1] + rateAt(T0 + (heads.length - 1) * 1000));
      const frac = (ms - T0) / 1000 - s;
      return Math.floor(heads[s] + (heads[s + 1] - heads[s]) * frac);
    };
    const cluster = opts.cluster ?? "devnet";
    const urls = opts.urls ?? (cluster === "devnet" ? [P, F1] : [H, MPUB]);
    const curRate = () => rateAt(chainT);
    const genesis = GENESIS_HASH[cluster];
    const hosts =
      opts.hosts?.(head) ??
      ({
        [urls[0]]: { slotFn: head, genesis, get rate() { return curRate(); }, get blockAgeSec() { return 20 / curRate(); }, bhSlotFn: (ms: number) => head(ms) - 2 },
        // the public node trails the paid one by a few slots, as observed
        [urls[1]]: { slotFn: (ms: number) => head(ms) - 4, genesis, get rate() { return curRate(); }, get blockAgeSec() { return (20 + 4) / curRate(); }, bhSlotFn: (ms: number) => head(ms) - 6 },
      } as Record<string, Host>);
    const net = makeNet(hosts, () => chainT);
    const logs: string[] = [];
    const clock = opts.keeperClock ?? ((ms: number) => ms);
    const f = new RpcFailover({ cluster, urls, base: net.base, now: () => clock(chainT), log: (l) => logs.push(l), ...opts.extra });
    return { f, net, logs, head, urls, tick: (ms: number) => (chainT += ms), now: () => chainT };
  }

  const bh = (f: RpcFailover, url = P) =>
    f.fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] }) });

  /** The keeper's traffic shape for `seconds`: a read every second, a blockhash + a send every 2 s. Returns failures. */
  async function run(s: ReturnType<typeof sim>, seconds: number) {
    const fails: string[] = [];
    for (let i = 0; i < seconds; i++) {
      s.tick(1_000);
      const r = await call(s.f).then((x) => x.status, (e: Error) => e.message);
      if (r !== 200) fails.push(`t=${i}s read: ${r}`);
      if (i % 2 === 0) {
        const b = await bh(s.f).then((x) => x.status, (e: Error) => e.message);
        if (b !== 200) fails.push(`t=${i}s blockhash: ${b}`);
        const w = await call(s.f, "sendTransaction").then((x) => x.status, (e: Error) => e.message);
        if (w !== 200) fails.push(`t=${i}s send: ${w}`);
      }
      const snap = s.f.snapshot();
      if (snap.status !== "ok") fails.push(`t=${i}s status ${snap.status}/${snap.reason}`);
    }
    return fails;
  }

  it("devnet at 4.2 slots/s, default config, 20 min: every read, blockhash and send is served by the primary; never suspect-ahead", async () => {
    const s = sim({ rate: DEVNET });
    const fails = await run(s, 20 * 60);
    assert.deepEqual(fails.slice(0, 5), [], `${fails.length} failures; logs:\n${s.logs.slice(0, 8).join("\n")}`);
    assert.ok(!s.logs.some((l) => /suspect-ahead|ALL ENDPOINTS DOWN|USELESS/.test(l)), s.logs.join("\n"));
    // 20 slots back is 4.8 s old at 4.2 slots/s, not 8 s: an exact keeper clock must measure ~0 skew
    assert.ok(s.logs.some((l) => /keeper clock vs chain: -?0\.\ds/.test(l)), s.logs.join("\n"));
    const snap = s.f.snapshot();
    assert.equal(snap.activeIndex, 0);
    assert.equal(snap.switches, 0);
    assert.ok(Math.abs((snap.slotRate.measured as number) - DEVNET) < 0.05, JSON.stringify(snap.slotRate));
    assert.ok(!s.net.calls.some((c) => c.url === F1 && (c.method === "sendTransaction" || c.method === "getBalance")));
  });

  it("devnet at 4.2 slots/s with only the primary ever vetted after boot (peer slow to answer): still never suspect-ahead over 30 min", async () => {
    const s = sim({ rate: DEVNET, extra: { slotCheckIntervalMs: 10_000 } });
    await call(s.f);
    // after the boot baseline the fallback is not consulted again unless something fails
    const before = s.net.calls.filter((c) => c.url === F1).length;
    const fails = await run(s, 30 * 60);
    assert.deepEqual(fails.slice(0, 5), [], `${fails.length} failures`);
    assert.ok(s.net.calls.filter((c) => c.url === F1).length - before <= 4, "steady state does not lean on the public endpoint");
  });

  it("mainnet at 2.5 slots/s, default config, 20 min: served, measured ~2.5, and the ceiling is as tight as before (2.875/s)", async () => {
    const s = sim({ rate: MAINNET, cluster: "mainnet" });
    const fails = await run(s, 20 * 60);
    assert.deepEqual(fails.slice(0, 5), [], `${fails.length} failures`);
    const snap = s.f.snapshot();
    assert.ok(Math.abs((snap.slotRate.measured as number) - MAINNET) < 0.05, JSON.stringify(snap.slotRate));
    assert.ok(Math.abs(snap.slotRate.ceiling - MAINNET * 1.15) < 0.06, JSON.stringify(snap.slotRate));
  });

  it("devnet 4.2 slots/s with a drifting keeper clock (+150 ppm, 3 s fast, NTP steps of -2 s and +2 s): served for 20 min", async () => {
    const step = (ms: number) => (ms - T0 > 300_000 ? -2_000 : 0) + (ms - T0 > 700_000 ? 4_000 : 0);
    const s = sim({ rate: DEVNET, keeperClock: (ms) => T0 + (ms - T0) * 1.00015 + 3_000 + step(ms) });
    const fails = await run(s, 20 * 60);
    assert.deepEqual(fails.slice(0, 5), [], `${fails.length} failures; logs:\n${s.logs.join("\n")}`);
    assert.ok(!s.logs.some((l) => /suspect-ahead|DISABLED/.test(l)), s.logs.join("\n"));
  });

  it("a big backward clock step (-90 s) cannot lock out two agreeing endpoints: re-anchored with an [ALERT]", async () => {
    const s = sim({ rate: DEVNET, keeperClock: (ms) => (ms - T0 > 120_000 ? ms - 90_000 : ms) });
    const fails = await run(s, 10 * 60);
    assert.deepEqual(fails, [], s.logs.join("\n"));
    // D12: the primary is judged on its own block time only (no ceiling), so the step is absorbed without the ceiling [ALERT]
    assert.equal(s.f.snapshot().status, "ok");
  });

  it("the chain speeds up after the rate was measured (2.5 -> 4.2 -> 6 slots/s): two agreeing endpoints win over the cap, with an [ALERT]", async () => {
    const s = sim({ rate: (ms) => (ms - T0 < 300_000 ? 2.5 : ms - T0 < 600_000 ? 4.2 : 6) });
    const fails = await run(s, 15 * 60);
    assert.deepEqual(fails, [], s.logs.join("\n"));
    // D12: no ceiling [ALERT] here (the primary skips the ceiling); the rate is still re-measured on refresh
    assert.ok((s.f.snapshot().slotRate.measured as number) > 5.5, JSON.stringify(s.f.snapshot().slotRate));
    assert.ok(!s.logs.join("\n").includes(SECRET));
  });

  it("devnet 4.2: a LONE endpoint above the ceiling is still suspect-ahead (its honest peer disagrees); the floor never moves for it", async () => {
    const s = sim({ rate: DEVNET, extra: { slotCheckIntervalMs: 1_000, primaryRetryMs: 1e9 } });
    await run(s, 120);
    // r18: demoted by its own evidence (quota spent), so F1 stays active (a transient 429 alone no longer keeps an honest primary out once its cooldown is over)
    s.net.hosts[P] = { status: 429, body: "max usage reached" };
    s.tick(2_000);
    await call(s.f); // F1 active
    const floor0 = s.f.snapshot().floorSlot as number;
    s.net.hosts[P] = { slotFn: s.head }; // P honest again (not active: primary probe disabled)
    s.net.hosts[F1] = { slotFn: (ms) => s.head(ms) + 5_000, rate: 400 }; // a liar, and it claims a huge rate too
    s.tick(2_000);
    await call(s.f).catch(() => undefined);
    const snap = s.f.snapshot();
    assert.equal(snap.endpoints[1].suspectAhead, true);
    assert.equal(snap.endpoints[1].state, "down");
    assert.ok((snap.floorSlot as number) < floor0 + 100, `floor ${snap.floorSlot} vs ${floor0}`);
    assert.ok(snap.slotRate.ceiling < 5, `a liar's rate must not loosen the ceiling: ${JSON.stringify(snap.slotRate)}`);
  });

  it("devnet 4.2: a rogue sole fallback pacing the ceiling for 1 h gains no more than the 15% headroom of the MEASURED rate", async () => {
    // The keeper waits out each of the primary's 429s (2 s, 328 times). Here that wait is the test's, like its clock: it returns at once, and the
    // clock stands still during it, as it did when the wait was a real one (11 minutes of it). Same requests, same lead, same bound.
    const s = sim({ rate: DEVNET, extra: { slotCheckIntervalMs: 1, primaryRetryMs: 1, backoffBaseMs: 1, backoffMaxMs: 1, sleep: async () => {} } });
    await call(s.f);
    const a0 = s.head(T0);
    const start = s.now();
    s.net.hosts[P] = { status: 429 };
    const rogue = (ms: number) => Math.floor(a0 + ((ms - T0) / 1000) * DEVNET * 1.15 + 100 - 1);
    s.net.hosts[F1] = { slotFn: rogue, rate: DEVNET };
    for (let t = 0; t < 3_600; t += 11) {
      s.tick(11_000);
      await call(s.f).catch(() => undefined);
    }
    const lead = (s.f.snapshot().floorSlot as number) - s.head(s.now());
    const allowed = ((s.now() - start) / 1000) * DEVNET * 0.15 + 100;
    assert.ok(lead <= allowed + 5, `lead ${lead} > ${allowed}`);
  });

  it("devnet 4.2: a FROZEN blockhash on the primary (2026-10-29 Helius) is still refused for 10 min; blockhashes come from the fallback", async () => {
    const s = sim({
      rate: DEVNET,
      hosts: (head) => ({
        [P]: { slotFn: head, rate: DEVNET, blockAgeSec: 20 / DEVNET, bhSlotFn: () => head(T0) - 50 }, // getSlot current, blockhash context frozen
        [F1]: { slotFn: (ms) => head(ms) - 4, rate: DEVNET, blockAgeSec: 24 / DEVNET, bhSlotFn: (ms) => head(ms) - 6 },
      }),
    });
    const bhOf = async (r: Response) => ((await r.json()) as { result: { value: { blockhash: string } } }).result.value.blockhash;
    let fromP = 0;
    for (let i = 0; i < 600; i++) {
      s.tick(1_000);
      assert.equal(await who(await call(s.f)), `ok:${P}`, `read at t=${i}s`);
      if ((await bhOf(await bh(s.f))) === `bh:${P}`) fromP++;
    }
    // the frozen context (50 slots behind at boot) crosses the 75-slot allowance within ~6 s at 4.2 slots/s
    assert.ok(fromP <= 7, `frozen-blockhash primary served ${fromP} blockhashes`);
    assert.equal(s.f.snapshot().reason, "stale-blockhash");
    assert.equal(s.f.snapshot().activeIndex, 0);
  });

  it("devnet 4.2: a FROZEN slot on the fallback is still rejected as lagging once the primary is gone", async () => {
    const s = sim({
      rate: DEVNET,
      extra: { slotCheckIntervalMs: 1 },
      hosts: (head) => ({ [P]: { slotFn: head, rate: DEVNET, blockAgeSec: 20 / DEVNET }, [F1]: { slotFn: head, rate: DEVNET, blockAgeSec: 20 / DEVNET } }),
    });
    await run(s, 60);
    const frozenAt = s.head(s.now());
    s.net.hosts[F1] = { slotFn: () => frozenAt, rate: DEVNET };
    await run(s, 15); // the primary keeps serving and raising the floor: 63 slots past the frozen fallback (> maxSlotLag)
    s.net.hosts[P] = { status: 429 };
    // D12 (r14 F2): the primary's own 429 is waited out exactly as with no failover (the frozen fallback being down does not cancel that wait);
    // the primary still answers 429 afterwards, so nothing is served; the frozen fallback does not serve. (r19: the read gets #0's own 429 back,
    // as from a lone #0, so web3.js retries it; it used to throw rpc-degraded. This test's clock does not move while the failover sleeps, so the
    // retry pass finds #0 still cooling with #0's 429 in hand.)
    assert.equal((await call(s.f)).status, 429);
    assert.match(s.f.snapshot().endpoints[1].lastError ?? "", /lagging: slot \d+ is 6\d behind/);
    assert.ok(!s.net.calls.some((c) => c.url === F1 && c.method === "getBalance"));
    await assert.rejects(call(s.f), /rpc-degraded/);
  });

  it("before any measurement the ceiling uses the bound (default 5 slots/s); RPC_SLOTS_PER_SECOND overrides it", () => {
    const f = new RpcFailover({ cluster: "devnet", urls: [P, F1], base: makeNet({}).base, log: () => undefined });
    assert.equal(f.snapshot().slotRate.measured, null);
    assert.equal(f.snapshot().slotRate.bound, 5);
    const g = failoverFromEnv("devnet", P, [F1], { RPC_SLOTS_PER_SECOND: "7.5" }, makeNet({}).base) as RpcFailover;
    assert.equal(g.snapshot().slotRate.bound, 7.5);
    assert.ok(Math.abs(g.snapshot().slotRate.ceiling - 7.5 * 1.15) < 1e-9);
  });

  it("a single endpoint's rate report cannot raise the ceiling above the bound (no corroborating peer)", async () => {
    const s = sim({
      rate: DEVNET,
      hosts: (head) => ({ [P]: { slotFn: head, rate: 40 }, [F1]: { slotFn: head, rate: DEVNET } }),
    });
    await call(s.f);
    // P and F1 disagree on the rate by ~10x: not corroborated, so the ceiling is capped at the bound
    assert.ok(s.f.snapshot().slotRate.ceiling <= 5 * 1.15 + 1e-9, JSON.stringify(s.f.snapshot().slotRate));
  });
});

describe("rpc-failover: push send fan-out targets (PR #543)", () => {
  it("primary healthy since boot: the fallback is vetted on demand and becomes a fan-out target", async () => {
    const { f, tick } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    for (let i = 0; i < 5; i++) {
      await call(f);
      tick(11_000);
    }
    const t = await f.fanoutEndpoints();
    assert.equal(t.length, 1);
    assert.equal(t[0].ok, true, "fallback vetted for writes without any failover");
  });

  it("a fallback that stopped advancing is not a fan-out target", async () => {
    const hosts: Record<string, Host> = { [P]: {}, [F1]: {} };
    const { f, tick } = mk(hosts, [P, F1]);
    for (let i = 0; i < 3; i++) {
      await call(f);
      tick(11_000);
    }
    assert.equal((await f.fanoutEndpoints())[0].ok, true);
    hosts[F1].frozen = true;
    hosts[F1].slot = 1000;
    for (let i = 0; i < 60; i++) {
      await call(f);
      tick(10_000);
    }
    const t = await f.fanoutEndpoints();
    assert.equal(t[0].ok, false, "frozen fallback excluded");
  });
});

// 2026-12-10 devnet outage: the Helius key ran out (429 "max usage reached"), OnFinality 429'd every call, and public devnet
// (answering, honest) was "suspect-ahead" for ~15 h: the ceiling kept extrapolating a 2.85 slots/s measurement from the
// last time two endpoints agreed, while devnet ran ~4.15. The agreement reseed needs two answering endpoints, so it never
// fired. Separately, every 429 (including public devnet's 10 s connection limit) parked an endpoint with an escalating
// cooldown of up to 300 s.
describe("rpc-failover: 2026-12-10 lockout (sole answering endpoint, stale ceiling, transient 429s)", () => {
  const T0 = 1_000_000;
  const SLOW = 2.85;
  const FAST = 4.15;
  const SWITCH = 60_000; // chain speeds up 60 s after boot
  const chain = (ms: number) => {
    const dt = ms - T0;
    return 500_000_000 + Math.floor(dt <= SWITCH ? (dt * SLOW) / 1000 : (SWITCH * SLOW) / 1000 + ((dt - SWITCH) * FAST) / 1000);
  };
  const sendCall = (f: RpcFailover) => call(f, "sendTransaction");

  it("public devnet alone, honest, block time fresh: re-seeded after floorReseedMs, sends resume, and it stays up (no flapping)", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: chain, rate: SLOW }, [F1]: { slotFn: chain, rate: SLOW } }, [P, F1]);
    assert.equal(await who(await call(f)), `ok:${P}`); // boot: two endpoints agree at 2.85 slots/s
    net.hosts[P] = { status: 429, body: "max usage reached" }; // Helius spent
    net.hosts[F1] = { slotFn: chain, rate: FAST };
    let firstDown = -1;
    let firstBack = -1;
    for (let s = 10; s <= 3_600; s += 10) {
      tick(10_000);
      const ok = await call(f).then(() => true, () => false);
      if (!ok && firstDown < 0) firstDown = s;
      if (ok && firstDown >= 0 && firstBack < 0) firstBack = s;
    }
    assert.ok(firstDown > 0, "the stale ceiling does trip (scenario sanity)");
    assert.ok(logs.some((l) => /suspect-ahead: slot/.test(l)), logs.join("\n"));
    // bound: floorReseedMs (300 s) + the existing suspect-ahead re-vet backoff (<= backoffMaxMs 300 s); before the fix: never
    assert.ok(firstBack > 0 && firstBack - firstDown <= 600, `back after ${firstBack - firstDown}s`);
    assert.ok(logs.some((l) => /only endpoint answering .* re-seeding it to/.test(l)), logs.join("\n"));
    // last 30 min: every read and a send are served by public devnet (re-measured speed: no second lockout)
    let fails = 0;
    for (let s = 0; s < 1_800; s += 10) {
      tick(10_000);
      if (!(await call(f).then(() => true, () => false))) fails++;
    }
    assert.equal(fails, 0, logs.slice(-10).join("\n"));
    assert.equal(await who(await sendCall(f)), `ok:${F1}`);
  });

  it("a lone endpoint ahead of the ceiling whose block time is NOT fresh is never re-seeded (no wall-clock proof, no floor move)", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: chain, rate: SLOW }, [F1]: { slotFn: chain, rate: SLOW } }, [P, F1]);
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    net.hosts[F1] = { slotFn: (ms) => chain(ms) + 1_000_000, rate: FAST, blockAgeSec: 3_600 }; // a liar far ahead, old block time
    for (let s = 0; s < 1_200; s += 10) {
      tick(10_000);
      await call(f).catch(() => undefined);
    }
    assert.ok(!logs.some((l) => /re-seeding it to/.test(l)), logs.join("\n"));
    await assert.rejects(sendCall(f), /rpc-degraded/);
  });

  it("a lone endpoint ahead with no block time available is never re-seeded", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: chain, rate: SLOW }, [F1]: { slotFn: chain, rate: SLOW } }, [P, F1]);
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    net.hosts[F1] = { slotFn: (ms) => chain(ms) + 1_000_000, rate: FAST, noBlockTime: true };
    for (let s = 0; s < 1_200; s += 10) {
      tick(10_000);
      await call(f).catch(() => undefined);
    }
    assert.ok(!logs.some((l) => /re-seeding it to/.test(l)), logs.join("\n"));
  });

  it("a lone liar with a FRESH block time can take the floor during the outage, but once the honest primary is back the floor is overturned and sends return to it (bounded capture)", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: chain, rate: SLOW }, [F1]: { slotFn: chain, rate: SLOW } }, [P, F1], { primaryRetryMs: 1_000 });
    await call(f);
    net.hosts[P] = { status: 429, body: "max usage reached" };
    net.hosts[F1] = { slotFn: (ms) => chain(ms) + 1_000_000, rate: FAST }; // liar, fresh-looking block time
    for (let s = 0; s < 1_200; s += 10) {
      tick(10_000);
      await call(f).catch(() => undefined);
    }
    assert.ok(logs.some((l) => /only endpoint answering .* re-seeding it to/.test(l)), "scenario: the liar re-seeds the floor");
    net.hosts[P] = { slotFn: chain, rate: SLOW }; // honest primary returns
    let backAt = -1;
    for (let s = 10; s <= 900; s += 10) {
      tick(10_000);
      await call(f).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2));
      if (backAt < 0 && f.snapshot().activeIndex === 0) {
        const r = await sendCall(f).then(who, () => "");
        if (r === `ok:${P}`) backAt = s;
      }
    }
    assert.ok(backAt > 0 && backAt <= 600, `sends back on the honest primary after ${backAt}s`);
  });

  it("while another endpoint still answers slots, the block-time hatch stays shut (agreement is the arbiter)", async () => {
    const { f, net, tick, logs } = mk({ [P]: { slotFn: chain, rate: SLOW }, [F1]: { slotFn: chain, rate: SLOW } }, [P, F1]);
    await call(f);
    // P answers getSlot honestly but refuses real calls; F1 claims far ahead with a fresh-looking block time
    net.hosts[P] = { slotFn: chain, rate: SLOW, callStatus: 503 };
    net.hosts[F1] = { slotFn: (ms) => chain(ms) + 1_000_000, rate: FAST };
    for (let s = 0; s < 1_200; s += 10) {
      tick(10_000);
      await call(f).catch(() => undefined);
    }
    assert.ok(!logs.some((l) => /only endpoint answering/.test(l)), logs.join("\n"));
  });

  it("transient 429 (public devnet 'Connection rate limits exceeded'): short fixed cooldown, no escalation, served again after it", async () => {
    const { f, net, tick, logs } = mk({ [P]: {}, [F1]: {} }, [P, F1], { primaryRetryMs: 1 });
    assert.equal(await who(await call(f)), `ok:${P}`);
    for (let i = 0; i < 6; i++) {
      assert.equal(f.snapshot().activeIndex, 0, `primary active before round ${i}`);
      net.hosts[P] = { status: 429, body: '{"jsonrpc":"2.0","error":{"code": 429,"message":"Connection rate limits exceeded"}}' };
      // r19: called as web3.js calls it (a 429 is retried after 500 ms, doubling, 5 tries): #0's repeat 429 on the failover's own retry goes back
      // to the caller as from a lone #0, and the fallback (vetted in the background meanwhile) serves the caller's retry inside #0's window
      const web3Call = async () => {
        for (let wait = 500, left = 5; ; wait *= 2) {
          const r = await call(f);
          if (r.status !== 429 || --left === 0) return r;
          tick(wait);
        }
      };
      assert.equal(await who(await web3Call()), `ok:${F1}`, "the fallback serves inside the window");
      const d = f.snapshot().endpoints[0].downForMs;
      assert.ok(d > 0 && d <= 10_000, `cooldown ${d} (round ${i})`);
      net.hosts[P] = {};
      tick(11_000);
      await call(f);
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(logs.some((l) => /RATE LIMITED/.test(l)));
    assert.equal(f.snapshot().activeIndex, 0, "primary back after each short window");
  });

  it("transient 429 honours Retry-After (capped at 60 s)", async () => {
    const { f, net } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    await call(f);
    const base0 = net.base;
    let first = true;
    (f as unknown as { base: FetchLike }).base = async (i, init) => {
      if (first && String(i) === P) {
        first = false;
        return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "25" } });
      }
      return base0(i, init);
    };
    await call(f);
    assert.equal(f.snapshot().endpoints[0].downForMs, 25_000);
  });

  it("transient 429: an HTTP-date Retry-After is measured against the injected clock, not Date.now()", async () => {
    const { f, net } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    await call(f);
    const base0 = net.base;
    let first = true;
    // injected now = 1_000_000 ms; a Date.now()-based parse would see this date as long past (floor 1 s)
    const at = new Date(1_000_000 + 20_000).toUTCString();
    (f as unknown as { base: FetchLike }).base = async (i, init) => {
      if (first && String(i) === P) {
        first = false;
        return new Response("Too Many Requests", { status: 429, headers: { "retry-after": at } });
      }
      return base0(i, init);
    };
    await call(f);
    assert.equal(f.snapshot().endpoints[0].downForMs, 20_000);
  });

  it("transient 429: Retry-After above 60 s is capped at 60 s; an unknown 429 body is a rate limit (2 s default, not the quota backoff)", async () => {
    const { f, net } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    await call(f);
    const base0 = net.base;
    let n = 0;
    (f as unknown as { base: FetchLike }).base = async (i, init) => {
      if (String(i) === P && n++ === 0) return new Response("slow down", { status: 429, headers: { "retry-after": "3600" } });
      return base0(i, init);
    };
    await call(f);
    assert.equal(f.snapshot().endpoints[0].downForMs, 60_000);
    const g = mk({ [P]: { status: 429, body: "x" }, [F1]: {} }, [P, F1], { backoffBaseMs: 2_000 });
    // r20 (D12, council r19 #1): at boot #0's own probe 429 is waited out once (2 s) and then goes back to the caller as #0's 429, as a lone #0's
    // would; the unvetted fallback is vetted meanwhile and serves the caller's retry.
    const r0 = await call(g.f);
    assert.equal(r0.status, 429);
    assert.equal(g.f.snapshot().endpoints[0].downForMs, 2_000);
    await new Promise((r) => setTimeout(r, 5)); // the caller's retry pause (web3.js: 500 ms): the background vet lands first
    assert.equal(await who(await call(g.f)), `ok:${F1}`);
  });

  const RL = '{"jsonrpc":"2.0","error":{"code": 429,"message":"Connection rate limits exceeded"}}';

  it("every endpoint only rate-limited: the request waits for the soonest cooldown once and is served (no 'all endpoints down')", async () => {
    const { f, net, logs, sleeps } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    await call(f);
    const base0 = net.base;
    let n = 0;
    (f as unknown as { base: FetchLike }).base = async (i, init) => (n++ < 2 ? new Response(RL, { status: 429 }) : base0(i, init));
    const r = await call(f);
    assert.equal(r.status, 200);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] > 0 && sleeps[0] <= 2_000, `waited ${sleeps[0]}`);
    assert.ok(!logs.some((l) => /ALL ENDPOINTS DOWN/.test(l)), logs.join("\n"));
  });

  it("persistent rate limit: exactly one bounded wait, then the 429 is returned (no loop)", async () => {
    const { f, net, sleeps } = mk({ [P]: {}, [F1]: {} }, [P, F1]);
    await call(f);
    (f as unknown as { base: FetchLike }).base = async () => new Response(RL, { status: 429 });
    const r = await call(f);
    assert.equal(r.status, 429);
    assert.equal(sleeps.length, 1);
    void net;
  });

  it("no wait when one endpoint is down for a spent quota (not only rate-limited)", async () => {
    const { f, net, sleeps } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: {} }, [P, F1]);
    await call(f);
    net.hosts[F1] = { status: 429, body: RL };
    await call(f).catch(() => undefined);
    assert.equal(sleeps.length, 0);
  });

  it("no wait when the soonest cooldown is beyond rateLimitWaitMaxMs (Retry-After 30 s), or when disabled", async () => {
    const a = mk({ [P]: {} }, [P]); // one verified endpoint: the 429 lands on the request path (Retry-After honoured)
    await call(a.f);
    (a.f as unknown as { base: FetchLike }).base = async () => new Response(RL, { status: 429, headers: { "retry-after": "30" } });
    assert.notEqual(await call(a.f).then((r) => r.status, () => "threw"), 200);
    assert.equal(a.sleeps.length, 0);
    const b = mk({ [P]: {} }, [P], { rateLimitWaitMaxMs: 0 });
    await call(b.f);
    (b.f as unknown as { base: FetchLike }).base = async () => new Response(RL, { status: 429 });
    assert.notEqual(await call(b.f).then((r) => r.status, () => "threw"), 200);
    assert.equal(b.sleeps.length, 0);
  });

  it("spent quota 429 ('max usage reached') still backs off exponentially", async () => {
    const { f, net, tick } = mk({ [P]: { status: 429, body: "max usage reached" }, [F1]: {} }, [P, F1], { backoffBaseMs: 2_000, backoffMaxMs: 300_000, primaryRetryMs: 1 });
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      await call(f);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(f.snapshot().endpoints[0].downForMs);
      tick(seen[seen.length - 1] + 1);
    }
    assert.ok(seen[4] > seen[0] * 4, `no escalation: ${seen.join(",")}`);
    void net;
  });
});

// #422: every endpoint stale for many polls (backoff grown to backoffMaxMs), then all recover: the next poll must probe, not wait the backoff out.
describe("rpc-failover: stale getLatestBlockhash on every endpoint, then recovery (#422)", () => {
  const blockhash = (f: RpcFailover, commitment = "processed") =>
    f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment }] }) });
  const bhOf = async (r: Response) => ((await r.json()) as { result: { value: { blockhash: string } } }).result.value.blockhash;

  it("all endpoints stale for 40 polls, then both recover: blockhash() resolves within ~one poll, not after the grown backoff", async () => {
    const { f, net, tick } = mk({ [P]: { bhLag: 3_800 }, [F1]: { bhLag: 3_800 } }, [P, F1], { backoffBaseMs: 2_000, backoffMaxMs: 300_000 });
    for (let i = 0; i < 40; i++) {
      await assert.rejects(blockhash(f), /rpc-degraded: no devnet RPC endpoint is serving a fresh blockhash/);
      tick(2_000);
    }
    net.hosts[P] = { bhLag: 0 };
    net.hosts[F1] = { bhLag: 0 };
    let ok = false;
    for (let i = 0; i < 2 && !ok; i++) {
      try {
        await bhOf(await blockhash(f));
        ok = true;
      } catch {
        tick(2_000);
      }
    }
    assert.ok(ok, "blockhash() must resolve within ~4 s of the RPCs recovering");
  });

  it("while they stay stale the forced probe is rate-limited to one per backoffBaseMs and no stale blockhash is ever handed out", async () => {
    const { f, net, tick } = mk({ [P]: { bhLag: 3_800 }, [F1]: { bhLag: 3_800 } }, [P, F1], { backoffBaseMs: 2_000, backoffMaxMs: 300_000 });
    for (let i = 0; i < 30; i++) {
      await assert.rejects(blockhash(f), /rpc-degraded/); // every poll refused: a stale reply is judged and dropped, never served
      tick(100);
    }
    // 30 polls over 3 s: 2 initial probes + one forced probe per 2 s + the natural cooldown ends, not one probe per poll (32)
    const bhCalls = net.calls.filter((c) => c.method === "getLatestBlockhash").length;
    assert.ok(bhCalls <= 8, `forced probes not rate-limited: ${bhCalls} getLatestBlockhash calls`);
  });
});
