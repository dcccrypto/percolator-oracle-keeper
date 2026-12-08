/**
 * cross-cluster/creator-fee-payee.ts
 *
 * prog #587 (merged as prog #644 into rc23 2b5dce8a): the creator fee of an asset whose `asset_admin` was burned is
 * no longer lost. Before the burn the admin records a payee (tag 125, PDA `["creator_fee_payee", market, idx u16 LE]`,
 * kind 19) and profile `p4_flags` bit 3 is set. After the burn, tag 90 (`WithdrawCreatorFee`) for that asset is
 * PERMISSIONLESS: any signer may send it, it pays ONLY the payee's canonical associated token account for the vault
 * mint (classic SPL Token; no delegate, no close authority), and it takes the payee record as account [6]. During the
 * payee's grace CloseSlab does not re-book such a pot: it refuses (71 CloseSlabFeesOutstanding) until the pot is paid.
 * prog #651 (rc23 bbaa0e7b): once CREATOR_PAYEE_GRACE_SLOTS (7 x 216,000) have passed since the engine's `resolved_slot`
 * (Clock), CloseSlab (marketauth) re-books an unpaid payee pot to the protocol leg, like a no-payee pot; tag 90 pays the
 * payee until that re-book, then answers 62. See `payeeGrace` / `payeeWindDownVerdict`.
 *
 * This keeper pays that pot from the pre-resolve drain (before ResolveMarket and before CloseSlab). Everything here
 * is read from the program source at 2b5dce8a (`src/creator_fee_payee_v22.rs`, `handle_withdraw_creator_fee`,
 * `read_bound_creator_fee_payee`, `canonical_vault_address`); the PDA / ATA values are pinned in the test against
 * vectors generated from the real crate (percolator-sdk scripts/creator-fee-payee-parity). The pinned SDK
 * (9aff57d) predates #587, so the few constants live here; swap them for the SDK's `creator-fee-payee-v22` exports
 * when this keeper is re-pinned to an SDK that has them.
 *
 * Only asset 0 is handled (the drain reads asset 0's creator leg, like fee-legs.ts). Asset 0's claimable pot is its
 * profile counter plus the legacy market-wide `WrapperConfig.creator_fee_claimable_atoms`.
 */
