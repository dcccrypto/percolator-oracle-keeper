/**
 * cross-cluster/v22/market.ts
 *
 * Reads one v2.2 market into a typed context for the v2.2 crankers: layout (VERSION-keyed, variant B only),
 * header / asset state, the LP-vault registry flags (bound / ext / BOND), the bound vault LP, the asset's oracle
 * profile, and the band / rent state.
 *
 * Offsets that are NOT in the SDK table and are derived here (source: engine release/v22-engine
 * src/v16.rs struct order, every field a byte-aligned Pod, `V16ConfigAccount` 7786-7829 and
 * `AssetStateV16Account` ~8120-8165). They are NOT verified against live v2.2 bytes (none exist yet):
 *   config band / rent words   header-relative 281..329:  band_bps 281, band_max_epoch_slots 289,
 *                              band_max_pin_slots 297, rent_max_e9_per_slot 305, band_max_positions_per_side 313,
 *                              band_min_leg_notional 321   (the config ends where asset_slot_capacity @329 begins)
 *   asset band / rent words    engine-slot-relative (asset state = first field, 627 B):
 *                              band_anchor_price 515, band_anchor_slot 523, band_epoch 531,
 *                              band_uncertified_long 539 / short 547, band_liq_pending_long 555 / short 563,
 *                              band_pin_since_slot 571, rent_index_long 579 (u128), rent_index_short 595, rent_unrouted 611
 *   registry bond flag         `_reserved[2]` = struct byte 146 -> absolute 16 + 146 (bound 144, ext 145; Wave C review)
 */
import { PublicKey } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";
import { ACCOUNT_KIND, UnknownLayoutError, decodeAssetGrowthFromSlotV19, decodeAssetGrowthV19, deriveLpVaultRegistry, parseAssetOracleProfileV17, parseLpVaultRegistry, resolveLayout } from "@percolatorct/sdk";
import type { AssetGrowthV19 } from "@percolatorct/sdk";
import { noteLayoutGuardRefusal } from "../layout-guard-metrics.ts";
import type { MarketV22 } from "@percolatorct/sdk";
import { SDK_PORTFOLIO_LENS, V22B_BAND, assetSlotsOff, detectLayout, engineSlotBase, describeUnknownLayout, isV22DrivenLayout } from "../market-layout.ts";
import type { MarketLayout, V22BandOffsets } from "../market-layout.ts";
import { refreshStateForMarket } from "../multi-asset.ts";
import type { MarketRefreshState } from "../positioned-refresh.ts";
import { decodeVaultLpState, deriveVaultLpState } from "../resolved-portfolio-cleanup.ts";
import { lpVaultRegistryBound, lpVaultRegistryExtFlag } from "../registry-flags.ts";

export const REGISTRY_BOND_FLAG_OFF = 16 + 146;
export function lpVaultRegistryBondFlag(data: Uint8Array): boolean {
  return data.length > REGISTRY_BOND_FLAG_OFF && data[REGISTRY_BOND_FLAG_OFF] === 1;
}

/**
 * Variant-B (4,059 B) band / rent offsets, kept as named exports for existing tests. Production reads go through
 * {@link bandOffsetsOf}(layout): variant D (4,107 B) has different numbers (config -16, asset +32).
 */
export const V22_CONFIG_OFF = V22B_BAND.config;
export const V22_ASSET_BAND_OFF = V22B_BAND.asset;

/** The band / rent offsets of a v2.2 layout. Throws on a layout without band words (v2.1): never a guess. */
export function bandOffsetsOf(layout: Pick<MarketLayout, "id" | "band">): V22BandOffsets {
  if (!layout.band) throw new Error(`layout ${layout.id} has no v2.2 band / rent words`);
  return layout.band;
}

const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u64 = (d: Uint8Array, o: number): bigint => dv(d).getBigUint64(o, true);

export interface BandState {
  /** band_bps (0 = not a band market). */
  bandBps: bigint;
  maxEpochSlots: bigint;
  maxPinSlots: bigint;
  /** rent_max_e9_per_slot (0 = not a rent market). */
  rentMaxE9PerSlot: bigint;
  maxPositionsPerSide: bigint;
  /** 0 = not pinned; else the slot the duration/edge pin began. */
  pinSinceSlot: bigint;
  epoch: bigint;
  uncertifiedLong: bigint;
  uncertifiedShort: bigint;
  liqPendingLong: bigint;
  liqPendingShort: bigint;
}

export interface V22MarketCtx {
  marketAddress: string;
  label: string;
  market: PublicKey;
  programId: PublicKey;
  data: Uint8Array;
  /** The slot of the read (RPC context slot). */
  readSlot: number;
  layout: MarketLayout;
  slots: number;
  refresh: MarketRefreshState;
  band: BandState;
  isBand: boolean;
  isRent: boolean;
  /** `currentSlot - pinSinceSlot` while pinned, else 0 (slots; read-slot based). */
  pinDurationSlots: bigint;
  registryData: Uint8Array | null;
  registryDomain: number;
  bound: boolean;
  ext: boolean;
  bond: boolean;
  lpPortfolio: PublicKey | null;
  vaultLpState: PublicKey;
  /** `senior_draw_outstanding_atoms` of the vault_lp_state (0 when unreadable): > 0 means a senior draw is pending. */
  seniorDrawOutstandingAtoms: bigint;
  oracleMode: number;
  oracleLegCount: number;
  oracleLegFeeds: PublicKey[];
  /** The SDK's MarketV22 view for the builders (lpPortfolio set when known). */
  sdk: MarketV22;
}

