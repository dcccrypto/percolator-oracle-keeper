import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { check, honest, runWorld, type Host, type World } from "./rpc-failover-548r15.harness.ts";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r15 (keeper548-r14 F1, F2, X10, NOTE 3). D12: the primary (#0) is judged only by its own evidence; a fallback only ADDS attempts.
// Worlds come from the harness (rpc-failover-548r15.harness.ts): every host's behaviour is a pure function of (seed, host, step, method,
// ordinal), the clock is virtual, every step starts at an absolute time. A "step" is one keeper cycle: read, fan-out vet, blockhash, send.
// A push LANDS when a send is served 200 with a blockhash that is real and <= 150 slots old when the host serves it.
const world = (p0: Partial<Host>, fbs: Array<Partial<Host>>, over: Partial<World> = {}): World => ({
  seed: 7,
  segs: [{ at: 0, rate: 2.5 }],
  spacingMs: 30_000,
  steps: 40,
  p0: { ...honest(), ...p0 },
  fbs: fbs.map((f) => ({ ...honest(), ...f })),
  ...over,
});
const count = (xs: Array<{ landed: boolean; via: string }>, via?: string) => xs.filter((x) => x.landed && (via === undefined || x.via === via)).length;
const show = (x: unknown) => JSON.stringify(x);
const sameAsLone = async (w: World, what: string) => {
  const r = await check(w);
  assert.equal(r.invalid, false, `${what}: world overran its step`);
  assert.equal(r.diff, null, `${what}: ${show(r.diff)}`);
};

describe("548r15 F1: #0's own 429 retry does not depend on how long a fallback takes", () => {
  // #0 answers the first send of every step with a transient 429 (2 s cooldown) and lands the retry.
  for (const hangMs of [1_000, 1_999, 2_000, 2_001, 3_000, 5_000]) {
    it(`a fallback whose send hangs ${hangMs} ms and then fails: every push still lands via #0, as with no failover`, async () => {
      const w = world({ p429: 1, send429Second: 0 }, [{ pHang: 1, hangMs, hangMethods: ["sendTransaction"] }]);
      const fo = await runWorld(w, true);
      const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
      console.log(`F1 hang=${hangMs}: lone landed ${count(lone)} (via #0 ${count(lone, "#0")}) | failover landed ${count(fo)} (via #0 ${count(fo, "#0")})`);
      assert.equal(count(lone, "#0"), w.steps, "setup: a lone #0 lands every push after waiting out its 429");
      assert.equal(count(fo, "#0"), w.steps, `failover lost ${w.steps - count(fo, "#0")} pushes that a lone #0 lands`);
      await sameAsLone(w, `F1 hang=${hangMs}`);
    });
  }
  it("a fallback that hangs on every call (reads, vets, sends) does not cancel #0's retry either", async () => {
    const w = world({ p429: 1 }, [{ pHang: 1, hangMs: 4_000 }, { pHang: 1, hangMs: 5_000 }], { spacingMs: 120_000, steps: 12 });
    await sameAsLone(w, "all-hang fallbacks");
    assert.equal(count(await runWorld(w, true), "#0"), w.steps);
  });
});

describe("548r15 X10: a fallback's shorter 429 cooldown does not shorten #0's own wait", () => {
  it("#0 429s with a 2 s cooldown, the fallback 429s every call with Retry-After 1: the retry still waits for #0", async () => {
    const w = world({ p429: 1 }, [{ p429: 1, retryAfter: "1" }]);
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    console.log(`X10: lone landed ${count(lone)} | failover landed ${count(fo)} (via #0 ${count(fo, "#0")})`);
    assert.equal(count(lone, "#0"), w.steps, "setup");
    assert.equal(count(fo, "#0"), w.steps, "failover shortened #0's wait to the fallback's cooldown");
    await sameAsLone(w, "X10");
  });
  it("same with Retry-After on #0 of 2 s and the fallback's 3 s (a LONGER fallback cooldown does not stretch the wait past #0's)", async () => {
    const w = world({ p429: 1, retryAfter: "2" }, [{ p429: 1, retryAfter: "3" }]);
    await sameAsLone(w, "X10 longer");
    assert.equal(count(await runWorld(w, true), "#0"), w.steps);
  });
});

describe("548r15 NOTE 3: a fallback's failed send never replaces #0's own outcome", () => {
  it("after #0's 429 a fallback answers HTTP 200 + JSON-RPC error: the push is retried on #0 and lands, as with no failover", async () => {
    const w = world({ p429: 1 }, [{ pSendJsonErr: 1 }]);
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    console.log(`NOTE3: lone landed ${count(lone)} | failover landed ${count(fo)} (via #0 ${count(fo, "#0")})`);
    assert.equal(count(lone, "#0"), w.steps, "setup");
    assert.equal(count(fo, "#0"), w.steps, "the fallback's JSON-RPC send error cost pushes that #0 alone lands");
    await sameAsLone(w, "NOTE3");
  });
  it("when #0 429s again on the retry, #0's 429 is what comes back (so web3.js retries), not the fallback's 200 error", async () => {
    // #0: first send 429, retry 429 again; fallback: 200 + JSON-RPC error. Lone returns #0's 429 (HTTP429 -> not landed, via none).
    const w = world({ p429: 1, send429Second: 1 }, [{ pSendJsonErr: 1 }], { steps: 6 });
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    assert.deepEqual(fo.map((x) => x.landed), lone.map((x) => x.landed));
    assert.deepEqual(lone.map((x) => x.sendRes), Array(w.steps).fill("HTTP429"), "setup: a lone #0 hands its 429 back");
    assert.deepEqual(fo.map((x) => x.sendRes), lone.map((x) => x.sendRes), "the caller must get #0's 429, not the fallback's 200 + error");
    await sameAsLone(w, "NOTE3 double 429");
  });
  it("when #0 429s twice and the fallback answers 503, the caller still gets #0's 429 (web3.js retries a 429, not a 503)", async () => {
    const w = world({ p429: 1, send429Second: 1 }, [{ pSend5xx: 1 }], { steps: 6 });
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    assert.deepEqual(lone.map((x) => x.sendRes), Array(w.steps).fill("HTTP429"), "setup");
    assert.deepEqual(fo.map((x) => x.sendRes), lone.map((x) => x.sendRes));
  });
  it("a fallback that lands the push after #0's 429 still counts: fallbacks only add attempts (no push lost, none needed to wait)", async () => {
    const w = world({ p429: 1, send429Second: 1 }, [{}]);
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    assert.equal(count(lone), 0, "setup: a lone #0 that 429s twice lands nothing");
    assert.equal(count(fo), w.steps, "an honest fallback rescues every push");
  });
});

describe("548r15 blockhash: a fallback's blockhash is not used while #0's own short 429 can be waited out", () => {
  it("#0 429s getLatestBlockhash once per step, a fallback serves a made-up hash with a current slot: the push still lands (a lone #0 waits and gets a real one)", async () => {
    const w = world({ pBh429: 1 }, [{ bhLie: true }]);
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    assert.equal(count(lone, "#0"), w.steps, "setup");
    assert.equal(count(fo, "#0"), w.steps, `${w.steps - count(fo, "#0")} pushes were signed with a fallback's made-up blockhash`);
    await sameAsLone(w, "blockhash 429");
  });
  it("when #0's retry is also refused (a long Retry-After), the fallback's blockhash is used by the requests that find #0 in that cooldown (fallbacks still add attempts)", async () => {
    // a long Retry-After (above rateLimitWaitMaxMs): #0 cannot be waited for. r19 (council keeper548-r18 #1): the request that got #0's own 429
    // gets it back at once, as from a lone #0 (web3.js retries it; this harness has no caller retry, so that step does not land here; with the
    // real web3.js caller it is served on the retry: rpc-failover-548r19.test.ts "trade-off kept"). The requests that FIND #0 in that cooldown
    // (a lone #0 fails them) are served by the fallback at once. (Was: 30 s spacing, every step served by the fallback in the same fetch.)
    const w2 = world({ pBh429: 1, retryAfter: "30" }, [{}], { steps: 4, spacingMs: 10_000 });
    const fo = await runWorld(w2, true);
    assert.deepEqual(fo.map((x) => x.landed), [false, true, true, false], "steps 1 and 4 get #0's own 30 s 429; steps 2-3 find #0 cooling");
    assert.equal(count(fo), 2, "an honest fallback must still serve the blockhash when #0 cannot be waited for");
  });
});

describe("548r15 F2: a fallback's vet never strikes, demotes or re-vets #0", () => {
  // #0's getSlot / getGenesisHash fail at random per step (no block time, so no floor is ever set); the only fallback disagrees (5000 slots ahead)
  // and has no block time. Before r15 every fallback vet probed #0 and a failed probe struck / demoted it (r14 C10: 47 vs 16 demotions at p=.35).
  for (const p of [0.2, 0.35, 0.5]) {
    it(`#0 getSlot fails with p=${p}: #0's strikes, demotions and pushes are those of a lone #0`, async () => {
      const w = world({ noBlockTime: true, pSlotFail: p }, [{ noBlockTime: true, slotOffset: 5_000 }], { spacingMs: 10_000, steps: 360 });
      const fo = await runWorld(w, true);
      const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
      const downs = (xs: typeof lone) => xs.filter((x) => /endpoint #0 .* DOWN/.test(x.events)).length;
      console.log(`F2 p=${p}: lone DOWN steps ${downs(lone)} landed via #0 ${count(lone, "#0")} | failover DOWN steps ${downs(fo)} landed via #0 ${count(fo, "#0")}`);
      assert.equal(downs(fo), downs(lone), "#0 demotions differ");
      await sameAsLone(w, `F2 p=${p}`);
    });
  }
  it("two fallbacks that both lack block times and disagree (floor stays unset) leave #0 alone as well", async () => {
    const w = world({ noBlockTime: true, pSlotFail: 0.3 }, [{ noBlockTime: true, slotOffset: 5_000 }, { noBlockTime: true, slotOffset: -400 }], { spacingMs: 10_000, steps: 240 });
    await sameAsLone(w, "floor-null pair");
  });
});

describe("548r15 structure: #0's own chain speed, observation time and failure state come only from #0", () => {
  it("a fallback that agrees with #0 at the first vet does not hand #0 an own chain speed earlier than a lone #0 would have it", async () => {
    const w = world({}, [{}], { steps: 3, segs: [{ at: 0, rate: 4.2 }] });
    await sameAsLone(w, "ownRate");
  });
  it("an intermittently failing #0 (blockhash and send fail, reads succeed) is never demoted because a fallback is active: its streak is ended by the same reads", async () => {
    // Lone: read ok (streak 0), blockhash fails (1), send fails (2), next step's read ends the streak: never 3, never DOWN. With a fallback serving
    // the failed blockhash, #0 stays verified; if reads then skipped #0 (fallback active) the streak would reach 3 and demote it.
    const w = world({ pHang: 1, hangMs: 1_000, hangMethods: ["getLatestBlockhash", "sendTransaction"] }, [{}], { steps: 12, spacingMs: 5_000 }); // steps closer than slotCheckIntervalMs: no vet resets the streak, only the reads do
    const fo = await runWorld(w, true);
    assert.equal(fo.filter((x) => /endpoint #0 .* DOWN/.test(x.events)).length, 0, "#0 was demoted only because a fallback was active");
    await sameAsLone(w, "streak");
  });
});

// ── white-box: what a fallback's flow may and may not do to #0's own state ─────────────────────────────────────────────
const P = "https://primary.example.com/";
const F1 = "https://fallback1.example.com/";
const F2 = "https://fallback2.example.com/";
const T0 = 5_000_000;
type Mode = { genesis?: "ok" | "err" | "other" | "429"; slot?: "ok" | "err" | "garbage"; hangSlotMs?: number; quota?: boolean };
function mini(hosts: Record<string, Mode>, urls: string[]) {
  const clk = { t: T0 };
  const calls: Array<{ url: string; method: string; at: number }> = [];
  const base: FetchLike = async (input, init) => {
    const url = String(input);
    const m = JSON.parse(String(init?.body)).method as string;
    calls.push({ url, method: m, at: clk.t });
    const h = hosts[url] ?? {};
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
    if (h.quota) return new Response("max usage reached", { status: 429 });
    if (m === "getGenesisHash") {
      if (h.genesis === "err") throw new Error("ECONNRESET");
      if (h.genesis === "429") return new Response("slow down", { status: 429 });
      return ok(h.genesis === "other" ? GENESIS_HASH.mainnet : GENESIS_HASH.devnet);
    }
    if (m === "getSlot") {
      if (h.hangSlotMs) {
        await new Promise((r) => setImmediate(r));
        clk.t += h.hangSlotMs;
        throw new Error("This operation was aborted");
      }
      if (h.slot === "err") throw new Error("ECONNRESET");
      if (h.slot === "garbage") return ok("nope");
      return ok(500_000_000 + Math.floor((clk.t - T0) / 400));
    }
    if (m === "getBlockTime") return ok(Math.floor(clk.t / 1000) - 8);
    if (m === "getRecentPerformanceSamples") return ok([{ slot: 1, numSlots: 150, numTransactions: 1, samplePeriodSecs: 60 }]);
    return ok(`ok:${url}`);
  };
  const f = new RpcFailover({ cluster: "devnet", urls, base, now: () => clk.t, log: () => undefined, sleep: async (ms) => { clk.t += ms; }, rateLimitJitterMs: 0 });
  const e0 = () => (f as unknown as { eps: Array<Record<string, unknown>> }).eps[0];
  const vet = (i: number) => (f as unknown as { vet(e: unknown): Promise<boolean> }).vet((f as unknown as { eps: unknown[] }).eps[i]);
  const call = async (method: string) => (await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) })).status;
  return { f, clk, calls, e0, vet, call };
}
const ownState = (e: Record<string, unknown>) => JSON.stringify(["refused", "genesisOk", "verified", "confirmed", "downUntil", "rlUntil", "backoffExp", "probeFailures", "consecutiveFailures", "lastError", "lastVetAt", "rateLimitedCount", "slot", "slotAt", "ownRate", "ownRateAt"].map((k) => [k, e[k]]));

describe("548r15 F2 (white-box): a fallback's vet only READS #0", () => {
  // The fallback (#1) is vetted BEFORE #0 has ever been (no floor yet), so it probes #0 as a peer. Whatever #0 answers, #0's state is untouched.
  const cases: Array<[string, Mode]> = [
    ["#0's getGenesisHash fails (network)", { genesis: "err" }],
    ["#0's getGenesisHash answers 429", { genesis: "429" }],
    ["#0's genesis is another cluster's", { genesis: "other" }],
    ["#0's getSlot fails (network)", { slot: "err" }],
    ["#0's getSlot answers garbage", { slot: "garbage" }],
    ["#0 answers everything correctly", {}],
    ["#0 is out of quota", { quota: true }],
  ];
  for (const [name, p0] of cases) {
    it(`${name}: #0's own state is exactly what it was before the fallback's vet`, async () => {
      const m = mini({ [P]: p0, [F1]: {} }, [P, F1]);
      const before = ownState(m.e0());
      await m.vet(1);
      assert.equal(ownState(m.e0()), before, `a fallback's vet changed #0: ${ownState(m.e0())}`);
    });
  }
});

describe("548r15 F1 (white-box): a request that FINDS #0 cooling from another request's 429 waits for it too", () => {
  it("push B arrives while push A is waiting out #0's 429 and the only fallback is out of quota: B lands via #0, as for a lone #0", async () => {
    let launched: Promise<number> | null = null;
    let sends = 0;
    const clk = { t: T0 };
    const hits: string[] = [];
    const base: FetchLike = async (input, init) => {
      const url = String(input);
      const m = JSON.parse(String(init?.body)).method as string;
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (url === F1) return new Response("max usage reached", { status: 429 });
      if (m === "getGenesisHash") return ok(GENESIS_HASH.devnet);
      if (m === "getSlot") return ok(500_000_000 + Math.floor((clk.t - T0) / 400));
      if (m === "getBlockTime") return ok(Math.floor(clk.t / 1000) - 8);
      if (m === "getRecentPerformanceSamples") return ok([{ slot: 1, numSlots: 150, numTransactions: 1, samplePeriodSecs: 60 }]);
      if (m === "sendTransaction") {
        sends++;
        hits.push(`send#${sends}`);
        if (sends === 1) return new Response("Too many requests for a specific RPC call", { status: 429 });
      }
      return ok("sig");
    };
    const send = async () => (await f.fetch(P, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [] }) })).status;
    const f: RpcFailover = new RpcFailover({
      cluster: "devnet", urls: [P, F1], base, now: () => clk.t, log: () => undefined, rateLimitJitterMs: 0,
      sleep: async (ms) => {
        if (launched === null) {
          launched = send(); // push B starts while A is waiting: #0 is cooling from A's 429
          await launched;
        }
        clk.t += ms;
      },
    });
    assert.equal(await send(), 200, "push A lands after waiting out its 429");
    assert.equal(await launched, 200, "push B found #0 cooling, the fallback out of quota: it must wait for #0 and land");
  });
});

