/**
 * v2.2 growth round 2 (R2.1 item 4): the wrapper's ON-CHAIN DEX depth source and PushAuthMark depth mode 2.
 *
 * PDA derivation comes from the SDK (`deriveDepthSourceV22`, pin ec2b63e). The active-pin decoder stays local on purpose: the
 * SDK's `decodeDepthSourceV22` THROWS on a bad/cleared record and returns every field, this one returns null and only the
 * mode-2 fields. The mode-2 ix is built in auth-mark-pusher.ts; a test pins it byte-for-byte to the SDK's
 * `buildPushAuthMarkDexIxV22`. (Wrapper `feat/v22-growth-dex-depth` @ e2c93138 `src/depth_src_v22.rs`.)
 *
 * The upgrade authority pins ONE pool per market (PDA `["depth_src", market]`, header kind 16). A mode-2 push is the 44 B
 * PushAuthMark with `depth_mode = 2`, `depth_e6 = 0`, plus `[2] depth_src [3] pool [4] base_vault [5] quote_vault`
 * (read-only) after `[0] authority [1] market`; the program reads the reserves itself and answers 129 `DepthSourceInvalid`
 * on any mismatch with the pin.
 *
 * Flag `KEEPER_PUSH_DEPTH_ONCHAIN` (default OFF, and only effective with `KEEPER_PUSH_DEPTH` on). Off = nothing here runs.
 */
import { PublicKey } from "@solana/web3.js";
import { deriveDepthSourceV22 } from "@percolatorct/sdk";
import type { AccountInfo, Connection } from "@solana/web3.js";
import { pushDepthEnabled } from "./push-depth.ts";
import { parseFlag } from "./v22/flags.ts";
import nodeFs from "node:fs";
import { getMultipleAccountsInfoChunked } from "./rpc-chunk.ts";

/** Wrapper `DepthSourceInvalid`. */
export const WRAPPER_ERR_DEPTH_SOURCE_INVALID = 129;
/** PushAuthMark depth_mode 2 = on-chain DEX pool. */
export const DEPTH_MODE_ONCHAIN_DEX = 2;
export const DEPTH_SOURCE_ONCHAIN_DEX = "onchain-dex";
export const DEPTH_SOURCE_SEED = "depth_src";
export const DEPTH_SOURCE_ACCOUNT_LEN = 16 + 256;
const KIND_DEPTH_SOURCE = 16;
const WRAPPER_ACCOUNT_MAGIC = 0x5045_5243_5631_3600n;
const FLAG_ACTIVE = 1;
const FLAGS_KNOWN = 3;
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

/** `KEEPER_PUSH_DEPTH_ONCHAIN` on AND `KEEPER_PUSH_DEPTH` on. Both are parsed (an unrecognised value throws) even when the other is off. */
export function pushDepthOnchainEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const onchain = parseFlag(env, "KEEPER_PUSH_DEPTH_ONCHAIN", false);
  return pushDepthEnabled(env) && onchain;
}

export function deriveDepthSource(programId: PublicKey, market: PublicKey): PublicKey {
  return deriveDepthSourceV22(programId, market)[0];
}

/** What a mode-2 push needs. */
export interface DexDepthPin {
  depthSource: PublicKey;
  pool: PublicKey;
  baseVault: PublicKey;
  quoteVault: PublicKey;
  ammProgram: PublicKey;
  assetIndex: number;
  /** The asset generation the pin was made for. */
  marketId: bigint;
}

const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

/**
 * longtail LT-2 (price source == pinned pool). The wrapper's in-transaction open gate and the G8 depth cap read the pool
 * PINNED on chain (tag 123); the mark this keeper pushes is priced from the registry's `poolAddress`. If those differ for
 * the pinned asset, the cap and the gate measure one pool while the mark follows another, possibly far thinner, one: a
 * position sized against the deep pool can be closed at a mark pumped on the thin one (exits are never spot-gated). So a
 * market whose active pin names a different pool than its price source is never pushed (fail closed: the mark goes
 * stale and the wrapper's #831 bound refuses opens). Returns the reason, or `null` when the push may proceed (no pin, a
 * pin for another asset, or the same pool).
 */
