// longtail LT-2: the keeper never pushes a mark priced from a pool other than the one pinned on chain (tag 123).
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { Keypair } from "@solana/web3.js";
import {
  pinnedPoolMismatch, lt2PushDecision, lt2PinCheckEnabled, DepthSourceCache, deriveDepthSource, DEPTH_SOURCE_ACCOUNT_LEN, readPinSnapshotFile, writePinSnapshotFile, type DexDepthPin,
} from "./depth-source.ts";
import { WRAPPER_PROGRAM_ID } from "./auth-mark-pusher.ts";

const k = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
const pin = (pool: PublicKey, assetIndex = 0): DexDepthPin => ({
  depthSource: k(9), pool, baseVault: k(2), quoteVault: k(3), ammProgram: k(4), assetIndex, marketId: 1n,
});

test("LT-2: no pin -> push proceeds", () => {
  assert.equal(pinnedPoolMismatch(null, 0, k(1).toBase58()), null);
});

test("LT-2: pin of the same pool -> push proceeds", () => {
  assert.equal(pinnedPoolMismatch(pin(k(1)), 0, k(1).toBase58()), null);
});

test("LT-2: pin of a DIFFERENT pool for this asset -> push withheld with a reason naming both pools", () => {
  const why = pinnedPoolMismatch(pin(k(7)), 0, k(1).toBase58());
  assert.ok(why !== null);
  assert.match(why!, new RegExp(k(1).toBase58()));
  assert.match(why!, new RegExp(k(7).toBase58()));
  assert.match(why!, /push withheld \(LT-2\)/);
});

test("LT-2: a pin for ANOTHER asset of the market does not gate this asset", () => {
  assert.equal(pinnedPoolMismatch(pin(k(7), 2), 0, k(1).toBase58()), null);
});

test("LT-2: an empty price-pool string with a pin is withheld (never pushed unpriced against a pin)", () => {
  assert.ok(pinnedPoolMismatch(pin(k(7)), 0, "") !== null);
});

