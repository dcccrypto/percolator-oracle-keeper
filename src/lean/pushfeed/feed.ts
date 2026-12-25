/**
 * The two layouts of a PushFeed feed account. v1 (512 bytes, magic "FEED") has the price only: the pushers themselves keep it from moving too fast (value.ts limitMove).
 * v2 (576 bytes, magic "PFR2") also has the price that the market follows, which the PROGRAM moves by at most 10 % per 150 slots, and the open-interest cap:
 * there the pushers post what they see, so that the program can tell how far the market is behind. A Post and the posts in the account are the same in both.
 */
import { FEED_SIZE as V1_SIZE, parseFeed as parseV1 } from "./client.ts";
import { FEED_SIZE as V2_SIZE, parseFeed as parseV2 } from "../rewrite/vendor/companions/pushfeed.js";

const FEED = 0x44454546, PFR2 = 0x32524650, /** the second mark of a v2 feed, at byte 32 */ PFR2_SECOND = 0x41444650;
export type AnyFeed = ReturnType<typeof parseV1> & { /** v2 only */ limited?: { price: bigint; slot: bigint; capUsd: bigint } };
/** null = no feed account of either layout */
export function parseAnyFeed(data: Uint8Array): AnyFeed | null {
  const b = Buffer.from(data);
  if (b.length === V1_SIZE) return b.readUInt32LE(0) === PFR2 ? null : parseV1(b);
  if (b.length !== V2_SIZE || b.readUInt32LE(0) !== PFR2 || b.readUInt32LE(32) !== PFR2_SECOND) return null;
  const f = parseV2(b);
  return { ...f, limited: { price: f.limPrice, slot: f.limSlot, capUsd: f.capUsd } };
}
export { V1_SIZE, V2_SIZE, FEED, PFR2 };
