/**
 * The price of a Meteora DLMM pool of SOL and USDC. Its liquidity lies in steps of one price each, and the pool says in which step it stands: that step's price is what the next trade gets, before the fee. So the number moves by whole steps (0.04 % in
 * the pool that is read). How much lies in a step is in other accounts and is not read, so such a pool can be a check and no maker. Layout: `LbPair` of LBUZKhRx..., seen on mainnet on 2 Jan 2027 (__fixtures__/checks-0102.json).
 */
import { PublicKey } from "@solana/web3.js";
import type { At } from "../price/pools.ts";

export const DLMM = "meteora-dlmm", DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const LEN = 904, PAIR = Buffer.from([33, 11, 49, 98, 181, 101, 177, 13]), MOST_STEP = 400, FAR = 443_636;
/** quote per base; undefined: it is not there, closed, of other tokens, or does not read as it should */
export function dlmmPrice(l: { pool: string; baseMint: string; quoteMint: string; baseDecimals: number; quoteDecimals: number }, at: At): number | undefined {
  const a = at.get(l.pool); if (!a || a.owner !== DLMM_PROGRAM || a.data.length !== LEN || !a.data.subarray(0, 8).equals(PAIR)) return undefined;
  const d = a.data, mint = (o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58(), id = d.readInt32LE(76), step = d.readUInt16LE(80), x = mint(88), y = mint(120), first = x === l.baseMint && y === l.quoteMint;
  if (d[82] !== 0 || step < 1 || step > MOST_STEP || Math.abs(id) > FAR || (!first && !(y === l.baseMint && x === l.quoteMint))) return undefined;
  const raw = (1 + step / 10_000) ** id, px = first ? raw * 10 ** (l.baseDecimals - l.quoteDecimals) : 10 ** (l.baseDecimals - l.quoteDecimals) / raw; return px > 0 && Number.isFinite(px) ? px : undefined;
}