export type V22MarketLoad =
  | { ok: true; ctx: V22MarketCtx }
  | { ok: false; reason: "not-v22" | "layout-unknown" | "layout-unsupported" | "unreadable"; detail: string };

export function readBand(data: Uint8Array, layout: MarketLayout, assetIndex = 0, currentSlot = 0n): BandState {
  const g = layout.groupOff;
  const e = engineSlotBase(layout, assetIndex);
  const { config: C, asset: B } = bandOffsetsOf(layout);
  const pin = u64(data, e + B.pinSinceSlot);
  void currentSlot;
  return {
    bandBps: u64(data, g + C.bandBps),
    maxEpochSlots: u64(data, g + C.bandMaxEpochSlots),
    maxPinSlots: u64(data, g + C.bandMaxPinSlots),
    rentMaxE9PerSlot: u64(data, g + C.rentMaxE9PerSlot),
    maxPositionsPerSide: u64(data, g + C.bandMaxPositionsPerSide),
    pinSinceSlot: pin,
    epoch: u64(data, e + B.epoch),
    uncertifiedLong: u64(data, e + B.uncertifiedLong),
    uncertifiedShort: u64(data, e + B.uncertifiedShort),
    liqPendingLong: u64(data, e + B.liqPendingLong),
    liqPendingShort: u64(data, e + B.liqPendingShort),
  };
}

/**
 * Asset `assetIndex`'s growth record (wrapper slot + 672), or null when growth is OFF.
 *
 * A VERSION-19 market is read through the keeper's layout table (VERSION + exact length): the pinned SDK's
 * `decodeAssetGrowthV19` knows only variant B and, with its non-strict length, would read a 4,107-byte variant-D
 * market's growth record 16 bytes late (592 + 806 instead of 592 + 790). An unknown VERSION-19 length throws (never a
 * guess). Every other VERSION keeps the SDK decoder (v2.1 behaviour unchanged).
 */
export function decodeAssetGrowthForMarket(data: Uint8Array, assetIndex: number): AssetGrowthV19 | null {
  if (data.length >= 10 && dv(data).getUint16(8, true) === 19) {
    const det = detectLayout(data);
    if (!det.known) throw new Error(`decodeAssetGrowthForMarket: ${describeUnknownLayout(det)}`);
    if (!Number.isInteger(assetIndex) || assetIndex < 0 || assetIndex >= det.slots) {
      throw new Error(`decodeAssetGrowthForMarket: asset ${assetIndex} out of range (${det.slots} slots)`);
    }
    const slot = assetSlotsOff(det.layout) + assetIndex * det.layout.slotStride;
    return decodeAssetGrowthFromSlotV19(data.subarray(slot, slot + det.layout.wrapperLen));
  }
  return decodeAssetGrowthV19(data, assetIndex);
}