import {
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import type { Connection, Keypair } from "@solana/web3.js";
import {
  ACCOUNTS_WITHDRAW_CREATOR_FEE,
  V17_ASSET_ORACLE_PROFILE_LEN,
  buildAccountMetas,
  deriveMarketVaultAccounts,
  encodeWithdrawCreatorFee,
  parseAssetControlSequencesV17,
  parseAssetOracleProfileV17,
  parseWrapperConfigV17,
  resolveMarketGeometry,
} from "@percolatorct/sdk";
import { WRAPPER_PROGRAM_ID } from "../program-ids.ts";
import { assetSlotOffset, selectMarketGroupOffset } from "../wrapper-market-group-offset.ts";
import { groupOffsetsFor } from "./market-state.ts";
import { engineSlotBase, tileMarketLayout, v22LayerFor } from "./market-layout.ts";
import { confirmBySignature } from "./tx-confirm.ts";
import type { ConfirmOptions } from "./tx-confirm.ts";
import { describeProgramError } from "./fee-error.ts";
import { addKeeperPriorityFee } from "./priority-fee.ts";
import { buildCreateAtaIdempotentIx, ownerAta } from "./resolved-portfolio-cleanup.ts";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

/** `creator_fee_payee_v22::CREATOR_FEE_PAYEE_SEED`. */
export const CREATOR_FEE_PAYEE_SEED = "creator_fee_payee";
/** Profile `p4_flags` bit 3 (`P4_FLAG_CREATOR_FEE_PAYEE`), profile byte +20. */
export const P4_FLAG_CREATOR_FEE_PAYEE = 1 << 3;
/** `p4_flags` byte inside the oracle profile (`_padding0[PROFILE_P4_FLAGS_IDX]` = profile offset 20). */
export const PROFILE_P4_FLAGS_OFF = 20;
/** Header kind of the payee record (`KIND_CREATOR_FEE_PAYEE`). */
export const KIND_CREATOR_FEE_PAYEE = 19;
/** Payee record account length: 16-byte header + 72-byte body. */
export const CREATOR_FEE_PAYEE_ACCOUNT_LEN = 88;
/** Error code `CreatorFeePayeeInvalid`. */
export const CREATOR_FEE_PAYEE_INVALID = 136;
/** Same CU limit as the other single-instruction fee jobs (tag 90 + an idempotent ATA create). */
const COMPUTE_UNIT_LIMIT = 200_000;

/** How tag 90 authorises a claim on one asset (`claim_route`). */
export type CreatorRoute = "AdminSigned" | "Payee" | "Refused";

/** Asset 0's creator-fee state as tag 90 and CloseSlab see it. */
export interface CreatorFeeState {
  route: CreatorRoute;
  /** Asset 0 profile counter + the legacy market-wide counter (what tag 90 can pay). */
  owed: bigint;
  /** Asset 0's current `authority_epoch` (tag 90 checks it, does not advance it). */
  authorityEpoch: bigint;
  collateralMint: PublicKey;
}

/** `claim_route`: live admin signs; burned admin + bit 3 = payee route; burned without it = refused (re-booked at CloseSlab). */
export function creatorRoute(assetAdmin: Uint8Array, p4Flags: number): CreatorRoute {
  if (assetAdmin.some((b) => b !== 0)) return "AdminSigned";
  return (p4Flags & P4_FLAG_CREATOR_FEE_PAYEE) !== 0 ? "Payee" : "Refused";
}

/** Read asset 0's creator-fee route / pot / epoch from market bytes; null when the VERSION is unknown. */
export function readCreatorFeeState(data: Uint8Array): CreatorFeeState | null {
  const g = selectMarketGroupOffset(data);
  if (!g.ok) return null;
  const slot = assetSlotOffset(g, 0);
  if (data.length < slot + V17_ASSET_ORACLE_PROFILE_LEN) return null;
  const profile = parseAssetOracleProfileV17(data, slot);
  const cfg = parseWrapperConfigV17(data);
  return {
    route: creatorRoute(profile.assetAdmin.toBytes(), data[slot + PROFILE_P4_FLAGS_OFF]),
    owed: profile.creatorFeeClaimableAtoms + cfg.creatorFeeClaimableAtoms,
    authorityEpoch: parseAssetControlSequencesV17(data, slot).authorityEpoch,
    collateralMint: cfg.collateralMint,
  };
}

const u128At = (d: Uint8Array, o: number): bigint => {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return v.getBigUint64(o, true) | (v.getBigUint64(o + 8, true) << 64n);
};

/**
 * K1 (voff2): the most tag 90 can pay right now. Tag 90 is an EXACT debit through the engine's
 * `withdraw_insurance_surplus_not_atomic` (engine 2f05df8c v16.rs ~13412 / ~13363), which refuses unless
 *   amount <= insurance - source_insurance_credit_reserved_total - rent_unrouted_total - insurance_domain_budget_remaining_total
 *   amount <= header.vault
 * and the handler then requires the SPL vault balance (`require_token_balance`). This is the same unbudgeted pool CloseSlab
 * (`handle_close_slab` ~25915) compares the owed legs against, so after paying `min(owed, cap)` the rest is unbacked and
 * CloseSlab no longer refuses 71 for it. Saturating, like the program.
 *
 * @param data              Market bytes.
 * @param splVaultBalance   The market vault token account's amount.
 * @returns The cap in atoms (0 = nothing payable now).
 */
export function creatorPayoutCap(data: Uint8Array, splVaultBalance: bigint): bigint {
  return creatorPayoutCapOrNull(data, splVaultBalance) ?? 0n;
}

/**
 * {@link creatorPayoutCap}, but null (not 0) when the market's layout cannot be read: a VERSION-19 length that tiles no row,
 * tiles ambiguously / with a slot-count mismatch, or tiles a row with no money words (stage A). N2 (pr526-blind): the payee
 * path turns that into a distinct "layout-unsupported" error, never a "no-surplus" that the wind-down counts as done.
 */
export function creatorPayoutCapOrNull(data: Uint8Array, splVaultBalance: bigint): bigint | null {
  // Audit 1205 C-07: VERSION 19 has two market layouts told apart only by length (variant B 4059, variant D 4107). The
  // non-strict SDK geometry reads a 4107-B market with B's offsets (insurance / vault / budget 16 B late), so VERSION 19
  // is LENGTH-TILED first (market-layout.ts tileMarketLayout):
  //  - variant D: computed keeper-side from D's own money / rent words (offset_of! engine 514e416d: vault 317, insurance 333,
  //    source_insurance_credit_reserved_total_atoms 477, insurance_domain_budget_remaining_total 493, rent_unrouted_atoms
  //    engine-slot + 643), after the SDK's magic / kind / VERSION guard. The pinned SDK has no variant-D table (SDK #752 is
  //    not pinned), so nothing from its VERSION-19 (= B) table is used for D's offsets.
  //  - variant B: the SDK's VERSION-19 table, strict, exactly as before (byte-for-byte the old cap).
  //  - anything else: null.
  if (wrapperVersion(data) === 19) {
    const tile = tileMarketLayout(data);
    if (!tile.ok) return null;
    if (tile.layout.id === "v2.2-d") {
      resolveMarketGeometry(data, { parser: "creatorPayoutCap", strictLength: false }); // magic / kind / VERSION guard (throws)
      return variantDPayoutCap(data, tile.layout, tile.slots, splVaultBalance);
    }
    if (tile.layout.id !== "v2.2-b") return null;
  }
  let g: ReturnType<typeof resolveMarketGeometry>;
  try {
    g = resolveMarketGeometry(data, { parser: "creatorPayoutCap", strictLength: wrapperVersion(data) === 19 });
  } catch (e) {
    if (wrapperVersion(data) === 19) return null;
    throw e;
  }
  const L = g.layout;
  const G = g.groupOff;
  const sat = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n);
  const maxSlots = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(G + L.group.config + L.group.maxMarketSlotsInConfig, true);
  let rent = 0n;
  if (L.bandRent) {
    const n = Math.min(maxSlots, g.slotCount);
    for (let i = 0; i < n; i++) rent += u128At(data, g.engineOff(i) + L.bandRent.assetState.rentUnroutedAtoms);
  }
  const pool = sat(
    sat(sat(u128At(data, G + L.group.insurance), u128At(data, G + L.group.sourceInsuranceCreditReservedTotalAtoms)), rent),
    u128At(data, G + L.group.insuranceDomainBudgetRemainingTotal),
  );
  let cap = pool;
  const engineVault = u128At(data, G + L.group.vault);
  if (engineVault < cap) cap = engineVault;
  if (splVaultBalance < cap) cap = splVaultBalance;
  return cap;
}

