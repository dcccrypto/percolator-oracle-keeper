// VENDORED (types only) from percolator-lean companions/client/risk-exit.ts at commit 9e52b36aa5f550c1a386599275593f4c3420f71f: orders.ts takes its pool addresses from here.
import type { PublicKey } from "@solana/web3.js";

export type PoolKeys = { program: PublicKey; cfg: PublicKey; percolator: PublicKey; dex: PublicKey; market: PublicKey; lpPortfolio: PublicKey; rcPda: PublicKey;
  /** the open gate of an unpriced order; priced orders do not use it */ feedProof?: unknown };
