// RC29-2 / RC29-4 (rc-longtail-fc findings 2 and 5), loop level: drives the REAL runCycle with fake connections.
// RC29-2: the heartbeat reads the market at "confirmed", carries the confirmed mark with exactly the confirmed nonce + 1 (the
// pusher must not re-read / bump it from its "processed" read), and is skipped while an own push is not yet confirmed.
// RC29-4: a withheld, heartbeated asset with no fresh push for >= 2 h raises the critical `lt1-withhold-aged` alert.
// Boot switches are set BEFORE keeper-loop.ts is imported (read once at import, as in production).
process.env.KEEPER_V22_PUSH_HELD_FLAG = "on";
delete process.env.KEEPER_HELD_MARK_WITHHOLD;
delete process.env.KEEPER_LT1_HEARTBEAT_SLOTS;
delete process.env.KEEPER_LT1_WITHHOLD_ALERT_MIN;

import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { deriveDepthSource, DEPTH_SOURCE_ACCOUNT_LEN } from "./depth-source.ts";
import { WRAPPER_PROGRAM_ID, noteSentObservationSequenceForTest, parsePushAuthMarkGenerationFields } from "./auth-mark-pusher.ts";
import type { LoopState, LoopConfig } from "./keeper-loop.ts";
import type { MarketEntry } from "./registry.ts";
import { lt1Market } from "./lt1-heartbeat-fixture.ts";

const { runCycle } = await import("./keeper-loop.ts");
const NOW_SLOT = 100_000;
const SEQ = 500n; // on-chain oracle_observation at "confirmed"
const rk = () => Keypair.generate().publicKey;
const PUMP = rk();
function pinAccount(pool: PublicKey, assetIndex = 0): Buffer {
  const b = Buffer.alloc(DEPTH_SOURCE_ACCOUNT_LEN);
  b.writeBigUInt64LE(0x5045_5243_5631_3600n, 0);
  b.writeUInt16LE(19, 8);
  b[10] = 16;
  const body = b.subarray(16);
  rk().toBuffer().copy(body, 0);
  PUMP.toBuffer().copy(body, 32);
  pool.toBuffer().copy(body, 64);
  for (const off of [96, 128, 160, 192]) rk().toBuffer().copy(body, off);
  body.writeBigUInt64LE(1n, 224);
  body.writeUInt16LE(assetIndex, 240);
  body[242] = 6; body[243] = 9; body[244] = 1; body[245] = 1; body[247] = 1;
  return b;
}
const acct = (data: Buffer | Uint8Array, owner: PublicKey) => ({ data: Buffer.from(data), owner, lamports: 1, executable: false });

/** devnet fake: the market answers `confirmed` at "confirmed"/"finalized" and `processed` otherwise; reads are logged with their commitment. */
function devnetConn(marketAddr: string, pin: Buffer, confirmed: Uint8Array, processed: Uint8Array) {
  const pda = deriveDepthSource(WRAPPER_PROGRAM_ID, new PublicKey(marketAddr)).toBase58();
  const reads: Array<{ keys: string[]; commitment: string }> = [];
  return {
    reads,
    conn: {
      rpcEndpoint: "fake://devnet",
      async getMultipleAccountsInfo(keys: PublicKey[], c?: unknown) {
        const commitment = typeof c === "string" ? c : ((c as { commitment?: string } | undefined)?.commitment ?? "default");
        reads.push({ keys: keys.map((k) => k.toBase58()), commitment });
        const m = commitment === "confirmed" || commitment === "finalized" ? confirmed : processed;
        return keys.map((x) => (x.toBase58() === pda ? acct(pin, WRAPPER_PROGRAM_ID) : x.toBase58() === marketAddr ? acct(m, WRAPPER_PROGRAM_ID) : null));
      },
      async getAccountInfo(): Promise<never> { throw new Error("authority read unavailable"); },
      async getSlot() { return NOW_SLOT; },
      async getBalance() { return 10_000_000_000; },
      async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }; },
    } as never,
  };
}
const mainnetConn = { rpcEndpoint: "fake://mainnet", async getMultipleAccountsInfo(keys: PublicKey[]) { return keys.map(() => null); },
  async getMultipleAccountsInfoAndContext(keys: PublicKey[]) { return { context: { slot: 1 }, value: keys.map(() => null) }; }, async getAccountInfo() { return null; } } as never;
