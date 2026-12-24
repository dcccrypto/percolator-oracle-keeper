/**
 * one-tx.ts — price and mark in ONE transaction. Pure builders and rules; the loops are in one-tx-engine.ts, the reasons in docs/one-tx-price.md.
 *
 *  Core lane: a fully verified Pyth update (create, write, verify, update, close) and the relay's crank, all in one transaction. Pyth's quorum is 3 signatures
 *             since 26 Aug 2026 (292-byte VAA), so it fits. Pyth's times are whole seconds: at most one new price a second.
 *  Pair lane: two of our pushers sign one transaction with their own prices (FeedRelay op 8). As often as a slot. Needs a relay program with op 8.
 *             The co-signer never signs bytes that it was given: it builds the same message itself from its own config and its own price.
 */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { PYTH_WORMHOLE_PROGRAM_ID, pythUpdatePriceFeed, wormholeCloseEncodedVaa, wormholeInitEncodedVaa, wormholeVerifyEncodedVaaV1, wormholeWriteEncodedVaa, type PythAccumulatorUpdate, type PythFeedUpdate } from "./vendor/percolator-cli/lean/pyth.js";
import { crank } from "./vendor/companions/feedrelay.js";
import { ed25519Sign, v0Message, v1Message, type Signer, type TxFrame } from "./tx-v1.ts";

/** one market behind a relay */
export interface RelayLeg {
  name: string; relay: PublicKey; cfg: PublicKey; market: PublicKey; source: PublicKey; relayPda: PublicKey; percolator: PublicKey; root: PublicKey;
  /** pair lane: the pusher set */ set?: PublicKey;
  /** a token without a Pyth feed: both pushers also post to this PushFeed feed in the same transaction */ push?: { program: PublicKey; feed: PublicKey; policyTag: number };
}
export const AGREE_BPS = 15n, FAST_SLOTS = 12n;
const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true }), r = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });

// ---------------------------------------------------------------- Core lane
/** The scratch account lives only inside the transaction, so nothing is left to clean up; a new `seed` each time, so nobody can block the address by sending lamports to it. */
export function coreOneTx(a: { payer: PublicKey; seed: string; encodedVaa: PublicKey; update: PythAccumulatorUpdate; feeds: PythFeedUpdate[]; legs: RelayLeg[]; rentLamports: number; shardId: number }): TransactionInstruction[] {
  const space = 46 + a.update.vaa.length, auth = { writeAuthority: a.payer, encodedVaa: a.encodedVaa };
  return [
    SystemProgram.createAccountWithSeed({ fromPubkey: a.payer, basePubkey: a.payer, seed: a.seed, newAccountPubkey: a.encodedVaa, lamports: a.rentLamports, space, programId: PYTH_WORMHOLE_PROGRAM_ID }),
    wormholeInitEncodedVaa(auth), wormholeWriteEncodedVaa({ ...auth, index: 0, data: a.update.vaa }), wormholeVerifyEncodedVaaV1({ ...auth, guardianSetIndex: a.update.guardianSetIndex }),
    ...a.feeds.map((u) => pythUpdatePriceFeed({ payer: a.payer, encodedVaa: a.encodedVaa, update: u, shardId: a.shardId })),
    wormholeCloseEncodedVaa(auth),
    ...a.legs.map((l) => crank(l.relay, l)),
  ];
}
/** measured on the local chain: verify 28,000 a signature, update 28,000 to 35,000, crank under 6,000 */
export const coreUnits = (sigs: number, feeds: number, legs: number) => 40_000 + 32_000 * sigs + 45_000 * feeds + 12_000 * legs;

// ---------------------------------------------------------------- pair lane
export interface Quote { /** 1e-6 USD */ price: bigint; /** unix ms at which this was the pusher's price */ seenMs: number }
export interface PairLeg { leg: RelayLeg; a: Quote; b: Quote }
export interface PairKeys { a: { key: PublicKey; idx: number }; b: { key: PublicKey; idx: number } }

