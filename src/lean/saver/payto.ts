/**
 * saver/payto.ts — which token account takes the creator's part of the fees.
 *
 * The program takes any token account of the classic Token program with the right mint, owned by the recorded creator and not frozen (Launcher.lean `checkDestTok`). A creator can hand their usual
 * (associated) account to another key: it is then refused for good (908), the fees wait, and whoever leaves the market's buffer meanwhile leaves without a share of them. So another account of the
 * creator's is taken then. We can make one without the creator, at an address that follows from our key and theirs and is found again. SOL that somebody sent to such an address is no hindrance.
 *
 * The addresses of the further ones are the same (for the same payer) as those of `creatorFeeAccount` of @percolator/lean (percolator-sdk). Unlike it, this does not look for an account that
 * somebody else made for the creator.
 */
import { PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createInitializeAccount3Instruction } from "@solana/spl-token";

/** the rent of a token account, lamports; and how many further accounts we try for one creator */
const RENT = 2_039_280, FURTHER = 4;
type Account = { owner: PublicKey; data: Buffer } | null;
export interface Further { seed: string; at: PublicKey }

export const takes = (a: Account, mint: PublicKey, owner: PublicKey): boolean => !!a && a.owner.equals(TOKEN_PROGRAM_ID) && a.data.length >= 165 && a.data.subarray(0, 32).equals(mint.toBuffer()) && a.data.subarray(32, 64).equals(owner.toBuffer()) && a.data[108] === 1;
/** no account here yet: it can be made, also when somebody has sent SOL to the address */
export const nothingThere = (a: Account): boolean => !a || (a.owner.equals(SystemProgram.programId) && a.data.length === 0);

export const further = (payer: PublicKey, creator: PublicKey): Promise<Further[]> => Promise.all(Array.from({ length: FURTHER }, async (_, i) => { const seed = `fees${i}:${creator.toBase58()}`.slice(0, 32); return { seed, at: await PublicKey.createWithSeed(payer, seed, TOKEN_PROGRAM_ID) }; }));

/** `make` goes in front of the payout. `once`: it makes a further account, which can be made only once */
export interface To { at: PublicKey; make: TransactionInstruction[]; once: boolean }
/** the usual account when it can take the fees or is not there yet, else the first further one that can, else the first that can be made; null: none. `others` and `read` are looked at only when the usual one is spoilt */
export function creatorTo(o: { payer: PublicKey; creator: PublicKey; mint: PublicKey; usual: PublicKey; has: Account; others: readonly Further[]; read: (at: PublicKey) => Account }): To | null {
  const { payer, creator, mint, usual, has } = o;
  if (takes(has, mint, creator)) return { at: usual, make: [], once: false };
  if (nothingThere(has)) return { at: usual, make: [createAssociatedTokenAccountIdempotentInstruction(payer, usual, creator, mint)], once: false };
  const ready = o.others.find((x) => takes(o.read(x.at), mint, creator)); if (ready) return { at: ready.at, make: [], once: false };
  const x = o.others.find((y) => nothingThere(o.read(y.at))); if (!x) return null;
  return { at: x.at, once: true, make: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: x.at, lamports: RENT }), SystemProgram.allocate({ accountPubkey: x.at, basePubkey: payer, seed: x.seed, space: 165, programId: TOKEN_PROGRAM_ID }), createInitializeAccount3Instruction(x.at, mint, creator, TOKEN_PROGRAM_ID)] };
}
