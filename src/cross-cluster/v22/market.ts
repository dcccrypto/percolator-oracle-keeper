/**
 * cross-cluster/v22/market.ts
 *
 * Reads one v2.2 market into a typed context for the v2.2 crankers: layout (VERSION 19, LENGTH-TILED: variant B 4059-B or
 * variant D 4107-B, market-layout.ts tileMarketLayout; anything else is refused),
 * header / asset state, the LP-vault registry flags (bound / ext / BOND), the bound vault LP, the asset's oracle
 * profile, and the band / rent state.
 *
 * Offsets that are NOT in the SDK table live in market-layout.ts (`V22_B_LAYER` / `V22_D_LAYER`, selected per tiled row by
 * `v22LayerFor`). Variant B (engine db019142 offset_of!, also verified on the six live 4059-B accounts):
 *   config band / rent words   header-relative 281..329:  band_bps 281, band_max_epoch_slots 289,
 *                              band_max_pin_slots 297, rent_max_e9_per_slot 305, band_max_positions_per_side 313,
 *                              band_min_leg_notional 321   (the config ends where asset_slot_capacity @329 begins)
 *   asset band / rent words    engine-slot-relative (asset state = first field, 627 B):
 *                              band_anchor_price 515, band_anchor_slot 523, band_epoch 531,
 *                              band_uncertified_long 539 / short 547, band_liq_pending_long 555 / short 563,
 *                              band_pin_since_slot 571, rent_index_long 579 (u128), rent_index_short 595, rent_unrouted 611
 *   Variant D (engine 514e416d offset_of!): config words -16 (band_bps 265 .. band_min_leg_notional 305) and asset band /
 *   rent words +32 (band_anchor_price 547 .. rent_unrouted 643); see market-layout.ts.
 *   registry bond flag         `_reserved[2]` = struct byte 146 -> absolute 16 + 146 (bound 144, ext 145; Wave C review)
 */
import { PublicKey } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";
import { ACCOUNT_KIND, UnknownLayoutError, deriveLpVaultRegistry, parseAssetOracleProfileV17, parseLpVaultRegistry, resolveLayout } from "@percolatorct/sdk";
import { noteLayoutGuardRefusal } from "../layout-guard-metrics.ts";
import type { MarketV22 } from "@percolatorct/sdk";
import { V22_B_ASSET_BAND_OFF, V22_B_CONFIG_OFF, assetSlotsOff, detectLayout, engineSlotBase, describeUnknownLayout, v22LayerFor, wrapperSlotBase } from "../market-layout.ts";
import * as sdk from "@percolatorct/sdk";
import type { MarketLayout } from "../market-layout.ts";
import { refreshStateForMarket } from "../multi-asset.ts";
import type { MarketRefreshState } from "../positioned-refresh.ts";
import { decodeVaultLpState, deriveVaultLpState } from "../resolved-portfolio-cleanup.ts";
import { lpVaultRegistryBound, lpVaultRegistryExtFlag } from "../registry-flags.ts";

export const REGISTRY_BOND_FLAG_OFF = 16 + 146;
export function lpVaultRegistryBondFlag(data: Uint8Array): boolean {
  return data.length > REGISTRY_BOND_FLAG_OFF && data[REGISTRY_BOND_FLAG_OFF] === 1;
}

/**
 * VARIANT-B offsets (unchanged numbers; the single source is now market-layout.ts `V22_B_LAYER`). Readers must NOT use these
 * directly on a market account: they take the offsets of the DETECTED row (`v22LayerFor(layout)`), which is variant D's
 * (`V22_D_LAYER`, every band word +32, config words -16) on a 4107-B market.
 */
export const V22_CONFIG_OFF = V22_B_CONFIG_OFF;
export const V22_ASSET_BAND_OFF = V22_B_ASSET_BAND_OFF;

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
  /**
   * J12 r3 (round-2 finding 10): the bound vault LP exactly as the WRAPPER reads it for the crank tail
   * (`split_vault_lp_counterparty`: the first asset whose AssetVaultLpV18 record has the bound flag, its vault_lp_portfolio).
   * null = no bound record, or undecodable. The keeper appends the LP tail only when this equals the vault_lp_state LP.
   */
  wrapperBoundLp: PublicKey | null;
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

