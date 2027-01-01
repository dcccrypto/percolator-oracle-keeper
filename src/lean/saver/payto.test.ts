/** Which account takes the creator's part, against the program's rule (Launcher.lean `checkDestTok`), and that the largest payout fits into a transaction. e2e/helper.test.ts pays on the programs. */
import assert from "node:assert/strict";
import test from "node:test";
import { ComputeBudgetProgram, PublicKey, SystemInstruction, SystemProgram, Transaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { distribute } from "../rewrite/vendor/companions/launcher.js";
import { creatorTo, further, nothingThere, takes } from "./payto.js";

const key = (n: number) => new PublicKey(Uint8Array.from({ length: 32 }, () => n));
const payer = key(1), creator = key(2), mint = key(3), stranger = key(4), usual = getAssociatedTokenAddressSync(mint, creator, true);
/** the app and the package @percolator/lean hold the same address */
const FIRST = "AZTB3TkcS757WN7yefE5oA9dBp2TonmP6FJnK2P2VZMk";
const token = (owner = creator, state = 1, of = mint) => { const data = Buffer.alloc(165); of.toBuffer().copy(data, 0); owner.toBuffer().copy(data, 32); data[108] = state; return { owner: TOKEN_PROGRAM_ID, data }; };
const sol = { owner: SystemProgram.programId, data: Buffer.alloc(0) };

test("a token account of this mint and this owner that is not frozen takes fees, and nothing else", () => {
  assert.ok(takes(token(), mint, creator));
  for (const a of [null, token(stranger), token(creator, 2), token(creator, 0), token(creator, 1, stranger), sol, { ...token(), owner: stranger }, { ...token(), data: token().data.subarray(0, 164) }]) assert.ok(!takes(a, mint, creator));
  assert.ok(nothingThere(null) && nothingThere(sol) && !nothingThere(token()) && !nothingThere({ owner: stranger, data: Buffer.alloc(0) }));
});
test("the creator's account: the usual one, else a further one that is there, else one that can be made, else none", async () => {
  const others = await further(payer, creator), at = new Map<string, ReturnType<typeof token>>(), ask = (has: ReturnType<typeof token> | null) => creatorTo({ payer, creator, mint, usual, has, others, read: (k) => at.get(k.toBase58()) ?? null });
  assert.equal(others.length, 4); assert.equal(others[0].at.toBase58(), FIRST);
  assert.deepEqual(ask(token()), { at: usual, make: [], once: false }); for (const has of [null, sol]) { const t = ask(has)!; assert.ok(t.at.equals(usual) && t.make.length === 1 && !t.once); }
  for (const spoilt of [token(stranger), token(creator, 2)]) { const t = ask(spoilt)!; assert.ok(t.once && t.at.equals(others[0].at)); assert.equal(t.make.length, 3); assert.equal(SystemInstruction.decodeAllocateWithSeed(t.make[1]).space, 165); }
  at.set(others[2].at.toBase58(), token()); assert.deepEqual(ask(token(stranger)), { at: others[2].at, make: [], once: false }); for (const x of others) at.set(x.at.toBase58(), token(stranger)); assert.equal(ask(token(stranger)), null);
});
test("the largest payout fits into one transaction: all three accounts to make, a further one for the creator, and a market with a pool share", async () => {
  const others = await further(payer, creator), him = creatorTo({ payer, creator, mint, usual, has: token(stranger), others, read: () => null })!, k = (n: number) => key(20 + n);
  const make = (owner: PublicKey) => createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, owner, true), owner, mint);
  const pay = distribute(k(0), { cfg: k(1), record: k(2), percolator: k(3), dex: k(4), market: k(5), splitPda: k(6), mint, dexVault: k(7), protocolTok: getAssociatedTokenAddressSync(mint, k(8), true), creatorTok: him.at, tokenProgram: TOKEN_PROGRAM_ID, bufTok: getAssociatedTokenAddressSync(mint, k(6), true), bufPool: k(9), liquidity: { cfg: k(10), portfolio: k(11) } });
  const tx = new Transaction({ feePayer: payer, recentBlockhash: PublicKey.default.toBase58() }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), make(k(8)), ...him.make, make(k(6)), pay, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }));
  const size = 1 + 64 + tx.serializeMessage().length; assert.ok(size <= 1_232, `${size}`);
});