test("LT-2: keeper-loop checks the pin BEFORE reading the pool price, and refreshes pins whatever the depth mode", () => {
  const src = readFileSync(new URL("./keeper-loop.ts", import.meta.url), "utf8");
  const check = src.indexOf("lt2PushDecision(depthSourceCache.pinState(entry.marketAddress)");
  const read = src.indexOf("const rawPriceE6 = prices.get(entry.poolAddress);");
  assert.ok(check > 0 && read > 0 && check < read, "pin check precedes the price read");
  const between = src.slice(check, read);
  assert.match(between, /continue;/, "a mismatch skips the push");
  assert.doesNotMatch(src, /if \(pushDepthOnchain\) \{\s*try \{\s*await depthSourceCache\.refresh/, "refresh is not gated on mode-2 depth");
});

// ---- behavioural: DepthSourceCache decoded pin + lt2PushDecision ----
const PUMP = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const rk = () => Keypair.generate().publicKey;
function pinAccount(pool: PublicKey, bv: PublicKey, qv: PublicKey, assetIndex = 0): Buffer {
  const b = Buffer.alloc(DEPTH_SOURCE_ACCOUNT_LEN);
  b.writeBigUInt64LE(0x5045_5243_5631_3600n, 0);
  b.writeUInt16LE(19, 8);
  b[10] = 16;
  const body = b.subarray(16);
  rk().toBuffer().copy(body, 0);
  PUMP.toBuffer().copy(body, 32);
  pool.toBuffer().copy(body, 64);
  bv.toBuffer().copy(body, 96);
  qv.toBuffer().copy(body, 128);
  rk().toBuffer().copy(body, 160);
  rk().toBuffer().copy(body, 192);
  body.writeBigUInt64LE(1n, 224);
  body.writeUInt16LE(assetIndex, 240);
  body[242] = 6; body[243] = 9; body[244] = 1; body[245] = 1; body[247] = 1;
  return b;
}
const acct = (data: Buffer, owner: PublicKey) => ({ data, owner, lamports: 1, executable: false });

test("LT-2 (a): a failed depth_src read keeps the decoded pin and lt2PushDecision still withholds", async () => {
  const market = rk(), pool = rk(), bv = rk(), qv = rk();
  const pda = deriveDepthSource(WRAPPER_PROGRAM_ID, market).toBase58();
  const accts = new Map([
    [pda, acct(pinAccount(pool, bv, qv), WRAPPER_PROGRAM_ID)],
    [pool.toBase58(), acct(Buffer.alloc(301), PUMP)],
    [bv.toBase58(), acct(Buffer.alloc(165), TOKEN)],
    [qv.toBase58(), acct(Buffer.alloc(165), TOKEN)],
  ]);
  let mode: "ok" | "throw" | "short" = "ok";
  const conn = {
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      if (mode === "throw") throw new Error("rpc down");
      if (mode === "short") return [];
      return keys.map((x) => accts.get(x.toBase58()) ?? null);
    },
  };
  let t = 0;
  const cache = new DepthSourceCache(60_000, () => t);
  await cache.refresh(conn, WRAPPER_PROGRAM_ID, [market.toBase58()]);
  assert.equal(cache.pinnedPool(market.toBase58())?.pool, pool.toBase58());
  for (const m of ["throw", "short"] as const) {
    mode = m;
    t += 61_000;
    await cache.refresh(conn, WRAPPER_PROGRAM_ID, [market.toBase58()]);
    assert.equal(cache.get(market.toBase58()), null, "mode-2 pin unusable on a failed read");
    const pinned = cache.pinnedPool(market.toBase58());
    assert.equal(pinned?.pool, pool.toBase58(), "decoded pin kept");
    const d = lt2PushDecision(cache.pinState(market.toBase58()), 0, rk().toBase58(), "pumpswap");
    assert.equal(d.push, false);
  }
  // a failed read is not stamped fresh: the very next cycle retries, and a good read recovers
  mode = "ok";
  await cache.refresh(conn, WRAPPER_PROGRAM_ID, [market.toBase58()]);
  assert.ok(cache.get(market.toBase58()));
});

test("LT-2 (a2): a failed pool/vault read keeps the decoded pin", async () => {
  const market = rk(), pool = rk(), bv = rk(), qv = rk();
  const pda = deriveDepthSource(WRAPPER_PROGRAM_ID, market).toBase58();
  let calls = 0;
  const conn = {
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      if (++calls === 2) throw new Error("rpc down");
      return keys.map((x) => (x.toBase58() === pda ? acct(pinAccount(pool, bv, qv), WRAPPER_PROGRAM_ID) : null));
    },
  };
  const cache = new DepthSourceCache(60_000, () => 0);
  await cache.refresh(conn, WRAPPER_PROGRAM_ID, [market.toBase58()]);
  assert.equal(cache.get(market.toBase58()), null);
  assert.equal(cache.pinnedPool(market.toBase58())?.pool, pool.toBase58());
});

test("LT-2 (b): pinned pool not on the push cluster -> mode-2 pin unusable, decoded pin still withholds a mismatched price pool", async () => {
  const market = rk(), pool = rk(), bv = rk(), qv = rk();
  const pda = deriveDepthSource(WRAPPER_PROGRAM_ID, market).toBase58();
  const conn = { async getMultipleAccountsInfo(keys: PublicKey[]) { return keys.map((x) => (x.toBase58() === pda ? acct(pinAccount(pool, bv, qv), WRAPPER_PROGRAM_ID) : null)); } };
  const cache = new DepthSourceCache(60_000, () => 0);
  await cache.refresh(conn, WRAPPER_PROGRAM_ID, [market.toBase58()]);
  assert.equal(cache.get(market.toBase58()), null);
  assert.equal(cache.why(market.toBase58()), "pinned pool/vaults not on the push cluster");
  const pinned = cache.pinnedPool(market.toBase58());
  const d = lt2PushDecision(cache.pinState(market.toBase58()), 0, rk().toBase58(), "pumpswap");
  assert.equal(d.push, false);
  assert.match((d as { reason: string }).reason, /push withheld \(LT-2\)/);
});

