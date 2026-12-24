/**
 * tx-v1.ts — encodes the larger transaction format (SIMD-0385, version 1: 4,096 bytes, no lookup tables; active on devnet since 3 Sep and mainnet since 15 Sep 2026).
 * @solana/web3.js 1.x cannot write it. The account order and the header are those of a legacy message, so they come from web3.js; only the frame is ours:
 *   129 | header 3 x u8 | config mask u32 | blockhash 32 | instructions u8 | addresses u8 | addresses | config values | instruction heads | instruction bodies | signatures
 * The signatures come last and sign everything before them. The compute limit and the priority fee are fields of the frame, not instructions.
 */
import { createPrivateKey, sign as edSign } from "node:crypto";
import { ComputeBudgetProgram, Transaction, type AddressLookupTableAccount, type PublicKey, type TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import bs58 from "bs58";

export const V1_MAX_BYTES = 4096, V0_MAX_BYTES = 1232, V1_MAX_SIGNERS = 12, V1_MAX_KEYS = 64, V1_MAX_IXS = 64;
/** v1 has no default that is large enough: without this field a transaction that runs the Pyth programs is refused (MaxLoadedAccountsDataSizeExceeded, Agave 4.4.2). 8 units of block cost for each 32 KiB. */
export const LOADED_BYTES = 8 * 1024 * 1024;
export interface TxFrame { payer: PublicKey; blockhash: string; units: number; /** priority fee of the whole transaction, lamports */ priorityLamports?: bigint; /** v1: programs and accounts that it loads, bytes */ loadedBytes?: number }
export interface Signer { publicKey: PublicKey; secretKey: Uint8Array }

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
export const ed25519Sign = (msg: Uint8Array, k: Signer): Buffer => edSign(null, msg, createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(k.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" }));

/** The bytes that every signer signs, and the signers in the order of their signatures. */
export function v1Message(ixs: TransactionInstruction[], f: TxFrame): { bytes: Buffer; signers: PublicKey[] } {
  if (ixs.some((x) => x.programId.equals(ComputeBudgetProgram.programId))) throw new Error("v1: the compute limit and the fee belong in the frame, not in an instruction");
  const m = new Transaction({ feePayer: f.payer, recentBlockhash: f.blockhash }).add(...ixs).compileMessage(), n = m.header.numRequiredSignatures;
  if (n > V1_MAX_SIGNERS || m.accountKeys.length > V1_MAX_KEYS || m.instructions.length > V1_MAX_IXS) throw new Error(`v1: ${n} signers, ${m.accountKeys.length} accounts, ${m.instructions.length} instructions`);
  const fee = f.priorityLamports ?? 0n, mask = (fee > 0n ? 3 : 0) | 4 | 8, o = fee > 0n ? 8 : 0, vals = Buffer.alloc(o + 8);
  if (fee > 0n) vals.writeBigUInt64LE(fee, 0); vals.writeUInt32LE(f.units, o); vals.writeUInt32LE(f.loadedBytes ?? LOADED_BYTES, o + 4);
  const head = Buffer.alloc(8); head[0] = 129; head[1] = n; head[2] = m.header.numReadonlySignedAccounts; head[3] = m.header.numReadonlyUnsignedAccounts; head.writeUInt32LE(mask, 4);
  const data = m.instructions.map((x) => Buffer.from(bs58.decode(x.data)));
  const heads = m.instructions.map((x, i) => { const b = Buffer.alloc(4); b[0] = x.programIdIndex; b[1] = x.accounts.length; b.writeUInt16LE(data[i]!.length, 2); return b; });
  const bytes = Buffer.concat([head, Buffer.from(bs58.decode(f.blockhash)), Buffer.from([m.instructions.length, m.accountKeys.length]), ...m.accountKeys.map((k) => k.toBuffer()), vals, ...heads, ...m.instructions.flatMap((x, i) => [Buffer.from(x.accounts), data[i]!])]);
  if (bytes.length + 64 * n > V1_MAX_BYTES) throw new RangeError(`v1: ${bytes.length + 64 * n} bytes`);
  return { bytes, signers: m.accountKeys.slice(0, n) };
}

/** A legacy or lookup-table (v0) message for clusters or senders without v1. */
export function v0Message(ixs: TransactionInstruction[], f: TxFrame, tables: AddressLookupTableAccount[] = []): { bytes: Buffer; signers: PublicKey[] } {
  const fee = f.priorityLamports ?? 0n, pre = [ComputeBudgetProgram.setComputeUnitLimit({ units: f.units }), ...(fee > 0n ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: (fee * 1_000_000n) / BigInt(f.units) })] : [])];
  const m = new TransactionMessage({ payerKey: f.payer, recentBlockhash: f.blockhash, instructions: [...pre, ...ixs] }).compileToV0Message(tables);
  let bytes: Buffer; try { bytes = Buffer.from(m.serialize()); } catch (e) { if (e instanceof RangeError) throw new RangeError("v0: over 1,232 bytes"); throw e; }
  const n = m.header.numRequiredSignatures; if (bytes.length + 1 + 64 * n > V0_MAX_BYTES) throw new RangeError(`v0: ${bytes.length + 1 + 64 * n} bytes`);
  return { bytes, signers: m.staticAccountKeys.slice(0, n) };
}

/** Message and signatures as they go to the wire. `sigs` in the order of `signers`. */
export function wire(version: 0 | 1, bytes: Buffer, sigs: Buffer[]): Buffer {
  return version === 1 ? Buffer.concat([bytes, ...sigs]) : Buffer.concat([Buffer.from([sigs.length]), ...sigs, bytes]);
}
export const sigOf = (sigs: Buffer[]): string => bs58.encode(sigs[0]!);