/** Build a context from account bytes already read (pure; tests use it). */
export function buildV22MarketCtx(p: {
  marketAddress: string;
  label: string;
  programId: PublicKey;
  data: Uint8Array;
  readSlot: number;
  registryData: Uint8Array | null;
  vaultLpStateData: Uint8Array | null;
  lpHint?: PublicKey | null;
}): V22MarketLoad {
  // The SDK's full guard (magic, kind = Market, VERSION): every v2.2 account is decoded through it.
  try {
    resolveLayout(p.data, { parser: "keeper.v22.market", kind: ACCOUNT_KIND.Market });
  } catch (e) {
    if (e instanceof UnknownLayoutError && (e.code === "BAD_MAGIC" || e.code === "WRONG_KIND")) {
      noteLayoutGuardRefusal(e.code, e.version ?? null);
      return { ok: false, reason: "layout-unknown", detail: e.message };
    }
    // UNKNOWN_VERSION / TOO_SHORT fall through to detectLayout, which reports (and counts) them with its own reason.
  }
  const det = detectLayout(p.data);
  if (!det.known) return { ok: false, reason: "layout-unknown", detail: describeUnknownLayout(det) };
  const layout = det.layout;
  if (!isV22DrivenLayout(layout)) {
    return {
      ok: false,
      reason: layout.id === "v2.2-drift" ? "layout-unsupported" : "not-v22",
      detail: layout.id === "v2.2-drift" ? "stage-A v2.2 layout (10,091 B portfolios): the SDK parser reads variant B / D portfolios only" : `layout ${layout.id}`,
    };
  }
  if (!SDK_PORTFOLIO_LENS.has(layout.portfolioAccountLen)) {
    // Variant D (4,107 B) markets come with 10,607-byte portfolios (engine discriminator 20, wrapper
    // PORTFOLIO_ACCOUNT_LEN 10603 -> 10607); the pinned SDK's parsePortfolioV17 reads VERSION-19 portfolios of
    // 10,603 B / discriminator 19 only. The market itself is read (oracle push, accrual crank, terminal state), but no
    // portfolio job (rounds, refresh, liquidation, wind-down) may run on portfolios it cannot decode: refused, loudly.
    return {
      ok: false,
      reason: "layout-unsupported",
      detail:
        `${layout.id} market: its ${layout.portfolioAccountLen}-byte portfolios are not readable by the pinned SDK ` +
        `portfolio parser (reads ${[...SDK_PORTFOLIO_LENS].sort((a, b) => a - b).join(" / ")} B); market read, portfolio jobs refused`,
    };
  }
  let refresh: MarketRefreshState;
  try {
    // K-6: over every observed asset of a multi-asset registry market (exactly asset 0 otherwise).
    refresh = refreshStateForMarket(p.data, p.marketAddress);
  } catch (err) {
    return { ok: false, reason: "unreadable", detail: err instanceof Error ? err.message : String(err) };
  }
  const market = new PublicKey(p.marketAddress);
  const band = readBand(p.data, layout);
  const currentSlot = refresh.currentSlot;
  let registryDomain = 0;
  let bound = false;
  let ext = false;
  let bond = false;
  if (p.registryData) {
    let parsed = true;
    try {
      registryDomain = Number(parseLpVaultRegistry(p.registryData).domain);
    } catch {
      parsed = false; // domain unknown (0 is a valid domain): leave every flag false so the jobs skip
    }
    if (parsed) {
      try {
        bound = lpVaultRegistryBound(p.registryData);
      } catch {
        bound = false; // an invalid bound byte reads as unbound: the jobs that need the vault skip
      }
      ext = lpVaultRegistryExtFlag(p.registryData);
      bond = lpVaultRegistryBondFlag(p.registryData);
    }
  }
  const vaultLpState = deriveVaultLpState(p.programId, market);
  const st = p.vaultLpStateData ? decodeVaultLpState(p.vaultLpStateData) : null;
  const lpPortfolio = st ? st.lpPortfolio : p.lpHint ?? null;
  const slotOff = assetSlotsOff(layout);
  const profile = parseAssetOracleProfileV17(p.data, slotOff);
  const pinned = band.pinSinceSlot !== 0n && currentSlot > band.pinSinceSlot;
  const ctx: V22MarketCtx = {
    marketAddress: p.marketAddress,
    label: p.label,
    market,
    programId: p.programId,
    data: p.data,
    readSlot: p.readSlot,
    layout,
    slots: det.slots,
    refresh,
    band,
    isBand: band.bandBps !== 0n,
    isRent: band.rentMaxE9PerSlot !== 0n,
    pinDurationSlots: pinned ? currentSlot - band.pinSinceSlot : 0n,
    registryData: p.registryData,
    registryDomain,
    bound,
    ext,
    bond,
    lpPortfolio,
    vaultLpState,
    seniorDrawOutstandingAtoms: st ? st.seniorDrawOutstandingAtoms : 0n,
    oracleMode: profile.oracleMode,
    oracleLegCount: profile.oracleLegCount,
    oracleLegFeeds: profile.oracleLegFeeds.slice(0, profile.oracleLegCount),
    sdk: { programId: p.programId, market, registryDomain, ...(lpPortfolio ? { lpPortfolio } : {}) },
  };
  return { ok: true, ctx };
}

/** The oracle leg accounts an observation crank must carry on this market ([] for AUTH_MARK; the legs for Hybrid). */
export function crankOracleAccounts(ctx: Pick<V22MarketCtx, "oracleMode" | "oracleLegFeeds">): PublicKey[] {
  return ctx.oracleMode === 1 ? [...ctx.oracleLegFeeds] : [];
}

/** One read of market + registry + vault_lp_state, then {@link buildV22MarketCtx}. Never throws. */
export async function loadV22Market(
  conn: Pick<Connection, "getMultipleAccountsInfoAndContext">,
  entry: { marketAddress: string; label: string; lpPortfolio?: string },
  programId: PublicKey,
): Promise<V22MarketLoad> {
  try {
    const market = new PublicKey(entry.marketAddress);
    const [registry] = deriveLpVaultRegistry(programId, market);
    const res = await conn.getMultipleAccountsInfoAndContext([market, registry, deriveVaultLpState(programId, market)], "processed");
    const [m, r, s] = res.value;
    if (!m) return { ok: false, reason: "unreadable", detail: "market account not found" };
    let lpHint: PublicKey | null = null;
    try {
      lpHint = entry.lpPortfolio ? new PublicKey(entry.lpPortfolio) : null;
    } catch {
      lpHint = null;
    }
    return buildV22MarketCtx({
      marketAddress: entry.marketAddress,
      label: entry.label,
      programId,
      data: new Uint8Array(m.data),
      readSlot: res.context.slot,
      registryData: r ? new Uint8Array(r.data) : null,
      vaultLpStateData: s ? new Uint8Array(s.data) : null,
      lpHint,
    });
  } catch (err) {
    return { ok: false, reason: "unreadable", detail: err instanceof Error ? err.message : String(err) };
  }
}
