// longtail LT-2, loop level (council note 3): drives the REAL runCycle (keeper-loop.ts) with fake connections and observes the
// per-market stat, so a build that disables or drops the withhold in the loop fails here. No source regex.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { runCycle, newMarketStat, type LoopState, type LoopConfig } from "./keeper-loop.ts";
import { deriveDepthSource, DEPTH_SOURCE_ACCOUNT_LEN } from "./depth-source.ts";
import { WRAPPER_PROGRAM_ID } from "./auth-mark-pusher.ts";
import type { MarketEntry } from "./registry.ts";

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
  rk().toBuffer().copy(body, 96);
  rk().toBuffer().copy(body, 128);
  rk().toBuffer().copy(body, 160);
  rk().toBuffer().copy(body, 192);
  body.writeBigUInt64LE(1n, 224);
  body.writeUInt16LE(assetIndex, 240);
  body[242] = 6; body[243] = 9; body[244] = 1; body[245] = 1; body[247] = 1;
  return b;
}
const acct = (data: Buffer, owner: PublicKey) => ({ data, owner, lamports: 1, executable: false });

/** devnet: only the depth_src PDA read answers (`pin` = its bytes, null = no account, "throw" = RPC down); everything else is empty. */
function devnetConn(market: string, pin: Buffer | null | "throw") {
  const pda = deriveDepthSource(WRAPPER_PROGRAM_ID, new PublicKey(market)).toBase58();
  return {
    rpcEndpoint: "fake://devnet",
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      if (pin === "throw") throw new Error("rpc down");
      return keys.map((x) => (x.toBase58() === pda && pin ? acct(pin, WRAPPER_PROGRAM_ID) : null));
    },
    // authority read fails -> the loop leaves the unit unchecked (retry next cycle), NOT notPushable, so it reaches the LT-2 step
    async getAccountInfo(): Promise<never> { throw new Error("authority read unavailable"); },
    async getSlot() { return 1; },
    async getBalance() { return 10_000_000_000; },
    async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }; },
  } as never;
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
function row(market: string, pool: string): MarketEntry {
  return { label: "LT2/TEST", marketAddress: market, poolAddress: pool, dexType: "pumpswap", assetIndex: 0, symbol: "T" } as unknown as MarketEntry;
}
async function cycleFor(market: string, pool: string, pin: Buffer | null | "throw") {
  const state = mkState();
  const registry = { markets: [row(market, pool)] } as never;
  const keeper = Keypair.generate();
  const realWarn = console.warn, realErr = console.error, realLog = console.log;
  console.warn = console.error = console.log = () => undefined;
  try { await runCycle(mainnetConn, devnetConn(market, pin), keeper, registry, new Map() as never, state, cfg); }
  finally { console.warn = realWarn; console.error = realErr; console.log = realLog; }
  assert.equal(state.lastBatchReadError, null, "the cycle must reach the per-market step (no batch read failure)");
  return state.stats.get(market)!;
}
afterEach(() => { delete process.env.KEEPER_LT2_PIN_CHECK; });

test("loop LT-2: market pinned to pool A, price source is pool B -> withheld in the loop (named reason, error counted)", async () => {
  const market = rk().toBase58(), pinned = rk(), source = rk();
  const st = await cycleFor(market, source.toBase58(), pinAccount(pinned));
  assert.match(st.lastErrorMsg ?? "", /push withheld \(LT-2\)/);
  assert.match(st.lastErrorMsg ?? "", new RegExp(pinned.toBase58()));
  assert.equal(st.totalErrors, 1);
});

test("loop LT-2 control: price source IS the pinned pool -> not withheld by LT-2 (falls through to the price read)", async () => {
  const market = rk().toBase58(), pool = rk();
  const st = await cycleFor(market, pool.toBase58(), pinAccount(pool));
  assert.doesNotMatch(st.lastErrorMsg ?? "", /LT-2/);
});

test("loop LT-2 control: no pin account (definitive) -> not withheld by LT-2", async () => {
  const market = rk().toBase58();
  const st = await cycleFor(market, rk().toBase58(), null);
  assert.doesNotMatch(st.lastErrorMsg ?? "", /LT-2/);
});

test("loop LT-2 cold start: pin read fails and never answered -> withheld 'pin state unknown'", async () => {
  const market = rk().toBase58();
  const st = await cycleFor(market, rk().toBase58(), "throw");
  assert.match(st.lastErrorMsg ?? "", /pin state unknown \(LT-2\)/);
});

test("loop LT-2 kill-switch KEEPER_LT2_PIN_CHECK=0 -> the loop does not withhold on a mismatch", async () => {
  process.env.KEEPER_LT2_PIN_CHECK = "0";
  const market = rk().toBase58();
  const st = await cycleFor(market, rk().toBase58(), pinAccount(rk()));
  assert.doesNotMatch(st.lastErrorMsg ?? "", /LT-2/);
});