/**
 * The K1 cap of a variant-D (4107-B) market from the tiled row's own offsets (market-layout.ts `V22_D_LAYER`); the same formula
 * as the SDK path above: pool = insurance - reserved - sum(rent_unrouted over min(max_market_slots, slots)) - budget_remaining
 * (each saturating), capped by the engine vault and the SPL vault balance.
 */
function variantDPayoutCap(data: Uint8Array, layout: Parameters<typeof engineSlotBase>[0], slots: number, splVaultBalance: bigint): bigint | null {
  const v22 = v22LayerFor(layout);
  if (!v22) return null;
  const G = layout.groupOff;
  const M = v22.money;
  const sat = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n);
  const maxSlots = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(G + layout.header.maxMarketSlots, true);
  let rent = 0n;
  const n = Math.min(maxSlots, slots);
  for (let i = 0; i < n; i++) rent += u128At(data, engineSlotBase(layout, i) + v22.assetBand.rentUnrouted);
  const pool = sat(sat(sat(u128At(data, G + M.insurance), u128At(data, G + M.sourceInsuranceReservedTotal)), rent), u128At(data, G + M.budgetRemainingTotal));
  let cap = pool;
  const engineVault = u128At(data, G + M.vault);
  if (engineVault < cap) cap = engineVault;
  if (splVaultBalance < cap) cap = splVaultBalance;
  return cap;
}