test("LT-2: never-read market and a cleared pin -> no pin (push)", async () => {
  const market = rk();
  const cache = new DepthSourceCache(60_000, () => 0);
  assert.equal(cache.pinnedPool(market.toBase58()), null);
  const conn = { async getMultipleAccountsInfo(keys: PublicKey[]) { return keys.map(() => null); } };
  await cache.refresh(conn, WRAPPER_PROGRAM_ID, [market.toBase58()]);
  assert.equal(cache.pinnedPool(market.toBase58()), null);
  assert.deepEqual(lt2PushDecision({ kind: "none" }, 0, rk().toBase58(), "pumpswap"), { push: true });
});

test("LT-2 (c): kill-switch KEEPER_LT2_PIN_CHECK=0 disables; default on", () => {
  assert.equal(lt2PinCheckEnabled({}), true);
  assert.equal(lt2PinCheckEnabled({ KEEPER_LT2_PIN_CHECK: "1" }), true);
  assert.equal(lt2PinCheckEnabled({ KEEPER_LT2_PIN_CHECK: "0" }), false);
  const src = readFileSync(new URL("./keeper-loop.ts", import.meta.url), "utf8");
  assert.match(src, /lt2PinCheckEnabled\(\) \? lt2PushDecision/);
});

test("LT-2 (d): same pool -> push; other asset -> push", () => {
  const p = { pool: k(1).toBase58(), assetIndex: 0 };
  assert.deepEqual(lt2PushDecision({ kind: "pinned", ...p }, 0, k(1).toBase58(), "pumpswap"), { push: true });
  assert.deepEqual(lt2PushDecision({ kind: "pinned", ...p }, 1, k(5).toBase58(), "pumpswap"), { push: true });
});

// ---- cold start: unknown pin state ----
const throwingConn = { async getMultipleAccountsInfo(): Promise<never> { throw new Error("rpc down"); } };
const shortConn = { async getMultipleAccountsInfo() { return []; } };

test("LT-2 cold start: fresh cache + throwing RPC + pumpswap market -> withheld 'pin state unknown'", async () => {
  const market = rk().toBase58();
  const cache = new DepthSourceCache(60_000, () => 0);
  await cache.refresh(throwingConn, WRAPPER_PROGRAM_ID, [market]).catch(() => undefined);
  assert.deepEqual(cache.pinState(market), { kind: "unknown" });
  assert.deepEqual(lt2PushDecision(cache.pinState(market), 0, rk().toBase58(), "pumpswap"), { push: false, reason: "pin state unknown (LT-2)" });
  assert.equal(lt2PushDecision(cache.pinState(market), 0, rk().toBase58(), "raydium-cpmm").push, false);
});

test("LT-2 cold start: short (failed) read stays unknown too", async () => {
  const market = rk().toBase58();
  const cache = new DepthSourceCache(60_000, () => 0);
  await cache.refresh(shortConn, WRAPPER_PROGRAM_ID, [market]);
  assert.equal(lt2PushDecision(cache.pinState(market), 0, rk().toBase58(), "pumpswap").push, false);
});

test("LT-2 cold start (RC27-5): unknown state withholds ONLY pinnable venues; every other market pushes", async () => {
  const market = rk().toBase58();
  const cache = new DepthSourceCache(60_000, () => 0);
  await cache.refresh(throwingConn, WRAPPER_PROGRAM_ID, [market]).catch(() => undefined);
  assert.deepEqual(cache.pinState(market), { kind: "unknown" });
  for (const dex of ["pumpswap", "pumpswap-cpmm", "raydium-cpmm"]) {
    assert.deepEqual(lt2PushDecision(cache.pinState(market), 0, rk().toBase58(), dex), { push: false, reason: "pin state unknown (LT-2)" }, dex);
  }
  for (const dex of ["meteora-dlmm", "raydium-clmm", "", undefined]) {
    assert.deepEqual(lt2PushDecision(cache.pinState(market), 0, rk().toBase58(), dex), { push: true }, String(dex));
  }
});