/** FeedRelay op 8. */
export function fastCrank(l: RelayLeg, k: PairKeys, p: { a: bigint; b: bigint; slot: bigint; timeMs: bigint }): TransactionInstruction {
  if (!l.set) throw new Error(`${l.name}: no pusher set`);
  const d = Buffer.alloc(40); d[0] = 8; d[1] = k.a.idx; d[2] = k.b.idx; d.writeBigUInt64LE(p.slot, 8); d.writeBigUInt64LE(p.timeMs, 16); d.writeBigUInt64LE(p.a, 24); d.writeBigUInt64LE(p.b, 32);
  return new TransactionInstruction({ programId: l.relay, data: d, keys: [w(l.cfg), w(l.market), r(l.source), r(l.relayPda), r(l.percolator), r(l.root), r(l.set), r(k.a.key, true), r(k.b.key, true)] });
}
/** PushFeed op 3 with one entry. */
export function pushPost(p: NonNullable<RelayLeg["push"]>, set: PublicKey, k: { key: PublicKey; idx: number }, q: { price: bigint; conf: bigint; pubTime: bigint }): TransactionInstruction {
  const d = Buffer.alloc(72); d[0] = 3; d[1] = k.idx; d[2] = 1; d.writeBigUInt64LE(q.price, 40); d.writeBigUInt64LE(q.conf, 48); d.writeBigUInt64LE(q.pubTime, 56); d.writeUInt32LE(p.policyTag >>> 0, 64);
  return new TransactionInstruction({ programId: p.program, data: d, keys: [r(k.key, true), r(set), w(p.feed)] });
}
export const agree = (a: bigint, b: bigint, bps = AGREE_BPS): boolean => { const lo = a < b ? a : b, hi = a < b ? b : a; return lo > 0n && (hi - lo) * 10_000n <= lo * bps; };
export const olderMs = (x: PairLeg) => Math.min(x.a.seenMs, x.b.seenMs);

/** The message that both pushers sign. The same inputs give the same bytes in both processes. */
export function pairMessage(legs: PairLeg[], k: PairKeys, slot: bigint, f: TxFrame, version: 0 | 1) {
  const ixs = legs.flatMap((x) => [
    ...(x.leg.push ? [pushPost(x.leg.push, x.leg.set!, k.a, { price: x.a.price, conf: 0n, pubTime: BigInt(Math.floor(x.a.seenMs / 1000)) }), pushPost(x.leg.push, x.leg.set!, k.b, { price: x.b.price, conf: 0n, pubTime: BigInt(Math.floor(x.b.seenMs / 1000)) })] : []),
    fastCrank(x.leg, k, { a: x.a.price, b: x.b.price, slot, timeMs: BigInt(olderMs(x)) })]);
  return version === 1 ? v1Message(ixs, f) : v0Message(ixs, f);
}
export const pairUnits = (legs: RelayLeg[]) => 3_000 + legs.reduce((n, l) => n + (l.push ? 12_000 : 8_000), 0);

