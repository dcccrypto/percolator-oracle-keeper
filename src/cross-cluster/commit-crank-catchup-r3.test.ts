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
import { ClockKeeper, NEAR_STALE_FACTOR, TICK_BACKOFF_MAX_MS, catchupOrder, resetCommitCrankState } from "./commit-crank.ts";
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
  const st = { readErr: null as unknown, blockhashCalls: 0, blockhashErr: null as unknown, simulated: 0, sentMarkets: [] as string[], attempted: [] as string[], sendErrFor: new Set<string>() };
  const conn = {
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      if (st.readErr) throw st.readErr;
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
      const label = ms.find((m) => ix.keys.some((k) => k.pubkey.equals(m.market)))!.label;
      st.attempted.push(label);
      if (st.sendErrFor.has(label)) throw new Error("rpc-degraded: all devnet RPC endpoints are down");
      st.sentMarkets.push(label);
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
  return { st, ck, clock, conn, cfg, program, ms };
}

describe("J12 r3 F1: clock-keeper catch-up after an RPC outage", () => {
  beforeEach(() => resetCommitCrankState());

  it("constants: near-stale band 4 x max_accrual_dt", () => {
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

  it("a failed blockhash read ends the pass (1 call, nothing simulated); the tick does not fail (no loop backoff) and NO market is parked", async () => {
    const { st, ck } = setup([5_000, 300_000]);
    st.blockhashErr = new Error("429 Too Many Requests");
    await ck.tick();
    assert.equal(st.blockhashCalls, 1);
    assert.equal(st.simulated, 0);
    const parked = Object.values((ck.health() as { markets: Record<string, { backoffUntil: string | null }> }).markets).filter((m) => m.backoffUntil !== null);
    assert.equal(parked.length, 0, "an endpoint failure is not a market's fault");
    st.blockhashErr = null;
    await ck.tick();
    assert.deepEqual(st.sentMarkets, ["M1", "M0"], "the very next tick serves both");
  });

  it("a send failure ends the pass at that market (later markets are not tried on a failing endpoint); nobody is parked; the next tick serves all in order", async () => {
    // live 10 Dec 18:14-18:44 (5ac5296): a per-market 15-120 s ladder parked the backlog after the near markets used the
    // few calls that succeeded; PUMP/GATO/GLITCH/PENGU grew for 25 min. An endpoint failure now costs a tick, not a market.
    const { st, ck } = setup([450, 300_000, 250_000], [500n, 110n, 110n]);
    st.sendErrFor.add("M1");
    await ck.tick();
    assert.deepEqual(st.attempted, ["M0", "M1"], "M2 not tried after M1's endpoint failure");
    assert.deepEqual(st.sentMarkets, ["M0"]);
    st.sendErrFor.clear();
    await ck.tick();
    assert.deepEqual(st.sentMarkets, ["M0", "M0", "M1", "M2"]);
  });

  it("a simulation REFUSAL is market-specific: that market backs off (5 s ladder), the pass continues to the next market", async () => {
    const { st, ck } = setup([300_000, 250_000]);
    const conn = (ck as unknown as { d: { conn: { simulateTransaction: () => Promise<unknown> } } }).d.conn;
    let k = 0;
    conn.simulateTransaction = async () => {
      st.simulated++;
      return { value: { err: k++ === 0 ? { InstructionError: [1, { Custom: 5 }] } : null } };
    };
    await ck.tick();
    assert.deepEqual(st.sentMarkets, ["M1"], "M0 refused, M1 still served");
  });

  it("tick backoff (a failed market read) is 2 s, 4 s, 8 s, then capped at 8 s (was 60 s: live 18:50-19:00 on 21ed8cb, 22 ticks in 10 min, SOL lag 653 > 500)", async () => {
    assert.equal(TICK_BACKOFF_MAX_MS, 8_000);
    const naps: number[] = [];
    const { st, conn, cfg, program, ms } = setup([450], [500n]);
    st.readErr = new Error("429 Too Many Requests");
    let ck2: ClockKeeper | null = null;
    ck2 = new ClockKeeper(
      { conn: conn as never, keeper: Keypair.generate(), programId: program, markets: () => ms.map((m) => ({ marketAddress: m.market.toBase58(), label: m.label })), log: () => {},
        sleep: async (ms2: number) => { naps.push(ms2); if (naps.length >= 6) ck2!.stop(); } },
      cfg,
    );
    await ck2.run();
    assert.deepEqual(naps, [2_000, 4_000, 8_000, 8_000, 8_000, 8_000]);
  });
});
