/**
 * lean/cleanup.ts — permissionless clean-up ops of the Lean keeper (STUB: step 1 of 2, tests are written against this API and fail on it).
 */
import type { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { DeadLegPlan, LegState, MktState, PflState, PvReceipt, PvVault, VaultAccounts } from "./vendor/percolator-cli/lean/index.js";
import type { SimResult } from "./tx.js";

export type CleanupOp = "deadleg" | "vault9";
export interface CleanupVaultCfg { program: PublicKey; vault: PublicKey; matcherCtx?: PublicKey | null }
export interface CleanupCfg {
  ops: ReadonlySet<CleanupOp>; vaults: CleanupVaultCfg[];
  pollMs: number; maxPerTick: number; maxPerHour: number; cooldownMs: number;
}
export function parseCleanupEnv(_env: Readonly<Record<string, string | undefined>>, _readFile: (p: string) => string = () => ""): CleanupCfg | null { return null; }

export const legCloseCap = (_rawB: bigint, _oi: bigint, _raw: bigint): bigint => 0n;
export function isClearableLeg(_m: Pick<MktState, "status" | "oiLong" | "oiShort" | "rawBasisLong" | "rawBasisShort">, _l: Pick<LegState, "side" | "rawBasis">): "oi0" | "cap0" | null { return null; }
export interface ClearPlan extends DeadLegPlan { kind: "oi0" | "cap0" }
export function planClears(_pfls: readonly PflState[], _markets: ReadonlyMap<string, MktState>, _curSlot: bigint): ClearPlan[] { return []; }
export function clearIxs(_plan: ClearPlan, _percolator: PublicKey, _dex: PublicKey): TransactionInstruction[] { return []; }

export interface VaultView {
  cfg: CleanupVaultCfg; vault: PvVault; accts: VaultAccounts;
  /** the vault portfolio has no open leg and no initial margin: Op 9 is the plain 11-account form */
  flat: boolean;
  receipts: { address: PublicKey; data: PvReceipt }[];
  /** receipt owner (base58) -> the initialized quote-mint token account of that owner, or null when there is none */
  payout: ReadonlyMap<string, PublicKey | null>;
}
export interface SettleTarget { receipt: PublicKey; owner: PublicKey; dest: PublicKey | null; shares: bigint; skip: string | null }
export function planVaultSettles(_v: VaultView, _curSlot: bigint): SettleTarget[] { return []; }
export function settleIx(_t: SettleTarget & { dest: PublicKey }, _v: VaultView): TransactionInstruction { throw new Error("stub"); }

export interface CleanupSnapshot { slot: bigint; pfls: PflState[]; markets: Map<string, MktState>; vaults: VaultView[] }
export interface CleanupStats { ticks: number; tickErrors: number; consecutiveErrors: number; clears: number; settles: number; cancels: number; holds: number; failed: number; lastOkMs: number | null }
export interface CleanupOptions {
  conn: Connection; payer: Keypair; percolator: PublicKey; dex: PublicKey;
  targets: { symbol: string; key: PublicKey }[];
  cfg: CleanupCfg; live: boolean;
  log?: (l: string) => void; now?: () => number; cuLimit?: number;
  load?: () => Promise<CleanupSnapshot>;
  simulate?: (ixs: TransactionInstruction[]) => Promise<SimResult>;
  send?: (ixs: TransactionInstruction[]) => Promise<string>;
}
export class CleanupKeeper {
  readonly stats: CleanupStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, clears: 0, settles: 0, cancels: 0, holds: 0, failed: 0, lastOkMs: null };
  readonly alarms = new Map<string, string>();
  constructor(_o: CleanupOptions) { /* stub */ }
  async tick(): Promise<void> { /* stub: does nothing */ }
  async safeTick(): Promise<boolean> { await this.tick(); return true; }
  async run(_signal: AbortSignal, _onTick?: () => void): Promise<void> { /* stub */ }
  health(_pollMs: number): { code: 0 | 1 | 2 | 3; reasons: string[] } { return { code: 0, reasons: [] }; }
}