/** What the leading pusher asks of the other one. No bytes to sign in it. */
export interface PairAsk { blockhash: string; slot: string; version: 0 | 1; priorityLamports: string; legs: { name: string; price: string; seenMs: number }[] }
export interface PairAnswer { legs: { name: string; price: string; seenMs: number }[]; sig: string }
export interface CoSignerCfg {
  key: Signer; keys: PairKeys; legs: RelayLeg[]; quote: (name: string) => Quote | null; now?: () => number;
  /** its own view of the chain, if it has one */ slot?: () => bigint | null;
  /** the most it signs in a minute */ maxPerMinute?: number; /** and the highest priority fee it lets pass; the leader pays it */ maxPriorityLamports?: bigint; /** a quote of either side may be this old */ maxQuoteAgeMs?: number;
}
/** The second pusher. It signs its own price beside the leader's and refuses when the two differ, when either is old, or when it knows better about the slot. */
export class CoSigner {
  private starts: number[] = [];
  constructor(private readonly c: CoSignerCfg) { if (!c.key.publicKey.equals(c.keys.b.key)) throw new Error("co-signer: the key is not pusher b"); if (c.keys.a.key.equals(c.keys.b.key)) throw new Error("co-signer: both pushers are the same key"); }
  answer(q: PairAsk): PairAnswer {
    const now = (this.c.now ?? Date.now)(), age = this.c.maxQuoteAgeMs ?? 2_000, no = (t: string): never => { throw new Error(`co-signer refuses: ${t}`); };
    if (q.version !== 0 && q.version !== 1) no("version"); if (!q.legs.length || q.legs.length > 8 || new Set(q.legs.map((x) => x.name)).size !== q.legs.length) no("legs");
    this.starts = this.starts.filter((t) => now - t < 60_000); if (this.starts.length >= (this.c.maxPerMinute ?? 400)) no("too many");
    const fee = BigInt(q.priorityLamports); if (fee < 0n || fee > (this.c.maxPriorityLamports ?? 100_000n)) no("priority fee");
    const slot = BigInt(q.slot), mine = this.c.slot?.() ?? null; if (mine !== null && (slot > mine + 8n || slot + FAST_SLOTS < mine)) no(`slot ${slot}, I see ${mine}`);
    const legs: PairLeg[] = q.legs.map((x) => {
      const leg = this.c.legs.find((l) => l.name === x.name) ?? no(`unknown market ${String(x.name).slice(0, 16)}`), b = this.c.quote(x.name), a: Quote = { price: BigInt(x.price), seenMs: Number(x.seenMs) };
      if (!b || now - b.seenMs > age) return no(`${x.name}: no price of my own`);
      if (!Number.isInteger(a.seenMs) || now - a.seenMs > age || a.seenMs - now > 1_000) no(`${x.name}: time`);
      if (!agree(a.price, b.price)) no(`${x.name}: ${a.price} against my ${b.price}`);
      return { leg, a, b };
    });
    const m = pairMessage(legs, this.c.keys, slot, { payer: this.c.keys.a.key, blockhash: q.blockhash, units: pairUnits(legs.map((x) => x.leg)), priorityLamports: fee }, q.version);
    this.starts.push(now);
    return { legs: legs.map((x) => ({ name: x.leg.name, price: x.b.price.toString(), seenMs: x.b.seenMs })), sig: ed25519Sign(m.bytes, this.c.key).toString("base64") };
  }
}

// ---------------------------------------------------------------- when to send
export interface SendRule { /** "slot": every slot; else when the live price is this many bps from the mark */ every: "slot" | number; /** and at least this often (ms), so that the pool's gate stays open */ maxGapMs: number }
export const DEFAULT_RULE: SendRule = { every: 2, maxGapMs: 4_000 };
export const bpsApart = (a: bigint, b: bigint): number => (b === 0n ? Infinity : Math.abs(Number(((a - b) * 1_000_000n) / b)) / 100);
/** `mark` is the chain's, so a mark that is still on its way (move limit) goes on getting transactions until it has arrived. */
export function pairDue(rule: SendRule, x: { price: bigint; mark: bigint | null; sinceSentMs: number }): boolean {
  if (rule.every === "slot" || x.mark === null || x.sinceSentMs >= rule.maxGapMs) return true;
  return bpsApart(x.price, x.mark) >= rule.every;
}
/** Which crank (or fast crank) of a failed transaction was refused: a market that is halted must not keep the prices of the others from landing. */
export function refusedLeg(err: unknown, ixs: TransactionInstruction[], legs: RelayLeg[], budgetIxs = 0): { leg: RelayLeg; code: number } | null {
  const e = (err as any)?.InstructionError; if (!Array.isArray(e)) return null;
  const ix = ixs[Number(e[0]) - budgetIxs], leg = ix && legs.find((l) => ix.programId.equals(l.relay) && ix.keys[0]!.pubkey.equals(l.cfg)); return leg ? { leg, code: Number(e[1]?.Custom ?? -1) } : null;
}