test("LT-2 cold start (RC27-5): a loaded snapshot decides before any live read; a failed read keeps it; a live read overrides it", async () => {
  const pinnedM = rk().toBase58(), noneM = rk().toBase58(), pinPool = rk().toBase58();
  let t = 0;
  const cache = new DepthSourceCache(60_000, () => t);
  assert.equal(cache.loadSnapshot({ [pinnedM]: { pool: pinPool, assetIndex: 0 }, [noneM]: null }), 2);
  assert.deepEqual(cache.pinState(pinnedM), { kind: "pinned", pool: pinPool, assetIndex: 0 });
  assert.deepEqual(cache.pinState(noneM), { kind: "none" });
  // mismatch vs the persisted pin is withheld with the pinned-pool reason, even for a non-pinnable venue
  const d = lt2PushDecision(cache.pinState(pinnedM), 0, rk().toBase58(), "meteora-dlmm");
  assert.equal(d.push, false);
  assert.match((d as { reason: string }).reason, new RegExp(pinPool));
  assert.deepEqual(lt2PushDecision(cache.pinState(noneM), 0, rk().toBase58(), "pumpswap"), { push: true });
  await cache.refresh(throwingConn, WRAPPER_PROGRAM_ID, [pinnedM, noneM]).catch(() => undefined);
  assert.deepEqual(cache.pinState(pinnedM), { kind: "pinned", pool: pinPool, assetIndex: 0 }, "failed read keeps the persisted pin");
  t = 1;
  await cache.refresh({ async getMultipleAccountsInfo(keys: PublicKey[]) { return keys.map(() => null); } }, WRAPPER_PROGRAM_ID, [pinnedM]);
  assert.deepEqual(cache.pinState(pinnedM), { kind: "none" }, "a live definitive read overrides the persisted pin");
  assert.deepEqual(cache.snapshot(), { [pinnedM]: null, [noneM]: null });
});

test("LT-2 (RC27-5): snapshot file round trip; malformed snapshot entries are ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "lt2-pins-"));
  const f = join(dir, "pins.json");
  assert.deepEqual(readPinSnapshotFile(f), {});
  const m = rk().toBase58(), pool = rk().toBase58();
  writePinSnapshotFile(f, { [m]: { pool, assetIndex: 1 } });
  assert.deepEqual(readPinSnapshotFile(f), { [m]: { pool, assetIndex: 1 } });
  const cache = new DepthSourceCache(60_000, () => 0);
  assert.equal(cache.loadSnapshot({ a: { pool: 5, assetIndex: 0 } as never, b: { pool: "x", assetIndex: -1 }, c: null }), 1);
  writeFileSync(f, "[1,2]");
  assert.throws(() => readPinSnapshotFile(f));
});

test("LT-2 cold start: one successful 'no account' read -> definitive none -> push; later failed read keeps it", async () => {
  const market = rk().toBase58();
  let t = 0;
  const cache = new DepthSourceCache(60_000, () => t);
  await cache.refresh({ async getMultipleAccountsInfo(keys: PublicKey[]) { return keys.map(() => null); } }, WRAPPER_PROGRAM_ID, [market]);
  assert.deepEqual(cache.pinState(market), { kind: "none" });
  assert.deepEqual(lt2PushDecision(cache.pinState(market), 0, rk().toBase58(), "pumpswap"), { push: true });
  t += 61_000;
  await cache.refresh(shortConn, WRAPPER_PROGRAM_ID, [market]);
  assert.deepEqual(cache.pinState(market), { kind: "none" });
});

test("LT-2 cold start: kill-switch off -> push regardless (wired in keeper-loop)", () => {
  assert.equal(lt2PinCheckEnabled({ KEEPER_LT2_PIN_CHECK: "0" }), false);
  const src = readFileSync(new URL("./keeper-loop.ts", import.meta.url), "utf8");
  assert.match(src, /lt2PinCheckEnabled\(\) \? lt2PushDecision\([^)]*pinState[^:]*: \{ push: true as const \}/);
});