/** Header VERSION (u16 LE at byte 8), or null for a buffer too short to carry one. */
function wrapperVersion(data: Uint8Array): number | null {
  return data.length < 10 ? null : new DataView(data.buffer, data.byteOffset, data.byteLength).getUint16(8, true);
}

/** prog #651 `CREATOR_PAYEE_GRACE_SLOTS` (7 x 216,000). */
export const CREATOR_PAYEE_GRACE_SLOTS = 1_512_000n;
/**
 * Engine header `resolved_slot` (u64 LE) on a VERSION 19 market, relative to the market-group header (rustc `offset_of!`
 * at prog bbaa0e7b / engine 2f05df8c, via the percolator-sdk #440 parity fixture; `mode` is at 674 = LAYOUT_V22.group.mode).
 * VARIANT B ONLY: on a variant-D (4107-B) market it is 659; payeeGrace reads it from market-state's length-tiled table.
 * Only VERSION 19 markets can carry a payee (tag 125 exists only on the v2.2 wrapper).
 */
export const V22_GROUP_RESOLVED_SLOT_OFF = 675;

export interface PayeeGrace {
  resolved: boolean;
  resolvedSlot: bigint;
  /** First slot at which CloseSlab may re-book an unpaid payee pot (`resolved_slot + GRACE`). */
  endSlot: bigint;
  /** `payee_grace_elapsed`: Resolved and `nowSlot >= endSlot`; false without a slot or on a non-VERSION-19 market. */
  over: boolean;
}

/** prog #651 `payee_grace_elapsed` read from market bytes. Null on a market layout that cannot carry a payee. */
export function payeeGrace(data: Uint8Array, nowSlot: bigint | null): PayeeGrace | null {
  resolveMarketGeometry(data, { parser: "payeeGrace", strictLength: false }); // magic / kind / VERSION guard (throws), as before
  if (wrapperVersion(data) !== 19) return null;
  // Audit 1205 C-07: mode / resolved_slot from the LENGTH-TILED header table (variant B 674/675, variant D 658/659); a
  // VERSION-19 length that tiles neither is null (never a guessed Resolved / grace verdict).
  const h = groupOffsetsFor(data);
  if (!h) return null;
  const resolved = data[h.groupOff + h.mode] === 1;
  const resolvedSlot = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(h.groupOff + h.resolvedSlot, true);
  const endSlot = resolvedSlot + CREATOR_PAYEE_GRACE_SLOTS;
  const over = nowSlot !== null && endSlot <= 0xffff_ffff_ffff_ffffn && resolved && nowSlot >= endSlot;
  return { resolved, resolvedSlot, endSlot, over };
}

/**
 * The Resolved-market wind-down's verdict on the payee pot (pre-resolve-drain). A claim that keeps failing (e.g. a payee ATA
 * with a delegate) no longer means "rerun for ever": once the grace is over, CloseSlab re-books the pot itself, so it is
 * reported as re-bookable and does not block completion. Before the grace a failure still asks for a rerun.
 */
export function payeeWindDownVerdict(outcome: PayeeClaimOutcome, grace: PayeeGrace | null, owed: bigint | null): { ok: boolean; line: string } {
  if (typeof outcome === "string") return { ok: true, line: outcome };
  if (grace?.over) {
    return {
      ok: true,
      line: `error ${outcome.error}; the payee grace ended at slot ${grace.endSlot}: the unpaid pot${owed !== null ? ` (${owed} atoms)` : ""} is RE-BOOKABLE — CloseSlab (marketauth) re-books it to the protocol leg, then tag 84 claims it and CloseSlab closes`,
    };
  }
  return {
    ok: false,
    line: `error ${outcome.error}; rerun (anyone can pay the payee)${grace ? `; if it keeps failing, CloseSlab re-books the pot from slot ${grace.endSlot}` : ""}`,
  };
}

