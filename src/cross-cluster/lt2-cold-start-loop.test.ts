// RC27-5, loop level: drives the REAL runCycle at a cold start whose depth_src read fails (RPC down for that read).
// (a) a persisted pin state (KEEPER_LT2_PIN_STATE_FILE, loaded at import = boot) decides the withhold before any live read:
//     the mismatching pinned market is withheld with the pinned-pool reason, the persisted "none" market is not withheld;
// (b) without any state, only a pinnable venue is withheld; a non-pinnable venue is not (never "withhold every market").
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
const rk = () => Keypair.generate().publicKey;
const PINNED_M = rk().toBase58(), NONE_M = rk().toBase58(), PIN_POOL = rk().toBase58();
const dir = mkdtempSync(join(tmpdir(), "lt2-cold-"));
const FILE = join(dir, "pins.json");
writeFileSync(FILE, JSON.stringify({ [PINNED_M]: { pool: PIN_POOL, assetIndex: 0 }, [NONE_M]: null }));
process.env.KEEPER_LT2_PIN_STATE_FILE = FILE;

const { test } = await import("node:test");
const assert = (await import("node:assert/strict")).default;
const { runCycle } = await import("./keeper-loop.ts");
import type { LoopState, LoopConfig } from "./keeper-loop.ts";
import type { MarketEntry } from "./registry.ts";

/** devnet: every getMultipleAccountsInfo throws (depth_src read down); slot/blockhash/balance answer. */
const devnetDown = {
  rpcEndpoint: "fake://devnet",
  async getMultipleAccountsInfo(): Promise<never> { throw new Error("rpc down"); },
  async getAccountInfo(): Promise<never> { throw new Error("authority read unavailable"); },
  async getSlot() { return 1; },
  async getBalance() { return 10_000_000_000; },
  async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }; },
} as never;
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
async function cycle(rows: Array<{ market: string; dexType: string }>) {
  const state = mkState();
  const registry = { markets: rows.map((r, i) => ({ label: `LT2/COLD${i}`, marketAddress: r.market, poolAddress: rk().toBase58(), dexType: r.dexType, assetIndex: 0, symbol: "T" } as unknown as MarketEntry)) } as never;
  const realWarn = console.warn, realErr = console.error, realLog = console.log;
  console.warn = console.error = console.log = () => undefined;
  try { await runCycle(mainnetConn, devnetDown, Keypair.generate(), registry, new Map() as never, state, cfg); }
  finally { console.warn = realWarn; console.error = realErr; console.log = realLog; }
  return state;
}

test("cold start + persisted pins: the mismatching pinned market is withheld with the PINNED-pool reason, the persisted 'none' market is not", async () => {
  const st = await cycle([{ market: PINNED_M, dexType: "meteora-dlmm" }, { market: NONE_M, dexType: "pumpswap" }]);
  const a = st.stats.get(PINNED_M)!, b = st.stats.get(NONE_M)!;
  assert.match(a.lastErrorMsg ?? "", new RegExp(`is not the pinned pool ${PIN_POOL}: push withheld \\(LT-2\\)`));
  assert.doesNotMatch(b.lastErrorMsg ?? "", /LT-2/);
});

test("cold start, no state at all: a pinnable venue is withheld 'unknown', a non-pinnable venue is not withheld by LT-2", async () => {
  const p = rk().toBase58(), q = rk().toBase58();
  const st = await cycle([{ market: p, dexType: "pumpswap" }, { market: q, dexType: "meteora-dlmm" }]);
  assert.match(st.stats.get(p)!.lastErrorMsg ?? "", /pin state unknown \(LT-2\)/);
  assert.doesNotMatch(st.stats.get(q)!.lastErrorMsg ?? "", /LT-2/);
});

test("the pin file is left as loaded when no live read answered (nothing new to persist)", () => {
  assert.deepEqual(JSON.parse(readFileSync(FILE, "utf8")), { [PINNED_M]: { pool: PIN_POOL, assetIndex: 0 }, [NONE_M]: null });
});
