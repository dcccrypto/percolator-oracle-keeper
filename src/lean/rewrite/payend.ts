/**
 * rewrite/payend.ts — the fees of a market that has ended, where the stakers' part is kept for them.
 *
 * A config of the Launcher can ask that, once a market has ended, the stakers' part of its fees is not paid into the buffer but kept for them in a token account of the market's fee address
 * (percolator-lean companions/docs/market-end.md). `Distribute` does that only on data `[2, 1]`, and once something is kept only with the account that the record names: whoever paid first chose it.
 * Only a market of such a config names the Clock sysvar as `rentTo` (LaunchMarket sets it), so its own account says all that is needed; every other market is paid as before.
 */
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey, SYSVAR_CLOCK_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import { STATUS } from "./vendor/core2/index.js";

/** in the launcher's record: how much is kept, and the token account that holds it. In `Distribute`: the places of the record, of the market and of the stakers' token account */
const KEPT = 224, KEPT_AT = 232, RECORD = 1, MARKET = 4, STAKERS = 11, DISTRIBUTE = 2;

export const endedKeeping = (m: { status: number; rentTo: PublicKey }): boolean => m.status === STATUS.RESOLVED && m.rentTo.equals(SYSVAR_CLOCK_PUBKEY);
/** the account that holds what is kept; null: nothing is kept yet, so any will do */
export const keptAt = (record: Buffer): PublicKey | null => (record.readBigUInt64LE(KEPT) === 0n ? null : new PublicKey(record.subarray(KEPT_AT, KEPT_AT + 32)));
const isPay = (launcher: PublicKey) => (x: TransactionInstruction): boolean => x.programId.equals(launcher) && x.data[0] === DISTRIBUTE;
/** whose payout is among these instructions? */
export const paidBy = (launcher: PublicKey, ixs: readonly TransactionInstruction[]): { record: PublicKey; market: PublicKey } | null => { const x = ixs.find(isPay(launcher)); return x ? { record: x.keys[RECORD]!.pubkey, market: x.keys[MARKET]!.pubkey } : null; };
/** the instructions of a payout as such a market takes them. `at`: `keptAt` of its record. An account that was to be made for the stakers' part and is not used is not made */
export function keeping(launcher: PublicKey, ixs: readonly TransactionInstruction[], at: PublicKey | null): TransactionInstruction[] {
  const is = isPay(launcher), pay = ixs.find(is); if (!pay) return [...ixs];
  const usual = pay.keys[STAKERS]!.pubkey, to = at ?? usual, unused = (x: TransactionInstruction) => !to.equals(usual) && x.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) && x.keys[1]!.pubkey.equals(usual);
  return ixs.filter((x) => !unused(x)).map((x) => (is(x) ? new TransactionInstruction({ programId: launcher, keys: x.keys.map((k, i) => (i === STAKERS ? { ...k, pubkey: to } : k)), data: Buffer.from([DISTRIBUTE, 1]) }) : x));
}
