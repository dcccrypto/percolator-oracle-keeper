import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { check, honest, runWorld, type Host, type World } from "./rpc-failover-548r15.harness.ts";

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
    await sameAsLone(w, "NOTE3 double 429");
  });
  it("a fallback that lands the push after #0's 429 still counts: fallbacks only add attempts (no push lost, none needed to wait)", async () => {
    const w = world({ p429: 1, send429Second: 1 }, [{}]);
    const fo = await runWorld(w, true);
    const lone = await runWorld(w, false, undefined, fo.map((x) => x.starts));
    assert.equal(count(lone), 0, "setup: a lone #0 that 429s twice lands nothing");
    assert.equal(count(fo), w.steps, "an honest fallback rescues every push");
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
  it("a hanging fallback probe does not move #0's slot observation time", async () => {
    const w = world({ noBlockTime: true }, [{ pHang: 1, hangMs: 4_000, hangMethods: ["getSlot"] }], { spacingMs: 60_000, steps: 6 });
    await sameAsLone(w, "slotAt");
  });
});
