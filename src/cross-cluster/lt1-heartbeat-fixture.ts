// RC27-1 test fixture: a real v18 market account with the asset-0 LT-1 liveness fields set.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { assetSlotsOff, detectLayout } from "./market-layout.ts";
import { V17_ASSET_ORACLE_PROFILE_LEN } from "@percolatorct/sdk";
import { PROFILE_EXIT_LIVE_SLOT_OFF, PROFILE_LAST_GOOD_ORACLE_SLOT_OFF, PROFILE_MARK_EWMA_E6_OFF } from "./lt1-heartbeat.ts";

const here = dirname(fileURLToPath(import.meta.url));
export function lt1Market(mark: bigint, lastGood: bigint, exitLive: bigint, oracleSeq?: bigint): Uint8Array {
  const d = new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "cate-market-v18.b64"), "utf8").trim(), "base64"));
  const det = detectLayout(d);
  assert.ok(det.known, "fixture layout known");
  const p = assetSlotsOff(det.layout);
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  v.setBigUint64(p + PROFILE_MARK_EWMA_E6_OFF, mark, true);
  v.setBigUint64(p + PROFILE_LAST_GOOD_ORACLE_SLOT_OFF, lastGood, true);
  for (let i = 0; i < 6; i++) d[p + PROFILE_EXIT_LIVE_SLOT_OFF + i] = Number((exitLive >> BigInt(8 * i)) & 0xffn);
  // RC29-2: the asset control sequences follow the oracle profile; oracle_observation is the first u64.
  if (oracleSeq !== undefined) v.setBigUint64(p + V17_ASSET_ORACLE_PROFILE_LEN, oracleSeq, true);
  return d;
}