/** Payee record PDA `["creator_fee_payee", market, asset_index u16 LE]`. */
export function deriveCreatorFeePayee(programId: PublicKey, market: PublicKey, assetIndex: number): [PublicKey, number] {
  const idx = Buffer.alloc(2);
  idx.writeUInt16LE(assetIndex);
  return PublicKey.findProgramAddressSync([Buffer.from(CREATOR_FEE_PAYEE_SEED), market.toBuffer(), idx], programId);
}

/** The only destination tag 90 accepts on the payee route: `canonical_vault_address(payee, mint)` (classic SPL ATA). */
export function payeeDestination(payee: PublicKey, mint: PublicKey): PublicKey {
  return ownerAta(payee, mint);
}

/** The payee wallet from a payee record (the wrapper's validity rules); null if the record would be refused (136). */
export function decodePayeeRecord(data: Uint8Array, market: PublicKey, assetIndex: number): PublicKey | null {
  if (data.length !== CREATOR_FEE_PAYEE_ACCOUNT_LEN || data[10] !== KIND_CREATOR_FEE_PAYEE) return null;
  const b = 16;
  const marketBytes = data.subarray(b, b + 32);
  const payee = data.subarray(b + 32, b + 64);
  const idx = data[b + 64] | (data[b + 65] << 8);
  const version = data[b + 66];
  const reserved = data.subarray(b + 68, b + 72);
  if (version !== 1 || reserved.some((x) => x !== 0) || payee.every((x) => x === 0)) return null;
  if (!Buffer.from(marketBytes).equals(market.toBuffer()) || idx !== assetIndex) return null;
  return new PublicKey(payee.slice());
}

