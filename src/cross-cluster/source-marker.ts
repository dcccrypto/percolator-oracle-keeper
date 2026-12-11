/**
 * cross-cluster/source-marker.ts
 *
 * D6 (2026-12-10): an "update marker" is a value inside the source account that moves only when the source itself is
 * written (a swap, a fee update). The frozen-source withhold (held-mark-guard.ts) uses it so a pegged or static pool that
 * is still being traded keeps pushing, and only a source whose data has stopped moving is withheld.
 *
 * Adapters:
 *   meteora-dlmm  : LbPair.v_parameters.last_update_timestamp (i64 @56; static params 8..40, v_parameters 40..72, the
 *                   timestamp follows volatility_accumulator, volatility_reference, index_reference, padding). Checked
 *                   against live mainnet bytes 2026-12-10 (value == chain time minus ~30 s on an active pool).
 *   raydium-clmm  : PoolState fee_growth_global_0_x64 @277, fee_growth_global_1_x64 @293 (u128 each), protocol_fees_token_0
 *                   @309, protocol_fees_token_1 @317 (u64 each). Every fee-bearing swap increments one of them; the sum
 *                   changed between live reads on 2026-12-10 while swap_in_amount_* (@325..) did not (unused), so those
 *                   are not used. The pool's reward timestamps stop at reward end and are not used either.
 *   pumpswap      : none. The price is the vault ratio and neither the pool account nor the token accounts carry a
 *                   timestamp or counter. Falls back to the price-unchanged rule.
 * Pure: no I/O.
 */

const MASK_128 = (1n << 128n) - 1n;

function u64(d: Uint8Array, off: number): bigint {
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(off, true);
}
function u128(d: Uint8Array, off: number): bigint {
  return u64(d, off) | (u64(d, off + 8) << 64n);
}

export const METEORA_DLMM_MARKER_OFF = 56;
export const RAYDIUM_CLMM_FEE_GROWTH_0_OFF = 277;
export const RAYDIUM_CLMM_FEE_GROWTH_1_OFF = 293;
export const RAYDIUM_CLMM_PROTOCOL_FEES_0_OFF = 309;
export const RAYDIUM_CLMM_PROTOCOL_FEES_1_OFF = 317;
const RAYDIUM_CLMM_MARKER_END = 325;

/** Dex types whose adapter exposes an update marker. */
export const DEX_TYPES_WITH_MARKER: readonly string[] = ["meteora-dlmm", "raydium-clmm"];

/**
 * The source's update marker as a bigint, or null when this adapter exposes none (or the account is too short).
 * Only equality / change matters to the caller; the value is a timestamp (meteora) or a monotone fee counter (clmm).
 */
export function sourceMarkerFor(dexType: string, data: Uint8Array): bigint | null {
  if (dexType === "meteora-dlmm") {
    if (data.length < METEORA_DLMM_MARKER_OFF + 8) return null;
    return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigInt64(METEORA_DLMM_MARKER_OFF, true);
  }
  if (dexType === "raydium-clmm") {
    if (data.length < RAYDIUM_CLMM_MARKER_END) return null;
    return (
      (u128(data, RAYDIUM_CLMM_FEE_GROWTH_0_OFF) +
        u128(data, RAYDIUM_CLMM_FEE_GROWTH_1_OFF) +
        u64(data, RAYDIUM_CLMM_PROTOCOL_FEES_0_OFF) +
        u64(data, RAYDIUM_CLMM_PROTOCOL_FEES_1_OFF)) &
      MASK_128
    );
  }
  return null;
}
