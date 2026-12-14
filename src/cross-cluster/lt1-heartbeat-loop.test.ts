// RC27-1, loop level: drives the REAL runCycle with fake connections. A DEX-pinned market whose push the keeper withholds
// (LT-2 pin mismatch) gets a HELD heartbeat of the on-chain mark once the chain shows no push for 400 slots, and none while
// it is live. A build that drops the wiring, ignores exit_live_slot or heartbeats unpinned markets fails here.
// Boot switches are set BEFORE keeper-loop.ts is imported (read once at import, as in production).
process.env.KEEPER_V22_PUSH_HELD_FLAG = "on";
delete process.env.KEEPER_HELD_MARK_WITHHOLD;
delete process.env.KEEPER_LT1_HEARTBEAT_SLOTS;

import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { deriveDepthSource, DEPTH_SOURCE_ACCOUNT_LEN } from "./depth-source.ts";
import { WRAPPER_PROGRAM_ID } from "./auth-mark-pusher.ts";
import type { LoopState, LoopConfig } from "./keeper-loop.ts";
import type { MarketEntry } from "./registry.ts";
import { lt1Market } from "./lt1-heartbeat-fixture.ts";

const { runCycle } = await import("./keeper-loop.ts");
const NOW_SLOT = 100_000;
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

/** devnet: the depth_src PDA answers `pin`, the market answers `market`; everything else is empty. */
function devnetConn(marketAddr: string, pin: Buffer | null, market: Uint8Array) {
  const pda = deriveDepthSource(WRAPPER_PROGRAM_ID, new PublicKey(marketAddr)).toBase58();
  const reads: string[][] = [];
  return {
    reads,
    conn: {
      rpcEndpoint: "fake://devnet",
      async getMultipleAccountsInfo(keys: PublicKey[]) {
        reads.push(keys.map((k) => k.toBase58()));
        return keys.map((x) => (x.toBase58() === pda && pin ? acct(pin, WRAPPER_PROGRAM_ID) : x.toBase58() === marketAddr ? acct(market, WRAPPER_PROGRAM_ID) : null));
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
async function cycle(pin: "mismatch" | "none", market: Uint8Array) {
  const marketAddr = rk().toBase58(), source = rk().toBase58();
  const state = mkState();
  const registry = { markets: [{ label: "LT1/HB", marketAddress: marketAddr, poolAddress: source, dexType: "pumpswap", assetIndex: 0, symbol: "T" } as unknown as MarketEntry] } as never;
  const dev = devnetConn(marketAddr, pin === "mismatch" ? pinAccount(rk()) : null, market);
  const realWarn = console.warn, realErr = console.error, realLog = console.log;
  console.warn = console.error = console.log = () => undefined;
  try { await runCycle(mainnetConn, dev.conn, Keypair.generate(), registry, new Map() as never, state, cfg); }
  finally { console.warn = realWarn; console.error = realErr; console.log = realLog; }
  const st = state.stats.get(marketAddr)!;
  return { state, st, marketAddr, reads: dev.reads };
}

test("loop: pinned market withheld (LT-2), no push on chain for > 400 slots -> one HELD heartbeat of the on-chain mark", async () => {
  const { state, st, marketAddr, reads } = await cycle("mismatch", lt1Market(4_242n, BigInt(NOW_SLOT - 1_000), 0n));
  assert.match(st.lastErrorMsg ?? "", /push withheld \(LT-2\)/, "setup: the price push is withheld");
  assert.ok(reads.some((r) => r.includes(marketAddr)), "liveness read of the market");
  assert.equal(state.lt1Heartbeat?.sent, 1);
  assert.deepEqual(state.lt1Heartbeat?.lastMarkets, [marketAddr]);
  assert.equal(state.cyclePushed, 0, "a heartbeat is not a price push");
  assert.equal(state.lastSuccessfulPushAt, null, "a heartbeat does not count as pricing liveness");
});

test("loop: a held push 100 slots ago (exit_live_slot) with an old last_good -> no heartbeat (liveness, not freshness)", async () => {
  const { state } = await cycle("mismatch", lt1Market(4_242n, BigInt(NOW_SLOT - 1_000), BigInt(NOW_SLOT - 100)));
  assert.equal(state.lt1Heartbeat, undefined);
});

test("loop: an unheld push 100 slots ago (last_good) -> no heartbeat", async () => {
  const { state } = await cycle("mismatch", lt1Market(4_242n, BigInt(NOW_SLOT - 100), 0n));
  assert.equal(state.lt1Heartbeat, undefined);
});

test("loop: unpinned market withheld for another reason -> no heartbeat (LT-1 does not apply)", async () => {
  const { state } = await cycle("none", lt1Market(4_242n, BigInt(NOW_SLOT - 1_000), 0n));
  assert.equal(state.lt1Heartbeat, undefined);
});