export function pinnedPoolMismatch(pin: DexDepthPin | null, assetIndex: number, poolAddress: string): string | null {
  if (!pin || pin.assetIndex !== assetIndex) return null;
  const pinned = pin.pool.toBase58();
  if (pinned === poolAddress) return null;
  return `price pool ${poolAddress || "(none)"} is not the pinned pool ${pinned}: push withheld (LT-2)`;
}


/** A decoded pin key: what the depth_src PDA alone says, independent of pool/vault liveness. */
export interface PinnedPoolKey { pool: string; assetIndex: number }

/** RC27-5: persisted pin state per market (null = definitively no active pin). */
export type PinSnapshot = Record<string, PinnedPoolKey | null>;

/** RC27-5: read a snapshot file; {} when absent; throws on unreadable / malformed JSON (the caller logs and starts empty). */
export function readPinSnapshotFile(file: string, fsMod: { existsSync(p: string): boolean; readFileSync(p: string, e: "utf8"): string } = nodeFs): PinSnapshot {
  if (!fsMod.existsSync(file)) return {};
  const j = JSON.parse(fsMod.readFileSync(file, "utf8")) as unknown;
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("pin snapshot is not an object");
  return j as PinSnapshot;
}

/** RC27-5: write a snapshot atomically (tmp + rename). */
export function writePinSnapshotFile(file: string, snap: PinSnapshot): void {
  const tmp = `${file}.tmp`;
  nodeFs.writeFileSync(tmp, JSON.stringify(snap));
  nodeFs.renameSync(tmp, file);
}

/** What the cache knows of a market's on-chain pin since start: no definitive read yet, definitively none, or pinned. */
export type PinState = { kind: "unknown" } | { kind: "none" } | { kind: "pinned"; pool: string; assetIndex: number };

/** Registry dex types the wrapper can pin (tag 123 allow-list). Everything else can never carry a pin. */
const PINNABLE_DEX_TYPES: ReadonlySet<string> = new Set(["pumpswap", "pumpswap-cpmm", "raydium-cpmm"]);
export function isPinnableDexType(dexType: string | undefined): boolean {
  return !!dexType && PINNABLE_DEX_TYPES.has(dexType);
}

/**
 * LT-2 push decision (pure). `state` comes from `DepthSourceCache.pinState`. Withholds when the active pin of this asset
 * names a pool other than the price pool, or (pinnable dex types only, RC27-5) when the pin state is unknown: no read has
 * definitively answered since start and no persisted last-known state was loaded.
 */
export function lt2PushDecision(state: PinState, assetIndex: number, poolAddress: string, dexType?: string): { push: true } | { push: false; reason: string } {
  if (state.kind === "unknown") {
    // RC27-5: unknown = no definitive read since start AND no persisted last-known state (DepthSourceCache.loadSnapshot).
    // Only a market priced from a pinnable venue (the pool a long-tail pin names in practice) is withheld then; the rest
    // push, so a cold start during a depth_src read outage never freezes every market. The on-chain spot gate still
    // judges every open / favourable close against the PINNED pool whatever this keeper pushes.
    if (!isPinnableDexType(dexType)) return { push: true };
    return { push: false, reason: "pin state unknown (LT-2)" };
  }
  if (state.kind === "none" || state.assetIndex !== assetIndex || state.pool === poolAddress) return { push: true };
  return { push: false, reason: `price pool ${poolAddress || "(none)"} is not the pinned pool ${state.pool}: push withheld (LT-2)` };
}

/** Kill-switch `KEEPER_LT2_PIN_CHECK` (default on; "0" disables the check for rollback without a code revert). */
export function lt2PinCheckEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.KEEPER_LT2_PIN_CHECK?.trim() !== "0";
}

/**
 * Decode an ACTIVE `DepthSourceV22`; null for anything else (cleared, wrong header/length/kind/version, unknown flags,
 * non-zero reserved, zero or duplicate keys). Same structural checks as the wrapper's `validate_depth_source`.
 */