const cfg: LoopConfig = { intervalMs: 1000, healthPort: 0, healthBind: "127.0.0.1", dryRun: true, minKeeperBalanceLamports: 1, balanceCheckIntervalMs: 60_000 } as LoopConfig;
function mkState(): LoopState {
  return {
    startedAt: Date.now(), lastCycleAt: null, cycleCount: 1, timeoutCount: 0, tickPublisher: { publish() {} } as never, lastSuccessfulPushAt: null,
    consecutiveBatchReadFailures: 0, wallet: { balanceLamports: null } as never, lastBatchReadError: null, cycleAttempted: 0, cycleGated: 0, cycleGatedAll: false,
    cyclePushed: 0, zeroPushStreak: 0, terminalMarkets: new Set(), landedThisCycle: new Set(), stats: new Map(),
  } as unknown as LoopState;
}
/** A DEX-pinned market whose price push is withheld (LT-2 pin mismatch), run for `cycles` cycles on one state. */
async function run(confirmed: Uint8Array, processed: Uint8Array, opts: { prep?: (market: string) => void; cycles?: number } = {}) {
  const marketAddr = rk().toBase58(), source = rk().toBase58();
  opts.prep?.(marketAddr);
  const state = mkState();
  const registry = { markets: [{ label: "LT1/RC29", marketAddress: marketAddr, poolAddress: source, dexType: "pumpswap", assetIndex: 0, symbol: "T" } as unknown as MarketEntry] } as never;
  const dev = devnetConn(marketAddr, pinAccount(rk()), confirmed, processed);
  const realWarn = console.warn, realErr = console.error, realLog = console.log;
  console.warn = console.error = console.log = () => undefined;
  try {
    for (let i = 0; i < (opts.cycles ?? 1); i++) await runCycle(mainnetConn, dev.conn, Keypair.generate(), registry, new Map() as never, state, cfg);
  } finally { console.warn = realWarn; console.error = realErr; console.log = realLog; }
  return { state, marketAddr, reads: dev.reads };
}

test("fixture: the oracle_observation written by lt1Market is the one the pusher parses", () => {
  assert.equal(parsePushAuthMarkGenerationFields(lt1Market(1n, 1n, 0n, SEQ), 0)?.observationSequence, SEQ + 1n);
});

test("RC29-2 loop: heartbeat = the CONFIRMED mark with exactly the confirmed nonce + 1, though processed shows a newer push", async () => {
  // confirmed: mark 4242 at nonce 500, no push for 1,000 slots. processed: a newer push (mark 9999, nonce 505) not yet confirmed.
  const confirmed = lt1Market(4_242n, BigInt(NOW_SLOT - 1_000), 0n, SEQ);
  const processed = lt1Market(9_999n, BigInt(NOW_SLOT - 1), 0n, SEQ + 5n);
  const { state, marketAddr, reads } = await run(confirmed, processed);
  const hb = state.lt1Heartbeat;
  assert.ok(hb, "a heartbeat is due on the confirmed view");
  assert.equal(hb.sent, 1);
  assert.deepEqual(hb.lastItems, [{ key: marketAddr, markE6: "4242", seq: String(SEQ + 1n) }], "confirmed mark, confirmed nonce + 1");
  assert.deepEqual(hb.lastSentSeqs, [String(SEQ + 1n)], "the pusher sends that exact nonce (not processed + 1 = 506)");
  assert.ok(reads.some((r) => r.keys.includes(marketAddr) && r.commitment === "confirmed"), "the liveness read is at confirmed");
});

test("RC29-2 loop: an own push the confirmed read does not show yet (sent nonce > confirmed) -> no heartbeat", async () => {
  const confirmed = lt1Market(4_242n, BigInt(NOW_SLOT - 1_000), 0n, SEQ);
  const { state } = await run(confirmed, confirmed, { prep: (m) => noteSentObservationSequenceForTest(`${m}:0`, SEQ + 1n) });
  assert.equal(state.lt1Heartbeat, undefined, "own push in flight: skip");
});

test("RC29-2 loop: control - our last sent push is confirmed (sent == confirmed nonce) -> heartbeat", async () => {
  const confirmed = lt1Market(4_242n, BigInt(NOW_SLOT - 1_000), 0n, SEQ);
  const { state } = await run(confirmed, confirmed, { prep: (m) => noteSentObservationSequenceForTest(`${m}:0`, SEQ) });
  assert.equal(state.lt1Heartbeat?.sent, 1);
  assert.deepEqual(state.lt1Heartbeat?.lastSentSeqs, [String(SEQ + 1n)]);
});

test("RC29-4 loop: withheld + heartbeated with no fresh push for 2 h (18,000 slots) -> critical lt1-withhold-aged; 1 h -> none", async () => {
  const old = lt1Market(4_242n, BigInt(NOW_SLOT - 18_000), 0n, SEQ);
  const r1 = await run(old, old, { cycles: 2 });
  assert.deepEqual(r1.state.lt1WithholdAged, ["LT1/RC29"], "2 h withheld: alert");
  const recent = lt1Market(4_242n, BigInt(NOW_SLOT - 9_000), 0n, SEQ);
  const r2 = await run(recent, recent, { cycles: 2 });
  assert.deepEqual(r2.state.lt1WithholdAged, [], "1 h withheld: no alert");
});