/** [idempotent payee-ATA create, tag 90 (7 accounts)] for asset `assetIndex`, paid by `caller`. */
export function buildPayeeClaimIxs(p: {
  programId: PublicKey;
  market: PublicKey;
  caller: PublicKey;
  assetIndex: number;
  payee: PublicKey;
  collateralMint: PublicKey;
  amount: bigint;
  authorityEpoch: bigint;
}): TransactionInstruction[] {
  const v = deriveMarketVaultAccounts(p.programId, p.market, p.collateralMint);
  const dest = payeeDestination(p.payee, p.collateralMint);
  const [record] = deriveCreatorFeePayee(p.programId, p.market, p.assetIndex);
  const keys = buildAccountMetas(ACCOUNTS_WITHDRAW_CREATOR_FEE, {
    authority: p.caller,
    market: p.market,
    destToken: dest,
    vaultToken: v.vaultToken,
    vaultAuthority: v.vaultAuthority,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  keys.push({ pubkey: record, isSigner: false, isWritable: false });
  return [
    buildCreateAtaIdempotentIx(p.caller, p.payee, p.collateralMint),
    new TransactionInstruction({
      programId: p.programId,
      keys,
      data: Buffer.from(encodeWithdrawCreatorFee({ amount: p.amount, assetIndex: p.assetIndex, authorityEpoch: p.authorityEpoch })),
    }),
  ];
}

export type PayeeClaimOutcome =
  | "paid"
  | "not-needed"
  /** K1: a pot is owed but the unbudgeted insurance pool / vault is 0: nothing payable (CloseSlab does not refuse for it). */
  | "no-surplus"
  | "skipped"
  | { error: string };

export type PayeeClaimConnection = Pick<
  Connection,
  "getAccountInfo" | "getLatestBlockhash" | "sendRawTransaction" | "simulateTransaction" | "getSignatureStatuses" | "getBlockHeight"
>;

/**
 * Pay asset 0's creator pot to its recorded payee (permissionless tag 90) when the route is "Payee" and the pot is
 * non-zero. `dryRun` builds and simulates only. Never throws.
 */
export async function payCreatorFeeToPayeeOnce(
  conn: PayeeClaimConnection,
  keeper: Keypair,
  marketAddress: string,
  dryRun: boolean,
  confirmOpts?: ConfirmOptions,
  programId: PublicKey = WRAPPER_PROGRAM_ID,
): Promise<PayeeClaimOutcome> {
  try {
    const market = new PublicKey(marketAddress);
    const info = await conn.getAccountInfo(market, "confirmed");
    if (!info) return { error: "market not found" };
    const s = readCreatorFeeState(new Uint8Array(info.data));
    if (!s) return "skipped";
    if (s.route !== "Payee" || s.owed === 0n) return "not-needed";
    const [record] = deriveCreatorFeePayee(programId, market, 0);
    const rec = await conn.getAccountInfo(record, "confirmed");
    if (!rec || !rec.owner.equals(programId)) return { error: `payee record ${record.toBase58()} missing although p4 bit 3 is set` };
    const payee = decodePayeeRecord(new Uint8Array(rec.data), market, 0);
    if (!payee) return { error: `payee record ${record.toBase58()} does not decode (the program would refuse it with ${CREATOR_FEE_PAYEE_INVALID})` };
    // K1: never ask for more than tag 90 can pay (else it fails every run and CloseSlab stays refused).
    const vaultToken = deriveMarketVaultAccounts(programId, market, s.collateralMint).vaultToken;
    const vInfo = await conn.getAccountInfo(vaultToken, "confirmed");
    const splVault = vInfo && vInfo.data.length >= 72 ? Buffer.from(vInfo.data).readBigUInt64LE(64) : 0n;
    const cap = creatorPayoutCapOrNull(new Uint8Array(info.data), splVault);
    // N2 (pr526-blind): an unreadable layout is NOT "no-surplus" (which the wind-down counts as done while the pot is owed).
    if (cap === null) return { error: `layout-unsupported: the market's VERSION-19 length tiles no known row; the payable cap is unknown (owed ${s.owed} atoms, nothing sent)` };
    const amount = s.owed < cap ? s.owed : cap;
    if (amount === 0n) return "no-surplus";
    const tx = new Transaction();
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNIT_LIMIT }));
    for (const ix of buildPayeeClaimIxs({
      programId, market, caller: keeper.publicKey, assetIndex: 0, payee, collateralMint: s.collateralMint,
      amount, authorityEpoch: s.authorityEpoch,
    })) tx.add(ix);
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash;
    tx.feePayer = keeper.publicKey;
    addKeeperPriorityFee(tx);
    tx.sign(keeper);
    if (dryRun) {
      const sim = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, commitment: "confirmed" });
      if (sim.value.err) return { error: describeProgramError("tag 90 (payee) simulation", sim.value.err) };
      console.log(`[creator-payee] [DRY-RUN] tag 90 ${amount} of ${s.owed} atoms -> ${payee.toBase58()} (${marketAddress.slice(0, 8)}…)`);
      return "skipped";
    }
    const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 2 });
    const c = await confirmBySignature(conn, sig, blockhash, lastValidBlockHeight, confirmOpts);
    if (c.status === "failed") return { error: `${describeProgramError("tag 90 (payee) landed but failed on chain:", c.err)} sig=${sig.slice(0, 16)}…` };
    if (c.status === "not-landed") return { error: `not landed (retry): ${c.reason} sig=${sig.slice(0, 16)}…` };
    console.log(`[creator-payee] paid ${amount} of ${s.owed} atoms -> ${payee.toBase58()} (${marketAddress.slice(0, 8)}…) sig=${sig.slice(0, 16)}…`);
    return "paid";
  } catch (err) {
    return { error: describeProgramError("tag 90 (payee)", err, 120) };
  }
}
