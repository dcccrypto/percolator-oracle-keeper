/** What a payout of a market that has ended looks like under a config that keeps the stakers' part for them, and that every other payout stays as it was (payend.ts, payouts.ts) */
import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { deriveSplitPda } from "./vendor/companions/launcher.js";
import { Payouts } from "./payouts.js";

const key = () => Keypair.generate().publicKey, record = (kept: bigint, at = PublicKey.default) => { const b = Buffer.alloc(272); b.writeBigUInt64LE(kept, 224); at.toBuffer().copy(b, 232); return b; };
/** the payout of one market with $6 waiting; `kept`: null = its record was not read */
function payout(o: { status: number; rentTo: PublicKey; kept?: Buffer | null }) {
  const launcher = key(), under = key(), rec = key(), market = key(), mint = key(), s: any = { key: market.toBase58(), market, name: "T", record: rec, creator: key(), under }, m: any = { status: o.status, rentTo: o.rentTo, rewardAccrued: 6_000_000n, bufferAuth: key() };
  const p = new Payouts({ pins: { launcher, percolator: key(), dex: key() }, registry: { cfgs: new Map([[under.toBase58(), { quoteMint: mint, protocolOwner: key() }]]) }, batch: { ready: () => true }, budgets: { try: () => true }, payer: key(), now: () => 1, log: () => undefined } as any);
  const markets = new Map([[s.key, m]]), asked = p.wants(new Map([[s.key, s]]), markets), read = new Map<string, any>(asked.map((k) => [k.toBase58(), k.equals(rec) ? (o.kept ? { owner: launcher, data: o.kept } : null) : null])), ixs = p.plan(markets, read, 1)[0]?.ixs, usual = getAssociatedTokenAddressSync(mint, deriveSplitPda(launcher, rec)[0], true);
  const pay = ixs?.find((x) => x.programId.equals(launcher)); return { looksAtRecord: asked.some((k) => k.equals(rec)), data: pay && [...pay.data], to: pay?.keys[11]!.pubkey, usual, makes: (ixs ?? []).filter((x) => x !== pay).map((x) => x.keys[1]!.pubkey.toBase58()) };
}
test("an ended market that keeps: the payout asks for it, and goes to the usual account while nothing is kept", () => { const r = payout({ status: 2, rentTo: SYSVAR_CLOCK_PUBKEY, kept: record(0n) }); assert.deepEqual(r.data, [2, 1]); assert.ok(r.to!.equals(r.usual)); assert.equal(r.makes.length, 3); });
test("something is kept: the payout goes to the account that the record names, and the usual one is not made", () => { const at = key(), r = payout({ status: 2, rentTo: SYSVAR_CLOCK_PUBKEY, kept: record(7n, at) }); assert.deepEqual(r.data, [2, 1]); assert.ok(r.to!.equals(at)); assert.equal(r.makes.length, 2); assert.ok(!r.makes.includes(r.usual.toBase58())); });
test("its record was not read: nothing is sent", () => assert.equal(payout({ status: 2, rentTo: SYSVAR_CLOCK_PUBKEY, kept: null }).data, undefined));
for (const [name, status, rentTo] of [["a market that runs", 0, SYSVAR_CLOCK_PUBKEY], ["one that winds down", 1, SYSVAR_CLOCK_PUBKEY], ["an ended market that can be closed", 2, key()]] as const) test(`${name}: paid as before, and its record is not asked for`, () => { const r = payout({ status, rentTo }); assert.deepEqual(r.data, [2]); assert.ok(r.to!.equals(r.usual)); assert.equal(r.makes.length, 3); assert.equal(r.looksAtRecord, false); });
