/**
 * J12 r3 F1 (live 10 Dec): after a ~15 h RPC outage five engine clocks sat 180k-304k slots behind. One "failed to get
 * recent blockhash" parked a market's catch-up for up to 5 min (5 s doubling to 300 s), markets were caught up in registry
 * order, and every market fetched its own blockhash (3 RPC calls per market per tick on a rate-limited endpoint).
 * Now: an RPC failure backs off 15 s doubling to 120 s (reset on success); the furthest-behind market goes first; one
 * blockhash per tick, and a failed blockhash read ends the tick's catch-up pass (no per-market hammering).
 * A simulation REFUSAL keeps its own 5 s .. 300 s ladder (pinned in commit-crank.test.ts (b)).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { CATCHUP_RPC_BACKOFF_MAX_MS, CATCHUP_RPC_BACKOFF_MIN_MS, ClockKeeper, NEAR_STALE_FACTOR, NEAR_STALE_RPC_RETRY_MS, catchupOrder, resetCommitCrankState } from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";
import { WRAPPER_PROGRAM_ID } from "../program-ids.ts";

const here = dirname(fileURLToPath(import.meta.url));
const solBytes = (): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", "sol-4107.b64"), "utf8").trim(), "base64"));
const OFF = { maxAccrualDt: 742, mark: 1550, markSlot: 1558, target: 2423, effective: 2431, slotLast: 2447 } as const;
function marketBytes(slotLast: bigint, maxDt = 100n): Uint8Array {
  const d = solBytes();
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  dv.setBigUint64(OFF.slotLast, slotLast, true);
  dv.setBigUint64(OFF.maxAccrualDt, maxDt, true);
  for (const o of [OFF.mark, OFF.target, OFF.effective]) dv.setBigUint64(o, 50n, true);
  dv.setBigUint64(OFF.markSlot, slotLast, true);
  return d;
}
const pk = (): PublicKey => Keypair.generate().publicKey;
const SLOT = 1_000_000;

function setup(lags: number[], maxDts: bigint[] = []) {
  const program = pk();
  const ms = lags.map((lag, i) => ({ market: pk(), anchor: pk(), label: `M${i}`, lag, maxDt: maxDts[i] ?? 100n }));
  const st = { blockhashCalls: 0, blockhashErr: null as unknown, simulated: 0, sentMarkets: [] as string[] };
  const conn = {
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      return {
        context: { slot: SLOT },
        value: keys.map((k) => {
          const m = ms.find((x) => x.market.equals(k))!;
          return { owner: program, data: Buffer.from(marketBytes(BigInt(SLOT - m.lag), m.maxDt)), lamports: 1, executable: false };
        }),
      };
    },
    async getLatestBlockhash() {
      st.blockhashCalls++;
      if (st.blockhashErr) throw st.blockhashErr;
      return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
    },
    async simulateTransaction() {
      st.simulated++;
      return { value: { err: null } };
    },
    async sendRawTransaction(raw: Buffer) {
      const ix = Transaction.from(raw).instructions.find((i) => i.programId.equals(WRAPPER_PROGRAM_ID))!;
      st.sentMarkets.push(ms.find((m) => ix.keys.some((k) => k.pubkey.equals(m.market)))!.label);
      return "sig";
    },
  };
  const cfg: CommitCrankConfig = {
    commitOnPush: true,
    clockKeeper: true,
    anchors: new Map(ms.map((m) => [m.market.toBase58(), m.anchor])),
    tickMs: 2000,
    catchupSlots: 60n,
    commitLagAlertSlots: 25n,
    clockLagAlertSlots: 150n,
    commitCooldownMs: 300_000,
    dryRun: false,
  };
  const clock = { t: 1_700_000_000_000 };
  const ck = new ClockKeeper(
    { conn: conn as never, keeper: Keypair.generate(), programId: program, markets: () => ms.map((m) => ({ marketAddress: m.market.toBase58(), label: m.label })), now: () => clock.t, sleep: async () => {}, log: () => {} },
    cfg,
  );
  return { st, ck, clock };
}

describe("J12 r3 F1: clock-keeper catch-up after an RPC outage", () => {
  beforeEach(() => resetCommitCrankState());

  it("constants: RPC-failure backoff 15 s .. 120 s; near-stale band 4 x max_accrual_dt", () => {
    assert.equal(CATCHUP_RPC_BACKOFF_MIN_MS, 15_000);
    assert.equal(CATCHUP_RPC_BACKOFF_MAX_MS, 120_000);
    assert.equal(NEAR_STALE_FACTOR, 4n);
  });

  it("catchupOrder boundary: lag == 4 x maxDt is near, 4 x maxDt + 1 is backlog", () => {
    const xs = [{ id: "far", lag: 401n, maxDt: 100n }, { id: "edge", lag: 400n, maxDt: 100n }];
    assert.deepEqual(catchupOrder(xs).map((x) => x.id), ["edge", "far"]);
    const ys = [{ id: "b1", lag: 1_000n, maxDt: 100n }, { id: "b2", lag: 9_000n, maxDt: 100n }, { id: "n1", lag: 300n, maxDt: 100n }, { id: "n2", lag: 70n, maxDt: 100n }];
    assert.deepEqual(catchupOrder(ys).map((x) => x.id), ["n2", "n1", "b2", "b1"]);
  });

  it("backlog (beyond the near-stale band) is caught up furthest-behind first; a near-stale market goes before it", async () => {
    // maxDt 100 -> near-stale band = lag <= NEAR_STALE_FACTOR * 100; M2 (200) is near, the rest are backlog
    const { st, ck } = setup([5_000, 300_000, 200, 250_000]);
    await ck.tick();
    assert.deepEqual(st.sentMarkets, ["M2", "M1", "M3", "M0"]);
  });

  it("lead's case: SOL near the stale threshold + 5 markets far behind -> SOL is served FIRST (a tradable market never goes stale)", async () => {
    // SOL: maxDt 500, lag 450 (inside its threshold but due); the five: maxDt 110, 150k-300k behind (live 10 Dec shape)
    const { st, ck } = setup([180_000, 300_000, 450, 220_000, 150_000, 260_000], [110n, 110n, 500n, 110n, 110n, 110n]);
    await ck.tick();
    assert.equal(st.sentMarkets[0], "M2", "SOL first");
    assert.deepEqual(st.sentMarkets, ["M2", "M1", "M5", "M3", "M0", "M4"], "then the backlog furthest first");
  });

  it("several near-stale markets: smallest lag first; a market just past its threshold is still in the near band", async () => {
    // maxDt 100: A 350 (past threshold, near), B 90 (within, but due because > catchupSlots 60), C 1_000 (backlog)
    const { st, ck } = setup([350, 90, 1_000]);
    await ck.tick();
    assert.deepEqual(st.sentMarkets, ["M1", "M0", "M2"]);
  });

  it("one blockhash read per tick for all due markets", async () => {
    const { st, ck } = setup([5_000, 300_000, 200, 250_000]);
    await ck.tick();
    assert.equal(st.sentMarkets.length, 4);
    assert.equal(st.blockhashCalls, 1);
  });

  it("a failed blockhash read ends the tick's pass (1 call, nothing simulated) and parks each due market 15 s, not 5 min", async () => {
    const { st, ck, clock } = setup([5_000, 300_000]);
    st.blockhashErr = new Error("429 Too Many Requests");
    await ck.tick();
    assert.equal(st.blockhashCalls, 1);
    assert.equal(st.simulated, 0);
    const until = Object.values((ck.health() as { markets: Record<string, { backoffUntil: string | null }> }).markets).map((m) => m.backoffUntil);
    st.blockhashErr = null;
    clock.t += 14_999;
    await ck.tick();
    assert.equal(st.sentMarkets.length, 0, "inside 15 s: parked");
    clock.t += 1;
    await ck.tick();
    assert.deepEqual(st.sentMarkets, ["M1", "M0"], "at 15 s both retry, furthest first");
    assert.equal(until.length, 2);
  });

  it("RPC-failure backoff doubles 15 -> 30 -> 60 -> 120 s, capped at 120 s, and a success resets it", async () => {
    const { st, ck, clock } = setup([300_000]);
    st.blockhashErr = new Error("fetch failed");
    await ck.tick();
    assert.equal(st.blockhashCalls, 1);
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      // the wait (1 s steps) until the next attempt; every attempt fails again
      let w = 0;
      const b: number = st.blockhashCalls;
      while (st.blockhashCalls === b) {
        clock.t += 1_000;
        w += 1_000;
        await ck.tick();
        if (w > 400_000) assert.fail("never retried");
      }
      waits.push(w);
    }
    assert.deepEqual(waits.slice(0, 5), [15_000, 30_000, 60_000, 120_000, 120_000]);
    st.blockhashErr = null;
    clock.t += 120_000;
    await ck.tick();
    assert.equal(st.sentMarkets.length, 1, "recovered");
    await ck.tick();
    assert.equal(st.sentMarkets.length, 2, "success reset the backoff: next tick catches up again");
  });

  it("a near-stale market's RPC failure retries after a flat 4 s (no 15-120 s ladder); a backlog market in the same pass gets 15 s", async () => {
    assert.equal(NEAR_STALE_RPC_RETRY_MS, 4_000);
    const { st, ck, clock } = setup([450, 300_000], [500n, 110n]);
    st.blockhashErr = new Error("429 Too Many Requests");
    await ck.tick(); // failure 1: near parked 4 s, backlog 15 s
    clock.t += 4_000;
    await ck.tick(); // failure 2 (near only is due): still a flat 4 s, no doubling
    assert.equal(st.blockhashCalls, 2);
    st.blockhashErr = null;
    clock.t += 3_999;
    await ck.tick();
    assert.equal(st.sentMarkets.length, 0, "inside 4 s of the 2nd failure: nothing");
    clock.t += 1;
    await ck.tick();
    assert.deepEqual(st.sentMarkets, ["M0"], "near market served at 4 s; the backlog market is still inside its 15 s");
    clock.t += 7_000; // 15 s after failure 1
    await ck.tick();
    assert.deepEqual(st.sentMarkets.slice(-2), ["M0", "M1"]);
  });
});