export function decodeActiveDepthSource(data: Uint8Array, depthSource: PublicKey): DexDepthPin | null {
  if (data.length !== DEPTH_SOURCE_ACCOUNT_LEN) return null;
  const hv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (hv.getBigUint64(0, true) !== WRAPPER_ACCOUNT_MAGIC || data[10] !== KIND_DEPTH_SOURCE) return null;
  const b = data.subarray(16);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const key = (off: number): Uint8Array => b.subarray(off, off + 32);
  const flags = b[244];
  if (b[245] !== 1 || isZero(key(0)) || !isZero(b.subarray(248, 256)) || (flags & ~FLAGS_KNOWN & 0xff) !== 0) return null;
  if ((flags & FLAG_ACTIVE) === 0) return null; // cleared: mode 2 is refused on chain
  const pool = key(64), baseVault = key(96), quoteVault = key(128), baseMint = key(160), quoteMint = key(192);
  if ([pool, baseVault, quoteVault, baseMint, quoteMint].some(isZero)) return null;
  if (Buffer.compare(Buffer.from(baseVault), Buffer.from(quoteVault)) === 0 || Buffer.compare(Buffer.from(baseMint), Buffer.from(quoteMint)) === 0) return null;
  if (b[242] > 18 || b[243] > 18 || (b[247] !== 1 && b[247] !== 2)) return null;
  return {
    depthSource,
    pool: new PublicKey(pool),
    baseVault: new PublicKey(baseVault),
    quoteVault: new PublicKey(quoteVault),
    ammProgram: new PublicKey(key(32)),
    assetIndex: v.getUint16(240, true),
    marketId: v.getBigUint64(224, true),
  };
}

type Entry = { pin: DexDepthPin | null; why: string; at: number };

/**
 * Per-market cache of the depth-source pin. Refreshed every `refreshMs` (default 5 min) or when invalidated (a 129).
 *
 * SAME-CLUSTER rule: the pin only names keys; the wrapper reads those accounts on the cluster it runs on. So a pin is
 * usable only if its pool, base vault and quote vault EXIST ON THE PUSH CLUSTER (the connection passed to `refresh`),
 * the pool is owned by the pinned AMM program and both vaults are token accounts. A pin of a pool that lives on another
 * cluster (e.g. a mainnet pool) fails this and the market stays on the attested mode-1 path. Any RPC failure = no pin
 * (fail to mode 1), never a guess.
 */
export class DepthSourceCache {
  private readonly entries = new Map<string, Entry>();
  /** LT-2: decoded pin keys, kept across failed reads and independent of pool/vault liveness. */
  private readonly decoded = new Map<string, DexDepthPin>();
  /** LT-2: markets with a DEFINITIVE answer since start (active pin, inactive/cleared record, or no account). */
  private readonly definitive = new Set<string>();
  constructor(private readonly refreshMs = 5 * 60_000, private readonly now: () => number = Date.now) {}
  /** RC27-5: last-known pin state loaded at boot (KEEPER_LT2_PIN_STATE_FILE); null = definitively none. Used until a live read answers. */
  private readonly persisted = new Map<string, PinnedPoolKey | null>();
  /** RC27-5: load a snapshot (`snapshot()` of a previous run). Entries never override a live definitive read. */
  loadSnapshot(snap: PinSnapshot): number {
    let n = 0;
    for (const [m, v] of Object.entries(snap)) {
      if (v === null) this.persisted.set(m, null), n++;
      else if (v && typeof v.pool === "string" && Number.isInteger(v.assetIndex) && v.assetIndex >= 0) this.persisted.set(m, { pool: v.pool, assetIndex: v.assetIndex }), n++;
    }
    return n;
  }
  /** RC27-5: the definitive pin state of every market read since start (persisted entries carried for the rest). */
  snapshot(): PinSnapshot {
    const out: PinSnapshot = {};
    for (const [m, v] of this.persisted) out[m] = v;
    for (const m of this.definitive) out[m] = this.pinnedPool(m);
    return out;
  }