/** Band / rent state of `assetIndex`, at the offsets of the DETECTED row (B or D). Throws on a row the v2.2 layer does not drive. */
export function readBand(data: Uint8Array, layout: MarketLayout, assetIndex = 0, currentSlot = 0n): BandState {
  const v22 = v22LayerFor(layout);
  if (!v22) throw new Error(`readBand: layout ${layout.id} has no v2.2 band / rent words`);
  const C = v22.config;
  const A = v22.assetBand;
  const g = layout.groupOff;
  const e = engineSlotBase(layout, assetIndex);
  const pin = u64(data, e + A.pinSinceSlot);
  void currentSlot;
  return {
    bandBps: u64(data, g + C.bandBps),
    maxEpochSlots: u64(data, g + C.bandMaxEpochSlots),
    maxPinSlots: u64(data, g + C.bandMaxPinSlots),
    rentMaxE9PerSlot: u64(data, g + C.rentMaxE9PerSlot),
    maxPositionsPerSide: u64(data, g + C.bandMaxPositionsPerSide),
    pinSinceSlot: pin,
    epoch: u64(data, e + A.epoch),
    uncertifiedLong: u64(data, e + A.uncertifiedLong),
    uncertifiedShort: u64(data, e + A.uncertifiedShort),
    liqPendingLong: u64(data, e + A.liqPendingLong),
    liqPendingShort: u64(data, e + A.liqPendingShort),
  };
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
  // Variant B (4059-B) and variant D (4107-B) are both driven: every band / rent / margin word below is read at the offsets
  // of the row detectLayout TILED (v22LayerFor), never by VERSION. Stage A stays refused (its portfolios are 10,091 B).
  if (!v22LayerFor(layout)) {
    return {
      ok: false,
      reason: layout.id === "v2.2-drift" ? "layout-unsupported" : "not-v22",
      detail: layout.id === "v2.2-drift" ? "stage-A v2.2 layout (10,091 B portfolios): the SDK parser reads variant B / D portfolios only" : `layout ${layout.id}`,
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
    try {
      registryDomain = Number(parseLpVaultRegistry(p.registryData).domain);
    } catch {
      // domain stays 0; the flags below are read from their own bytes
    }
    try {
      bound = lpVaultRegistryBound(p.registryData);
    } catch {
      bound = false; // an invalid bound byte reads as unbound: the jobs that need the vault skip
    }
    ext = lpVaultRegistryExtFlag(p.registryData);
    bond = lpVaultRegistryBondFlag(p.registryData);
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
    wrapperBoundLp: wrapperBoundVaultLp(p.data, layout, det.slots),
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

/**
 * J12 r3: the wrapper's bound vault LP (`market_bound_vault_asset` + `read_asset_vault_lp_from_view(..).vault_lp_portfolio`,
 * percolator-prog 30081c90 :37784, :31990-31996): the first configured asset whose AssetVaultLpV18 record (128 B at
 * ASSET_VAULT_LP_SLOT_OFF_P3 of the asset's wrapper slot) has the bound bit. null when none is bound or a record does not decode.
 */
export function wrapperBoundVaultLp(data: Uint8Array, layout: MarketLayout, slots: number): PublicKey | null {
  const sdkAny = sdk as unknown as {
    ASSET_VAULT_LP_SLOT_OFF_P3: number;
    ASSET_VAULT_LP_LEN_P3: number;
    decodeAssetVaultLpRecordP3: (rec: Uint8Array) => { bound: boolean; vaultLpPortfolio: PublicKey | null };
  };
  try {
    for (let i = 0; i < slots; i++) {
      const off = wrapperSlotBase(layout, i) + sdkAny.ASSET_VAULT_LP_SLOT_OFF_P3;
      if (off + sdkAny.ASSET_VAULT_LP_LEN_P3 > data.length) return null;
      const rec = sdkAny.decodeAssetVaultLpRecordP3(data.subarray(off, off + sdkAny.ASSET_VAULT_LP_LEN_P3));
      if (rec.bound) return rec.vaultLpPortfolio ? new PublicKey(rec.vaultLpPortfolio.toBase58()) : null;
    }
  } catch {
    return null;
  }
  return null;
}

