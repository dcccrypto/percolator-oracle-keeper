/** Post batching and transaction building: split by MEASURED serialized size (<= 1232 B) and by the program's 28-entry cap. */
import { createHash } from "node:crypto";
import { AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, TransactionMessage, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { BATCH_MAX, post, type PostEntry } from "./client.ts";

export const MAX_TX_BYTES = 1232;
const DUMMY_BLOCKHASH = "11111111111111111111111111111111";
export interface Ctx { prog: PublicKey; pusher: PublicKey; set: PublicKey; keyIdx: number; /** what a Post offers for its place in a block; none on devnet */ fee?: { units: number; microLamports: number } }
/** the Post is the last instruction */
const withFee = (c: Ctx, ix: TransactionInstruction): TransactionInstruction[] => (c.fee ? [ComputeBudgetProgram.setComputeUnitLimit({ units: c.fee.units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: c.fee.microLamports }), ix] : [ix]);
export type TxMode = "legacy" | "v0";

export const postIx = (c: Ctx, entries: PostEntry[], digest: Buffer = Buffer.alloc(32)): TransactionInstruction =>
  post(c.prog, { pusher: c.pusher, set: c.set, keyIdx: c.keyIdx, digest, entries });

/** Serialized size (signature(s) included) of a Post of `entries`. legacy, or v0 with `lut` (accounts found in the table are replaced by 1-byte indexes). */
export function postTxSize(c: Ctx, entries: PostEntry[], lut?: AddressLookupTableAccount | null): { legacy: number; v0: number | null } {
  const ix = withFee(c, postIx(c, entries));
  // message size + signature section; VersionedTransaction.serialize() throws past 1232 B, and the planner must see the size to decide where to cut
  const mk = (v0: boolean) => {
    const m = new TransactionMessage({ payerKey: c.pusher, recentBlockhash: DUMMY_BLOCKHASH, instructions: ix });
    const msg = v0 ? m.compileToV0Message(lut ? [lut] : []) : m.compileToLegacyMessage();
    return msg.serialize().length + 1 + 64 * msg.header.numRequiredSignatures;
  };
  return { legacy: mk(false), v0: lut ? mk(true) : null };
}
/** the smallest form this pusher can actually send */
export const minPostSize = (c: Ctx, entries: PostEntry[], lut?: AddressLookupTableAccount | null): number => { const s = postTxSize(c, entries, lut); return s.v0 === null ? s.legacy : Math.min(s.legacy, s.v0); };

/** Greedy in-order split: each batch holds at most `maxEntries` and `size(batch) <= maxBytes`. A single entry that cannot fit is an error. */
export function planBatches<E>(items: E[], size: (batch: E[]) => number, maxEntries = BATCH_MAX, maxBytes = MAX_TX_BYTES): E[][] {
  const out: E[][] = []; let cur: E[] = [];
  for (const it of items) {
    if (cur.length && (cur.length >= maxEntries || size([...cur, it]) > maxBytes)) { out.push(cur); cur = []; }
    cur.push(it);
    if (size(cur) > maxBytes) throw new Error("one Post entry does not fit in a transaction");
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Legacy when it fits, else v0 with the lookup table. Signed with the pusher key (which is also the fee payer). */
export function buildPostTx(c: Ctx, payer: Keypair, entries: PostEntry[], digest: Buffer, blockhash: string, lut?: AddressLookupTableAccount | null): { tx: VersionedTransaction; mode: TxMode; bytes: number } {
  const sz = postTxSize(c, entries, lut);
  const ixs = withFee(c, postIx(c, entries, digest));
  const m = new TransactionMessage({ payerKey: c.pusher, recentBlockhash: blockhash, instructions: ixs });
  const v0 = sz.legacy > MAX_TX_BYTES;
  if (v0 && (sz.v0 === null || sz.v0 > MAX_TX_BYTES)) throw new Error(`Post of ${entries.length} entries is ${Math.min(sz.legacy, sz.v0 ?? Infinity)} B, over ${MAX_TX_BYTES}`);
  const tx = new VersionedTransaction(v0 ? m.compileToV0Message([lut!]) : m.compileToLegacyMessage());
  tx.sign([payer]);
  return { tx, mode: v0 ? "v0" : "legacy", bytes: tx.serialize().length };
}
export const sha256 = (b: Buffer | string): Buffer => createHash("sha256").update(b).digest();
