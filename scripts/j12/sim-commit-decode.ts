import * as sdk from "@percolatorct/sdk";
import { detectLayout, engineSlotBase, assetSlotsOff } from "../../src/cross-cluster/market-layout.ts";
const u64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset).getBigUint64(o, true);
export function decode(d: Uint8Array) {
  const det: any = detectLayout(d); const L = det.layout; const e = engineSlotBase(L, 0);
  const prof: any = (sdk as any).parseAssetOracleProfileV17(d, assetSlotsOff(L));
  return { target: u64(d, e + L.asset.rawOracleTargetPrice), pLast: u64(d, e + L.asset.effectivePrice), slotLast: u64(d, e + L.asset.slotLast), fundPxLast: u64(d, e + 33), mark: prof.markEwmaE6 as bigint, markSlot: prof.markEwmaLastSlot as bigint };
}