describe("548r15 structure (white-box)", () => {
  it("fan-out reports a demoted #0 from its stored state and sends it no request", async () => {
    const m = mini({ [P]: { quota: true }, [F1]: {} }, [P, F1]);
    await m.call("getBalance"); // #0 spent quota -> markDown; F1 serves; active = #1
    assert.equal(m.e0().verified, false);
    m.clk.t += 10_000; // its cooldown is over, so a usable() would re-vet it
    const before = m.calls.filter((c) => c.url === P).length;
    const r = await m.f.fanoutEndpoints();
    assert.equal(m.calls.filter((c) => c.url === P).length, before, "fan-out vetted #0");
    assert.equal(r.find((x) => x.url === P)?.ok, false);
  });
  it("a fallback that agrees at the first vet costs #0 no more chain-speed requests than a lone #0 makes (one)", async () => {
    const lone = mini({ [P]: {} }, [P]);
    await lone.call("getBalance");
    const fo = mini({ [P]: {}, [F1]: {} }, [P, F1]);
    await fo.call("getBalance");
    const n = (m: ReturnType<typeof mini>) => m.calls.filter((c) => c.url === P && c.method === "getRecentPerformanceSamples").length;
    assert.equal(n(lone), 1, "setup");
    assert.equal(n(fo), 1);
  });
  it("#0's slot observation time is when #0 answered, not when a slow fallback's probe came back", async () => {
    const m = mini({ [P]: {}, [F1]: {}, [F2]: { hangSlotMs: 4_000 } }, [P, F1, F2]);
    assert.equal(await m.call("getBalance"), 200); // first vet of #0 (no floor): peers are probed in parallel, F2's getSlot hangs 4 s
    assert.ok(m.clk.t >= T0 + 4_000, "setup: the hang moved the keeper's clock");
    assert.equal(m.e0().slotAt, T0, `#0's observation was stamped ${(m.e0().slotAt as number) - T0} ms after it answered`);
  });
});