  get(market: string): DexDepthPin | null {
    return this.entries.get(market)?.pin ?? null;
  }
  /** LT-2: the active pin named by the depth_src PDA (last successful read), or null if none is known. */
  pinnedPool(market: string): PinnedPoolKey | null {
    const p = this.decoded.get(market);
    return p ? { pool: p.pool.toBase58(), assetIndex: p.assetIndex } : null;
  }
  /** LT-2: pin state; "unknown" until a read has definitively answered (a failed read never does). */
  pinState(market: string): PinState {
    const p = this.pinnedPool(market);
    if (p) return { kind: "pinned", ...p };
    if (this.definitive.has(market)) return { kind: "none" };
    // RC27-5: no live answer yet: the persisted last-known state (cold start) before "unknown".
    if (this.persisted.has(market)) {
      const q = this.persisted.get(market);
      return q ? { kind: "pinned", ...q } : { kind: "none" };
    }
    return { kind: "unknown" };
  }
  why(market: string): string | undefined {
    return this.entries.get(market)?.why;
  }
  /** Force a re-read next `refresh` (after a 129). */
  invalidate(market: string): void {
    const e = this.entries.get(market);
    if (e) e.at = Number.NEGATIVE_INFINITY;
  }

  async refresh(conn: Pick<Connection, "getMultipleAccountsInfo">, programId: PublicKey, markets: readonly string[]): Promise<void> {
    const now = this.now();
    const due = markets.filter((m) => {
      const e = this.entries.get(m);
      return !e || now - e.at >= this.refreshMs;
    });
    if (due.length === 0) return;
    const pdas = due.map((m) => deriveDepthSource(programId, new PublicKey(m)));
    const got = await getMultipleAccountsInfoChunked(conn, pdas, "confirmed");
    const pending: Array<{ market: string; pin: DexDepthPin }> = [];
    due.forEach((m, i) => {
      const info = got.infos[i];
      // A failed read keeps the previous decoded pin (LT-2) and is retried next cycle (not stamped fresh).
      if (info === undefined) return this.entries.set(m, { pin: null, why: "depth-source read failed", at: Number.NEGATIVE_INFINITY }), undefined;
      if (info === null || !info.owner.equals(programId)) return this.decoded.delete(m), this.definitive.add(m), this.entries.set(m, { pin: null, why: "no depth source", at: now }), undefined;
      const pin = decodeActiveDepthSource(new Uint8Array(info.data), pdas[i]);
      if (!pin) return this.decoded.delete(m), this.definitive.add(m), this.entries.set(m, { pin: null, why: "depth source inactive or invalid", at: now }), undefined;
      this.decoded.set(m, pin);
      this.definitive.add(m);
      pending.push({ market: m, pin });
      return undefined;
    });
    if (pending.length === 0) return;
    const keys = pending.flatMap((p) => [p.pin.pool, p.pin.baseVault, p.pin.quoteVault]);
    const acc = await getMultipleAccountsInfoChunked(conn, keys, "confirmed");
    const isToken = (a: AccountInfo<Buffer> | null | undefined): boolean => !!a && (a.owner.equals(TOKEN_PROGRAM) || a.owner.equals(TOKEN_2022_PROGRAM));
    pending.forEach((p, i) => {
      const pool = acc.infos[i * 3], bv = acc.infos[i * 3 + 1], qv = acc.infos[i * 3 + 2];
      if (pool === undefined || bv === undefined || qv === undefined) {
        this.entries.set(p.market, { pin: null, why: "pool read failed", at: Number.NEGATIVE_INFINITY });
      } else if (!pool || !pool.owner.equals(p.pin.ammProgram) || !isToken(bv) || !isToken(qv)) {
        this.entries.set(p.market, { pin: null, why: "pinned pool/vaults not on the push cluster", at: now });
      } else {
        this.entries.set(p.market, { pin: p.pin, why: "ok", at: now });
      }
    });
  }
}
