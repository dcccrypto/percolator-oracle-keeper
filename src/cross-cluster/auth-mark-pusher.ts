/**
 * cross-cluster/auth-mark-pusher.ts
 *
 * Builds and sends (or dry-runs) PushAuthMark instructions to devnet markets.
 *
 * Pre-push authority check:
 *   Before each push the keeper reads the market's oracle_authority from the
 *   devnet slab. If it does not match the keeper's pubkey, the push is skipped
 *   with a warning (never throws). This prevents wasted SOL on markets that
 *   have had their oracle authority changed.
 *
 * Dry-run mode:
 *   Builds and logs the instruction payload but does not call simulate or send.
 *   Zero SOL consumed.
 *
 * Live mode:
 *   Simulate first via connection.simulateTransaction (fast fail for wrong authority
 *   or bad state), then send via connection.sendTransaction + confirmTransaction.
 *
 * NOTE on module-identity fix:
 *   The SDK (@percolatorct/sdk) has its own nested node_modules/@solana/web3.js.
 *   Using the SDK's simulateOrSend / buildIx causes the Transaction object it
 *   creates (SDK's Transaction class) to fail the `instanceof Transaction` check
 *   inside connection.simulateTransaction (which uses the keeper's Transaction
 *   class). This gives "Cannot read properties of undefined (reading
 *   'numRequiredSignatures')". Fix: import Transaction / TransactionInstruction /
 *   ComputeBudgetProgram directly from "@solana/web3.js" here — they resolve to
 *   the keeper's own node_modules copy — and build/sign/send without going
 *   through the SDK's simulateOrSend.
 */
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ACCOUNTS_PUSH_AUTH_MARK,
  buildAccountMetas,
  parseAssetOracleProfileV17,
  parseAssetControlSequencesV17,
  tokenPriceToLotE6V22,
  V17_ASSET_ORACLE_PROFILE_LEN,
} from "@percolatorct/sdk";
import { assetSlotOffset, selectMarketGroupOffset, VERSION_19 } from "../wrapper-market-group-offset.ts";
import { isLiveMarket, isTerminalMarket } from "./market-state.ts";
import { isHeldRefusal, noteHeldAccepted, noteHeldRefused, takeUnheldOnce } from "./held-flag-probe.ts";
import { encodePushAuthMarkDexMode, encodePushAuthMarkMaybeDepth, withHeldFlag, type PushDepth } from "./push-depth.ts";
import { WRAPPER_ERR_DEPTH_SOURCE_INVALID, type DexDepthPin } from "./depth-source.ts";
import { getMultipleAccountsInfoChunked } from "./rpc-chunk.ts";
import { fanoutSignedPush } from "./push-send-fanout.ts";
import { decodeMarketRefreshState } from "./positioned-refresh.ts";

/**
 * B20 (E2E 2026-09-30): Resolved markets and CloseSlab tombstones are never
 * pushed. PushAuthMark on them reverts Custom(21) in preflight every cycle —
 * pure log/alert noise — and resolution is one-way, so they are dropped from
 * the batch before it is built and logged once per market.
 */
const terminalLogged = new Set<string>();
/** A decodable kind-1 market whose mode is not Live (i.e. Recovery; Resolved is caught by isTerminalMarket). */
function marketModeIsNotLive(data: Uint8Array): boolean {
  return !isLiveMarket(data) && !isTerminalMarket(data) && data.length > 16 && data[10] === 1;
}
export function resetTerminalPushLogForTests(): void {
  terminalLogged.clear();
}

/**
 * Wrapper program the auth-mark-pusher targets for PushAuthMark. Resolved by
 * ../program-ids.ts: env WRAPPER_PROGRAM_ID (or legacy PROGRAM_ID), else the
 * SDK PROGRAM_IDS_V17 constant — so the fresh-ID relaunch is a config change — see auth-mark-pusher.test.ts for
 * a literal-pinned regression guard against silent drift back to the
 * superseded 2026-06-26 wrapper (69VUZ7a2...).
 *
 * Exported (not just module-private) so tests can assert on it directly
 * instead of only re-importing the same SDK constant this file reads from,
 * which would be a vacuous self-check.
 */
export { WRAPPER_PROGRAM_ID } from "../program-ids.ts";
import { WRAPPER_PROGRAM_ID } from "../program-ids.ts";
import { addKeeperPriorityFee } from "./priority-fee.ts";
import {
  buildCatchupCrankIx,
  buildCommitCrankIx,
  COMMIT_CRANK_CU,
  COMMIT_CRANK_NON_PROGRESS,
  commitCooledDown,
  commitPortfolioFor,
  decodeCommitView,
  failingCommitCrank,
  instructionErrorCode,
  invalidInstructionDataAt,
  noteCommitCrankLandedRevert,
  noteCommitCrankNonProgress,
  noteCommitCrankOk,
  noteCommitCrankRefused,
  noteCommitCranksAppended,
  noteCommitMarkSent,
  noteSameSlotRetry,
  requestClockKeeperTick,
  sameMarkInFlight,
  noteUnvalidatedCommitSent,
  catchupAnchorFor,
  clockCatchupInFlight,
  clockKeeperRunning,
  notePushCatchupSent,
  pushCatchupInFlight,
} from "./commit-crank.ts";
import {
  decodeInv045View,
  failingCatchupCrank,
  INV045_CATCHUP_CRANK_CU,
  INV045_CATCHUP_ONLY_RECENT_MS,
  inv045CrankModel,
  inv045Eligible,
  INV045_MIN_COVER_SLOTS,
  inv045CatchupCranks,
  inv045CoverSlots,
  inv045NeedsCatchup,
  inv045RefusesAfterCranks,
  inv045SlackSlots,
  inv045Stats,
  maxPushCatchupCranks,
  type Inv045View,
} from "./inv045-catchup.ts";

const COMPUTE_UNIT_LIMIT = 200_000;

// ── VERSION-gated market-group offset (security review 3 must-fix) ────────────
//
// The wrapper's account header is [magic:8][version:2 LE][kind:1][pad:1][reserved:4]
// (V17_HEADER_LEN = 16), and MARKET_GROUP_OFF = HEADER_LEN + WRAPPER_CONFIG_LEN is
// CONFIG-RELATIVE, not a fixed constant across program versions. The protocol-fee
// program change (percolator-prog@626fb617) grew WrapperConfigV16 432 -> 496 bytes
// and bumped the header's VERSION field 16 -> 17 in the SAME commit, so
// MARKET_GROUP_OFF moves 448 -> 512 and every asset-profile slot (including the
// oracle_authority field this file reads) shifts by the same +64 downstream.
//
// During the mixed-fleet window — some devnet markets re-seeded at VERSION 17,
// others still VERSION 16 — computing profileOff with the V17 offset
// UNCONDITIONALLY decodes 64 bytes into the wrong struct on any VERSION-16
// account: still in-bounds (passes the length check), still parses as a
// plausible-looking pubkey, but it is NOT oracle_authority. The on-chain
// PushAuthMark signer check backstops this (worst case: a skipped push), but the
// keeper should never present a wrong-but-plausible authority as ground truth.
//
// Fix: read the account's own header VERSION byte and select the matching
// MARKET_GROUP_OFF via the shared `selectMarketGroupOffset` helper (also used
// by src/index.ts's oracle-mode read path, so the version table lives in one
// place). On an unrecognized VERSION, fail loud — warn and return null (skip
// push) rather than guess an offset this file was never verified against.

// ── Types ─────────────────────────────────────────────────────────────────────

export interface PushResult {
  /** Whether a transaction was sent (false in dry-run or on authority mismatch). */
  pushed: boolean;
  /** True when the instruction was built but not sent (dry-run). */
  dryRun?: boolean;
  /** Transaction signature — present only when pushed=true and dryRun=false. */
  signature?: string;
  /** True when the market's oracle_authority does not match the keeper. */
  authorityMismatch?: boolean;
  /** Price that was pushed (or would have been). */
  priceE6: bigint;
  /** Devnet slot used in the instruction. */
  nowSlot: bigint;
}

// ── Oracle-authority read ─────────────────────────────────────────────────────

/**
 * Fetch the oracle_authority for a given asset slot from a devnet slab account.
 *
 * Returns null if:
 *   - The account does not exist on devnet
 *   - The data is too short to hold an oracle profile at the requested slot
 *   - Any parse error occurs
 *
 * The caller should treat null as "cannot verify — skip push with warning."
 */
export async function fetchOracleAuthority(
  devnetConn: Connection,
  marketAddress: string,
  assetIndex: number,
): Promise<PublicKey | null> {
  try {
    const pk = new PublicKey(marketAddress);
    const info = await devnetConn.getAccountInfo(pk, "confirmed");
    if (!info) return null;
    const data = new Uint8Array(info.data);

    // ── VERSION gate (security review 3 must-fix) ────────────────────────────
    // Refuse to decode with a guessed offset: check magic + read the header's
    // own VERSION byte and select the MARKET_GROUP_OFF that actually applies
    // to THIS account (see shared helper module for the full root cause).
    const groupOffResult = selectMarketGroupOffset(data);
    if (!groupOffResult.ok) {
      switch (groupOffResult.reason) {
        case "too-short":
          return null;
        case "bad-magic":
          console.warn(
            `[pusher] ${marketAddress.slice(0, 8)}… bad account magic ` +
              `0x${groupOffResult.magic.toString(16)} — refusing to read a stale/guessed offset`,
          );
          return null;
        case "unrecognized-version":
          // FAIL LOUD, not silently-plausible: an unrecognized VERSION means
          // the on-chain layout changed again and this file's offsets need
          // updating. Do NOT fall back to guessing an offset from an
          // unverified version.
          console.warn(
            `[pusher] ${marketAddress.slice(0, 8)}… unrecognized account VERSION=` +
              `${groupOffResult.version} — oracle_authority offset unknown for this layout, ` +
              `skipping (update MARKET_GROUP_OFF_BY_VERSION in wrapper-market-group-offset.ts)`,
          );
          return null;
        case "untiled-length":
          // VERSION 19 whose length tiles neither variant B nor D (or is ambiguous / truncated): never guess.
          console.warn(`[pusher] ${marketAddress.slice(0, 8)}… ${groupOffResult.detail} — skipping`);
          return null;
      }
    }

    // K-2: the slot base uses THIS version's group length and stride (VERSION 19: 806 / 2,661), not the v2.1 constants.
    const profileOff = assetSlotOffset(groupOffResult, assetIndex);
    // parseAssetOracleProfileV17 requires V17_ASSET_ORACLE_PROFILE_LEN (400)
    // bytes after profileOff — check up front so a too-short buffer returns
    // null (skip) instead of throwing inside the parse call. The v17-only
    // trailing asset_admin field (offset 368-399) is read-but-unused here on
    // VERSION-16 accounts; only oracleAuthority (offset 120-152, unchanged
    // across VERSION 16/17 per the SDK) is consumed by this function.
    if (data.length < profileOff + V17_ASSET_ORACLE_PROFILE_LEN) return null;
    const profile = parseAssetOracleProfileV17(data, profileOff);
    return profile.oracleAuthority;
  } catch (err) {
    // A THROW means we could not READ the authority (RPC 429, socket hang-up,
    // timeout) — NOT that the authority differs. The caller used to treat both
    // as "permanently not pushable", so one rate-limit burst at boot (when
    // every market is checked at once) could silently latch markets out of the
    // push set for the entire process lifetime, with /health still green.
    // Rethrow so the caller can retry this market on a later cycle.
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/** Minimal LE u64 reader — `@percolatorct/sdk`'s own `readU64LE` (slab.ts) is module-private, not exported. */
function readU64LE(data: Uint8Array, off: number): bigint {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const lo = view.getUint32(off, true);
  const hi = view.getUint32(off + 4, true);
  return (BigInt(hi) << 32n) | BigInt(lo);
}

// ── v18 PushAuthMark generation fields (market_id + observation_sequence) ──────
//
// The v18 wire (percolator-prog sync/integration-v16@a9318945) grew
// PushAuthMarkArgs from {assetIndex, nowSlot, markE6} to {assetIndex, marketId,
// nowSlot, markE6, observationSequence} — both new fields must be LIVE-READ per
// push, never cached/constant, or every push after the first is rejected on-chain.
//
// market_id (this asset's generation counter):
//   handle_push_auth_mark calls require_asset_generation_view(group, asset_index,
//   expected_market_id), which compares the caller-supplied value against
//   group.markets[asset_index].engine.asset.market_id — AssetStateV16Account's
//   OWN market_id field (percolator engine, frozen `~/percolator@c141d47f`,
//   src/v16.rs `struct AssetStateV16Account`), the FIRST field (byte offset 0),
//   immediately AFTER the asset's full 1024-byte wrapper-T slot
//   ({@link V17_ASSET_ORACLE_WRAPPER_LEN}) — NOT inside AssetOracleProfileV16.
//   This relative offset (0) is cross-checked against the SDK's own
//   dump_layout-ground-truthed oi_eff_long_q/oi_eff_short_q offsets (289/305,
//   slab.ts V17_ASSET_STATE_OI_LONG_REL/SHORT_REL): AssetStateV16Account is
//   #[repr(C)] + bytemuck::Pod (zero implicit padding, every field an align-1
//   wrapper), so manually walking its declared field order from market_id(0)
//   reproduces 289/305 exactly — confirming market_id sits at relative offset 0.
//   A mismatch here throws AssetGenerationMismatch, not a silent misprice, so a
//   wrong value fails closed on-chain.
//
// observation_sequence (replay nonce, NOT a CAS):
//   handle_push_auth_mark calls advance_control_sequence_view(group,
//   asset_index, ControlSequenceLane::OracleObservation, observation_sequence),
//   which resolves to state::require_newer_control_sequence(current, proposed) =
//   `if proposed <= current { Err(EngineStale) }`. That is a STRICTLY-INCREASING
//   nonce, distinct from the CAS mechanism `require_current_authority_epoch`
//   uses for authority_epoch (expected == current, exact match) — the wrapper's
//   own doc comment on `advance_authority_epoch_view` explicitly calls out that
//   `authority_epoch` was carved OUT of this uniform-nonce lane precisely
//   because the other 13 tags (OracleObservation included) keep the
//   strictly-increasing contract. On success the stored watermark becomes
//   EXACTLY `proposed` (no implicit +1), so this reads the CURRENT
//   `oracle_observation` watermark (AssetControlSequencesV16, {@link
//   parseAssetControlSequencesV17}) and submits current+1 — the minimal valid
//   value, matching the SDK JSDoc's own `nextObservationSequence` naming.
//
// Returns null on any parse failure (bad magic/version, unrecognized VERSION,
// or a buffer too short for this asset's slot) — callers must skip this push
// this cycle, never guess a value.
export function parsePushAuthMarkGenerationFields(
  data: Uint8Array,
  assetIndex: number,
): { marketId: bigint; observationSequence: bigint; lotExp: number } | null {
  const groupOffResult = selectMarketGroupOffset(data);
  if (!groupOffResult.ok) return null;
  const profileOff = assetSlotOffset(groupOffResult, assetIndex);

  const engineAssetOff = profileOff + groupOffResult.wrapperSlotLen;
  if (data.length < engineAssetOff + 8) return null;
  const marketId = readU64LE(data, engineAssetOff);

  const lotExp = readMarketLotExp(data, groupOffResult.version, profileOff);
  if (lotExp === null) return null;

  try {
    const seqs = parseAssetControlSequencesV17(data, profileOff);
    return { marketId, observationSequence: seqs.oracleObservation + 1n, lotExp };
  } catch {
    return null;
  }
}

// ── K-1: per-lot mark scaling (v2.2 lot_exp) ──────────────────────────────────
//
// A v2.2 market's base unit is a LOT of 10^lot_exp tokens and every mark is PER LOT (percolator-prog
// release/v22-wrapper-rem 6c078a0e, v16_program.rs:776-782: `AssetOracleProfileV16::_padding0[PROFILE_LOT_EXP_IDX = 0]`
// = profile byte +19, `LOT_EXP_MAX = 15`; the program only validates and keeps it immutable, "the SDK / keeper /
// indexer do the unit conversion"). The DEX pipeline produces a per-TOKEN USD price, so PushAuthMark must carry
// price x 10^lot_exp. Same rule as the seed kit and the stop-gap pusher (relaunch/v22/plan22.ts `perLotPriceE6`).
// lot_exp is read from the market account on every push (never from config), next to market_id / the nonce.

/** Program constant `LOT_EXP_MAX` (RC constants.rs). */
export const LOT_EXP_MAX = 15;
/** Engine `MAX_ORACLE_PRICE` (percolator src/lib.rs): a per-lot mark above it is refused on chain. */
export const MAX_ORACLE_PRICE_E6 = 1_000_000_000_000n;
/** Profile byte holding lot_exp (`_padding0[0]`), relative to the asset's wrapper slot / oracle profile. */
export const PROFILE_LOT_EXP_OFF = 19;

/**
 * lot_exp of the asset whose profile starts at `profileOff`. 0 on VERSION < 19 (the byte is padding there, always zero
 * on v2.1, but it is never read). null (= skip the push, never guess) when the byte is above LOT_EXP_MAX or out of range.
 */
export function readMarketLotExp(data: Uint8Array, version: number, profileOff: number): number | null {
  if (version < VERSION_19) return 0;
  const off = profileOff + PROFILE_LOT_EXP_OFF;
  if (off >= data.length) return null;
  const v = data[off];
  return v <= LOT_EXP_MAX ? v : null;
}

/**
 * Per-lot e6 mark from the UNROUNDED per-token price (QA 2026-10-12): `round(priceE12 x 10^lotExp / 1e6)`.
 *
 * The e6 token price of a cheap token has few significant digits (CHILLHOUSE $0.001206 = 1,206), so
 * `priceE6 x 10^lotExp` moves in steps of 10^lotExp (~0.08% there). With the e12 price the per-lot mark keeps the
 * digits the e6 rounding dropped. The e6 price stays authoritative: it is what the smoother and circuit breaker
 * accepted, so the fine mark is used only when it is the SAME price to within one e6 unit per token
 * (|fine - priceE6 x 10^lotExp| <= 10^lotExp). Anything else (no e12, lotExp 0, disagreement) falls back to the
 * exact old value `perLotMarkE6(priceE6, lotExp)`; out-of-range still returns null (skip, never clamp).
 */
export function perLotMarkFromE12(tokenPriceE6: bigint, tokenPriceE12: bigint | undefined, lotExp: number): bigint | null {
  const coarse = perLotMarkE6(tokenPriceE6, lotExp);
  if (coarse === null || lotExp === 0 || tokenPriceE12 === undefined || tokenPriceE12 <= 0n) return coarse;
  const unit = 10n ** BigInt(lotExp);
  const fine = (tokenPriceE12 * unit + 500_000n) / 1_000_000n;
  const diff = fine > coarse ? fine - coarse : coarse - fine;
  if (fine <= 0n || diff > unit || fine > MAX_ORACLE_PRICE_E6) return coarse;
  return fine;
}

/**
 * Per-lot e6 mark for a per-token e6 price: `tokenPriceE6 * 10^lotExp` (exact, via the SDK's shared lot helper).
 * null when the inputs are invalid or the mark would exceed MAX_ORACLE_PRICE (the push is skipped, not clamped).
 */
export function perLotMarkE6(tokenPriceE6: bigint, lotExp: number): bigint | null {
  if (tokenPriceE6 <= 0n || !Number.isInteger(lotExp) || lotExp < 0 || lotExp > LOT_EXP_MAX) return null;
  const mark = tokenPriceToLotE6V22(tokenPriceE6, lotExp);
  return mark > MAX_ORACLE_PRICE_E6 ? null : mark;
}

// ── Push instruction ──────────────────────────────────────────────────────────

/**
 * Build a TransactionInstruction for PushAuthMark using the keeper's own
 * @solana/web3.js TransactionInstruction (not the SDK's copy).
 *
 * The instruction encoding and account spec come from the SDK (pure data),
 * but the TransactionInstruction class is from the keeper's web3.js so it
 * is identity-compatible with keeper-owned Transaction objects.
 */
export function buildPushAuthMarkIx(
  oracleAuthority: PublicKey,
  market: PublicKey,
  assetIndex: number,
  marketId: bigint,
  nowSlot: bigint,
  priceE6: bigint,
  observationSequence: bigint,
  /** G8: keeper-attested +2% depth. Omitted/null = the legacy 35 B bytes, exactly as before. */
  depth?: PushDepth | null,
  /** Round 2: on-chain DEX depth (mode 2: 44 B, depth 0, four read-only accounts). Takes precedence over `depth`. */
  dex?: DexDepthPin | null,
  /** D8: append the HELD flag byte (36 B / 45 B). Omitted/false = today's bytes exactly. */
  held?: boolean,
): TransactionInstruction {
  const accountMetas = buildAccountMetas(ACCOUNTS_PUSH_AUTH_MARK, {
    oracleAuthority,
    market,
  });
  const pushArgs = { assetIndex, marketId, nowSlot, markE6: priceE6, observationSequence };
  if (dex) {
    for (const pubkey of [dex.depthSource, dex.pool, dex.baseVault, dex.quoteVault]) {
      accountMetas.push({ pubkey, isSigner: false, isWritable: false });
    }
  }
  const body = dex ? encodePushAuthMarkDexMode(pushArgs) : encodePushAuthMarkMaybeDepth(pushArgs, depth);
  const data = held ? withHeldFlag(body) : body;
  return new TransactionInstruction({
    programId: WRAPPER_PROGRAM_ID,
    keys: accountMetas,
    // TransactionInstruction accepts Buffer | Uint8Array at runtime.
    data: data as unknown as Buffer,
  });
}

/**
 * Push (or dry-run) a PushAuthMark instruction to a devnet market.
 *
 * The authority check is always performed — even in dry-run mode — because
 * reporting an authority mismatch is useful feedback when iterating on
 * market creation flows without spending SOL.
 *
 * @param devnetConn    Devnet RPC connection
 * @param keeper        Keeper keypair (oracle_authority on the market)
 * @param marketAddress Devnet slab address
 * @param assetIndex    Asset slot index (almost always 0)
 * @param priceE6       Price to push, in e6 format (must be > 0)
 * @param dryRun        If true, build the ix and log it but do not send
 */
export async function pushAuthMark(
  devnetConn: Connection,
  keeper: Keypair,
  marketAddress: string,
  assetIndex: number,
  priceE6: bigint,
  dryRun: boolean,
): Promise<PushResult> {
  // ── 1. Fetch current devnet slot ─────────────────────────────────────────
  const nowSlot = BigInt(await devnetConn.getSlot("confirmed"));

  // ── 2. Oracle-authority pre-check ────────────────────────────────────────
  const onChainAuthority = await fetchOracleAuthority(
    devnetConn,
    marketAddress,
    assetIndex,
  );
  if (onChainAuthority === null) {
    console.warn(
      `[pusher] ${marketAddress.slice(0, 8)}… oracle_authority not readable — skipping`,
    );
    return { pushed: false, authorityMismatch: true, priceE6, nowSlot };
  }
  if (!onChainAuthority.equals(keeper.publicKey)) {
    console.warn(
      `[pusher] ${marketAddress.slice(0, 8)}… oracle_authority=` +
        `${onChainAuthority.toBase58().slice(0, 8)}…` +
        ` != keeper=${keeper.publicKey.toBase58().slice(0, 8)}… — skipping`,
    );
    return { pushed: false, authorityMismatch: true, priceE6, nowSlot };
  }

  // ── 3. Live-read market_id + observation_sequence for THIS push ─────────
  // See parsePushAuthMarkGenerationFields's doc comment for the exact
  // handler-derived semantics of each field. Fresh read every call — never
  // cached — because observation_sequence is a strictly-increasing nonce
  // that the wrapper rejects if it is not greater than the last one it saw.
  const marketPk = new PublicKey(marketAddress);
  const acctInfo = await devnetConn.getAccountInfo(marketPk, "confirmed");
  if (!acctInfo) {
    console.warn(
      `[pusher] ${marketAddress.slice(0, 8)}… account not found — skipping`,
    );
    return { pushed: false, authorityMismatch: false, priceE6, nowSlot };
  }
  const genFields = parsePushAuthMarkGenerationFields(
    new Uint8Array(acctInfo.data),
    assetIndex,
  );
  if (!genFields) {
    console.warn(
      `[pusher] ${marketAddress.slice(0, 8)}… could not read market_id/observation_sequence — skipping`,
    );
    return { pushed: false, authorityMismatch: false, priceE6, nowSlot };
  }

  // ── 3b. K-1: per-lot mark (price x 10^lot_exp, lot_exp read from this account) ─
  const markE6 = perLotMarkE6(priceE6, genFields.lotExp);
  if (markE6 === null) {
    console.warn(
      `[pusher] ${marketAddress.slice(0, 8)}… per-lot mark out of range (price ${priceE6} x 10^${genFields.lotExp}) — skipping`,
    );
    return { pushed: false, authorityMismatch: false, priceE6, nowSlot };
  }

  // ── 4. Build instruction (using keeper's web3.js TransactionInstruction) ─
  const ix = buildPushAuthMarkIx(
    keeper.publicKey,
    marketPk,
    assetIndex,
    genFields.marketId,
    nowSlot,
    markE6,
    genFields.observationSequence,
  );

  // ── 5. Dry-run: log and return ───────────────────────────────────────────
  if (dryRun) {
    console.log(
      `[DRY-RUN] PushAuthMark market=${marketAddress.slice(0, 8)}…` +
        ` assetIndex=${assetIndex}` +
        ` priceE6=${priceE6} ($${(Number(priceE6) / 1e6).toFixed(4)})` +
        ` nowSlot=${nowSlot}`,
    );
    return { pushed: false, dryRun: true, priceE6, nowSlot };
  }

  // ── 6. Simulate first (fast-fail for wrong authority / bad state) ────────
  const bh = await devnetConn.getLatestBlockhash("confirmed");

  {
    const simTx = new Transaction();
    simTx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNIT_LIMIT }));
    simTx.add(ix);
    simTx.recentBlockhash = bh.blockhash;
    simTx.feePayer = keeper.publicKey;
    addKeeperPriorityFee(simTx); // S3-A2: optional CU price, appended last (OFF by default)
    simTx.sign(keeper);

    // Pass the already-signed Transaction without re-supplying signers so the
    // web3.js instanceof Transaction check succeeds (same module scope).
    const simResult = await devnetConn.simulateTransaction(simTx);
    if (simResult.value.err) {
      const lastLogs = (simResult.value.logs ?? []).slice(-5).join(" | ");
      throw new Error(
        `PushAuthMark sim failed [${marketAddress.slice(0, 8)}…]:` +
          ` ${JSON.stringify(simResult.value.err)} | logs: ${lastLogs}`,
      );
    }
  }

  // ── 7. Send ───────────────────────────────────────────────────────────────
  const sendTx = new Transaction();
  sendTx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNIT_LIMIT }));
  sendTx.add(ix);
  sendTx.recentBlockhash = bh.blockhash;
  sendTx.feePayer = keeper.publicKey;
  addKeeperPriorityFee(sendTx); // S3-A2: optional CU price, appended last (OFF by default)
  sendTx.sign(keeper);

  const signature = await devnetConn.sendRawTransaction(sendTx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });

  await devnetConn.confirmTransaction(
    {
      signature,
      blockhash: bh.blockhash,
      lastValidBlockHeight: bh.lastValidBlockHeight,
    },
    "confirmed",
  );

  return { pushed: true, signature, priceE6, nowSlot };
}

/**
 * FAST PATH: push PushAuthMark for MANY markets in ONE devnet transaction, and
 * do NOT wait for confirmation. One slot + one blockhash + one send per cycle
 * (vs a simulate/send/confirm per market) — this is what lets the on-chain mark
 * update near per-slot. The mark lands within a slot regardless of when we'd
 * confirm, so awaiting confirmation only adds latency.
 *
 * A batched tx is ATOMIC: every market in `pushes` must be pushable
 * (keeper == oracle_authority), so callers pass only markets that passed the
 * one-time authority check — a single bad market can't fail the whole batch.
 */
/** Solana hard limit on a serialized transaction. */
/**
 * Markets whose PushAuthMark reverted in preflight, and for how long to skip
 * them. A market only enters quarantine after repeated reverts, so a transient
 * blip does not silence a healthy market; it leaves automatically when the
 * timer lapses and its next push preflights clean.
 *
 * Purpose: keep ONE bad market from freezing everyone else's price. The atomic
 * batch means a single ineligible market reverts the whole chunk, and the
 * 2026-07-23 owner filter does not catch this case (a broken market owned by
 * the CURRENT wrapper still passes it).
 */
const quarantinedUntil = new Map<string, number>();
const quarantineStrikes = new Map<string, number>();
const QUARANTINE_AFTER_STRIKES = 3;
const QUARANTINE_MS = 10 * 60_000;

/** Exported for the health log + tests. */
export function getQuarantinedMarkets(): string[] {
  const now = Date.now();
  return [...quarantinedUntil.entries()].filter(([, t]) => t > now).map(([m]) => m);
}

const MAX_TX_BYTES = 1232;
/** Safety margin under MAX_TX_BYTES (signature/blockhash jitter). */
const TX_SIZE_MARGIN = 32;

/** Caller-facing push request — unchanged shape, so keeper-loop.ts needs no edits. */
type AuthMarkPushInput = {
  marketAddress: string;
  assetIndex: number;
  priceE6: bigint;
  /** Optional: the same per-token price at e12, used only for the per-lot mark of a lot market (perLotMarkFromE12). */
  priceE12?: bigint;
  /** G8: keeper-attested depth for the 44 B form. Absent = the 35 B form (also zeroes the stored depth on chain). */
  depth?: PushDepth | null;
  /** Round 2: the market's active, same-cluster depth-source pin (mode 2). Used only if it matches the live asset generation. */
  dex?: DexDepthPin | null;
  /**
   * K-6: an asset of a MULTI-ASSET market (multi-asset.ts). Such a push is skipped (not struck) while its asset is not
   * Active / DrainOnly, so a Disabled asset can never revert the batch and quarantine its market's other assets.
   * Absent / false = the single-asset behaviour, unchanged.
   */
  multi?: boolean;
  /** D8: send with PushAuthMark's HELD flag byte (keeper-loop sets it only for a clamp edge with KEEPER_V22_PUSH_HELD_FLAG on). */
  held?: boolean;
};

/**
 * Internal, enriched push item — `AuthMarkPushInput` plus the two v18-NEW
 * fields {@link parsePushAuthMarkGenerationFields} live-reads per market per
 * cycle. Only constructed AFTER a fresh account read succeeds; a market whose
 * fields could not be read never reaches this shape (it is reported via
 * `skippedMarkets` instead — see `pushAuthMarkBatch`).
 */
type AuthMarkPushItem = AuthMarkPushInput & {
  marketId: bigint;
  observationSequence: bigint;
  /** K-1: the market's lot exponent (0 on v2.1 / single-token markets). */
  lotExp: number;
  /** K-1: what PushAuthMark carries: `priceE6` (per token) x 10^lotExp. */
  markE6: bigint;
  /** J12: the keeper's flat anchor of this market; when set the push is committed by a crank in the SAME tx (commit-crank.ts). */
  commit?: PublicKey;
  /**
   * INV-045 (inv045-catchup.ts): `cranks` observation cranks on `anchor` BEFORE the push, in the same tx, so the wrapper does
   * not refuse a changed mark on an exposed asset more than one window behind. Such a push always goes in its own tx.
   */
  catchup?: { anchor: PublicKey; cranks: number };
  /**
   * INV-045: the read says this push would be refused, but it cannot be caught up in its tx (no anchor, a catch-up in flight,
   * a backlog beyond one tx). It goes ALONE, without cranks, and only on a clean, validated preflight (a wrapper without INV-045,
   * or a catch-up that landed meanwhile, accepts it); refused or unvalidated, it is deferred (never sent blind, never a strike).
   */
  inv045Risk?: Extract<Inv045Plan, { kind: "defer" }>;
  /** INV-045: the asset state this cycle read (absent when the layout is not decoded: the push is then left as it was). */
  inv045?: Inv045View;
};

/**
 * Build one PushAuthMark tx for a slice of markets and return it with its
 * serialized size, so the caller can size-check BEFORE sending.
 */
export function buildPushTx(
  keeper: Keypair,
  pushes: AuthMarkPushItem[],
  nowSlot: bigint,
  blockhash: { blockhash: string; lastValidBlockHeight: number },
): { tx: Transaction; size: number; crankMarkets: string[]; lead: number } {
  // J12: one commit crank per market whose push carries an anchor, AFTER every push (so a failing instruction index
  // still names a push as before: ix 0 = ComputeBudget, 1..n = pushes, n+1.. = commit cranks).
  // INV-045: a push with catch-up cranks (always alone in its tx) puts them BEFORE the push: ix 0 = ComputeBudget,
  // 1..c = catch-up cranks, c+1 = the push, c+2 = its commit crank. `lead` = index of the first push (1 + c; 1 without catch-up).
  // Round 2: the catch-up cranks before the push are the wrapper's catch-up crank (flag byte 1): a surplus one is a no-op at the
  // landing slot, never Custom 22. The commit crank after the push stays the plain crank: it stages the pushed mark (always
  // progress) and runs the engine step the catch-up cranks leave due. Round 3: a catch-up crank hints only the pushed asset.
  const catchupCranks = pushes.reduce((a, p) => a + (p.catchup?.cranks ?? 0), 0);
  // Round 3 (council inv045-r2c finding 2): CU per catch-up crank and on top of the commit crank from the carry-path model of the
  // pushed asset (inv045CrankModel: 20k off the carry path, 20k + 3.2k per path step on it; LiteSVM 14.1k-104.6k).
  const pushModel = (p: AuthMarkPushItem) => (p.inv045 ? inv045CrankModel(p.inv045, p.markE6) : null);
  const catchupCu = pushes.reduce((a, p) => a + (p.catchup ? p.catchup.cranks * (pushModel(p)?.crankCu ?? INV045_CATCHUP_CRANK_CU) : 0), 0);
  const commitExtraCu = pushes.reduce((a, p) => a + (p.catchup && p.commit ? (pushModel(p)?.commitExtraCu ?? 0) : 0), 0);
  const crankMarkets: string[] = [];
  const crankFor: PublicKey[] = [];
  for (const p of pushes) {
    if (p.commit && !crankMarkets.includes(p.marketAddress)) {
      crankMarkets.push(p.marketAddress);
      crankFor.push(p.commit);
    }
  }
  const tx = new Transaction();
  tx.add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: crankMarkets.length === 0 && catchupCranks === 0
        ? Math.min(COMPUTE_UNIT_LIMIT * pushes.length, 1_200_000)
        : Math.min(Math.min(COMPUTE_UNIT_LIMIT * pushes.length, 1_200_000) + COMMIT_CRANK_CU * crankMarkets.length + commitExtraCu + catchupCu, 1_400_000),
    }),
  );
  for (const p of pushes) {
    if (!p.catchup) continue;
    for (let i = 0; i < p.catchup.cranks; i++) tx.add(buildCatchupCrankIx(keeper.publicKey, new PublicKey(p.marketAddress), p.catchup.anchor, p.assetIndex));
  }
  for (const p of pushes) {
    tx.add(
      buildPushAuthMarkIx(
        keeper.publicKey,
        new PublicKey(p.marketAddress),
        p.assetIndex,
        p.marketId,
        nowSlot,
        p.markE6,
        p.observationSequence,
        p.depth,
        p.dex,
        p.held === true,
      ),
    );
  }
  crankMarkets.forEach((m, i) => tx.add(buildCommitCrankIx(keeper.publicKey, new PublicKey(m), crankFor[i])));
  // S3-A2: the optional CU price goes in BEFORE the size probe, so chunking accounts for its bytes.
  addKeeperPriorityFee(tx);
  tx.recentBlockhash = blockhash.blockhash;
  tx.feePayer = keeper.publicKey;
  // web3.js's serialize() THROWS ("Transaction too large: N > 1232") instead of
  // returning an oversized length, so a naive `.length` size probe crashes the
  // very loop that is supposed to split the batch. Treat a throw as "does not
  // fit" (Infinity) and let the caller close the chunk.
  let size: number;
  try {
    size = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
  } catch {
    size = Number.POSITIVE_INFINITY;
  }
  return { tx, size, crankMarkets, lead: 1 + catchupCranks };
}

/**
 * Split `pushes` into chunks that each serialize under the 1232-byte tx limit.
 *
 * OUTAGE 2026-07-13: this used to build ONE transaction containing EVERY
 * registered market. At 18 markets it fit (1230B); the 19th and 20th
 * registration pushed it to 1270B — over Solana's hard 1232-byte limit — so
 * `sendRawTransaction` threw "Transaction too large: 1270 > 1232" on EVERY
 * cycle. Because the batch was all-or-nothing, a single oversized batch froze
 * the AuthMark for ALL markets simultaneously (every market's mark stuck at
 * the same slot), and since the failure happened before submission, it left
 * no on-chain trace at all. The keeper had no chunking and no size check, so
 * it could never recover on its own — and it would break again at whatever
 * market count the next registration crossed.
 *
 * Chunking on MEASURED serialized size (not a hard-coded market count) means
 * the batch is now correct for any registry size, and for markets whose
 * account lists differ in size.
 */
function chunkPushes(
  keeper: Keypair,
  pushes: AuthMarkPushItem[],
  nowSlot: bigint,
  blockhash: { blockhash: string; lastValidBlockHeight: number },
): AuthMarkPushItem[][] {
  const chunks: AuthMarkPushItem[][] = [];
  let current: AuthMarkPushItem[] = [];

  for (const p of pushes) {
    const candidate = [...current, p];
    const { size } = buildPushTx(keeper, candidate, nowSlot, blockhash);
    if (size <= MAX_TX_BYTES - TX_SIZE_MARGIN) {
      current = candidate;
      continue;
    }
    // Adding this market overflows the tx — close the current chunk.
    if (current.length > 0) {
      chunks.push(current);
      current = [p];
    } else {
      // A single market that somehow doesn't fit on its own: push it alone and
      // let the send surface the real error rather than silently dropping it.
      chunks.push([p]);
      current = [];
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Composite key — the same market address can carry more than one asset index (K-6 multi-asset markets). */
export function pushGenerationKey(p: { marketAddress: string; assetIndex: number }): string {
  return `${p.marketAddress}:${p.assetIndex}`;
}

/** handle_push_auth_mark accepts an Active (2) or DrainOnly (3) asset only, else 21 (v16_program.rs:28448-28451). */
function assetAcceptsPush(data: Uint8Array, assetIndex: number): boolean {
  try {
    const lifecycle = decodeMarketRefreshState(data, assetIndex).lifecycle;
    return lifecycle === 2 || lifecycle === 3;
  } catch {
    return false;
  }
}

/** K-6: multi-asset pushes already logged as skipped for an inactive asset (logged once per key). */
const inactiveLogged = new Set<string>();

/**
 * Batched live-read of market_id + observation_sequence for every push this
 * cycle, via `getMultipleAccountsInfo` in chunks of 100 keys (one call up to 100 markets) — not one `getAccountInfo`
 * per market. `pushAuthMarkBatch` was specifically optimized down to "~3 RPC
 * calls per cycle (was ~25)" (see `runCycle`'s doc comment in keeper-loop.ts);
 * this keeps that budget by adding exactly one more batched call, not N.
 *
 * A market whose account could not be fetched, or whose bytes fail to parse
 * (bad magic/version, unrecognized VERSION, buffer too short for this
 * asset's slot), is simply absent from the returned map — the caller must
 * treat that as "skip this push this cycle" (see
 * {@link parsePushAuthMarkGenerationFields}'s doc comment), never guess.
 */
/** The raw slab bytes behind {@link fetchPushAuthMarkGenerationFields}, by market address. */
export interface GenerationAccountsRead {
  /** Every address this read asked for. */
  requested: ReadonlySet<string>;
  /** Addresses whose account was returned (absent: the account does not exist, or its chunk failed). */
  dataByAddr: ReadonlyMap<string, Uint8Array>;
  /** Addresses whose chunk failed (RPC error), as opposed to an account that does not exist. */
  failed: ReadonlySet<string>;
  failedChunks: number;
  totalChunks: number;
}

/**
 * The RPC half of the generation read: one chunked `getMultipleAccountsInfo` at "processed" for `addrs`.
 * Never throws for an RPC failure (a failed chunk only marks its addresses `failed`), exactly as before.
 */
export async function readGenerationAccounts(
  devnetConn: Pick<Connection, "getMultipleAccountsInfo">,
  addrs: readonly string[],
): Promise<GenerationAccountsRead> {
  const uniqueAddrs = [...new Set(addrs)];
  // "processed", not "confirmed" (#Custom19, 2026-09-28): the watermark this
  // reads is advanced ONLY by this keeper's own pushes, which land ~1-3 slots
  // before they are confirmed. A confirmed read routinely misses the previous
  // cycle's push. Reading a higher (even later-dropped-fork) value is always
  // safe — the nonce only has to be strictly greater, gaps are allowed.
  // Chunked at 100 keys (RPC hard cap; web3.js does not chunk). A chunk that fails leaves ITS
  // markets absent from the result (the caller already skips an absent market this cycle with a
  // warning) and never fails the other chunks' markets — one flaky chunk must not stop every price.
  const read = await getMultipleAccountsInfoChunked(devnetConn, uniqueAddrs.map((a) => new PublicKey(a)), "processed");
  const dataByAddr = new Map<string, Uint8Array>();
  const failed = new Set<string>();
  uniqueAddrs.forEach((addr, i) => {
    const info = read.infos[i];
    if (info) dataByAddr.set(addr, new Uint8Array(info.data));
    else if (info === undefined) failed.add(addr); // undefined = its chunk failed; null = no such account
  });
  return { requested: new Set(uniqueAddrs), dataByAddr, failed, failedChunks: read.failedChunks, totalChunks: read.totalChunks };
}

/**
 * PERF (v22-keep-1113): start the pusher's generation-account read for `marketAddresses` (keeper-loop.ts runCycle step 1b).
 * Returns undefined when there is nothing to read. The promise's rejection is marked handled so a cycle that returns
 * early never surfaces it as an unhandledRejection; it still rejects where the pusher awaits it.
 */
export function startGenerationRead(
  devnetConn: Pick<Connection, "getMultipleAccountsInfo">,
  marketAddresses: readonly string[],
): Promise<GenerationAccountsRead> | undefined {
  if (marketAddresses.length === 0) return undefined;
  const p = Promise.resolve().then(() => readGenerationAccounts(devnetConn, marketAddresses));
  p.catch(() => undefined);
  return p;
}

/** One asset's live-read push fields (see {@link fetchPushAuthMarkGenerationFields}). */
export type GenerationFields = {
  marketId: bigint;
  observationSequence: bigint;
  lotExp: number;
  committedTarget?: bigint;
  /** INV-045: the asset's slot_last / window / exposure / staged target (absent when the layout is not decoded). */
  inv045?: Inv045View;
};

export async function fetchPushAuthMarkGenerationFields(
  devnetConn: Connection,
  pushes: AuthMarkPushInput[],
  terminal: Set<string>,
  /** K-6: multi-asset pushes whose asset is not Active / DrainOnly (skipped, by generation key). */
  inactive?: Set<string>,
  /**
   * PERF (v22-keep-1113): the raw account read of THIS cycle, started by the caller at the top of the cycle
   * (readGenerationAccounts) so it overlaps the mainnet price read. Used only if it covers every market in `pushes`;
   * otherwise the read below runs exactly as before. Parsing (terminal / inactive / nonce watermark) always runs here.
   */
  prefetched?: Promise<GenerationAccountsRead>,
): Promise<Map<string, GenerationFields>> {
  const uniqueAddrs = [...new Set(pushes.map((p) => p.marketAddress))];
  let read = prefetched ? await prefetched : undefined;
  if (!read || uniqueAddrs.some((a) => !read!.requested.has(a))) read = await readGenerationAccounts(devnetConn, uniqueAddrs);
  // Failures counted over THIS call's markets only (a prefetch may cover a market that is not pushed this cycle).
  const failedHere = uniqueAddrs.filter((a) => read!.failed.has(a)).length;
  if (failedHere > 0) {
    console.warn(
      `[push] generation read: ${read.failedChunks}/${read.totalChunks} chunk(s) failed — ` +
        `${failedHere} market(s) skipped this cycle (will retry next cycle)`,
    );
  }
  const dataByAddr = read.dataByAddr;

  const result = new Map<string, GenerationFields>();
  for (const p of pushes) {
    const key = pushGenerationKey(p);
    if (result.has(key)) continue;
    const data = dataByAddr.get(p.marketAddress);
    if (!data) continue;
    // B20 + Recovery: push only LIVE markets. A market the expired-close valve moved to
    // Recovery is refused (21) like a Resolved one; it is cranked, not priced.
    if (isTerminalMarket(data) || marketModeIsNotLive(data)) {
      terminal.add(p.marketAddress);
      continue;
    }
    if (p.multi && !assetAcceptsPush(data, p.assetIndex)) {
      inactive?.add(key);
      continue;
    }
    const fields = parsePushAuthMarkGenerationFields(data, p.assetIndex);
    if (fields) {
      result.set(key, {
        marketId: fields.marketId,
        observationSequence: nextObservationSequence(key, fields.observationSequence),
        lotExp: fields.lotExp,
        // J12: the engine's committed target (asset 0) read this cycle; a push of the SAME mark carries no commit crank.
        ...(p.assetIndex === 0 ? { committedTarget: decodeCommitView(data)?.target } : {}),
        ...inv045Field(data, p.assetIndex),
      });
    }
  }
  return result;
}

function inv045Field(data: Uint8Array, assetIndex: number): { inv045?: Inv045View } {
  const v = decodeInv045View(data, assetIndex);
  return v ? { inv045: v } : {};
}

// ── Local observation_sequence watermark (Custom(19) self-race, 2026-09-28) ───
//
// ROOT CAUSE of the recurring `{"InstructionError":[1,{"Custom":19}]}`
// (PercolatorError::EngineStale) on PushAuthMark: the keeper raced ITSELF on the
// OracleObservation nonce. handle_push_auth_mark (percolator-prog v18.2
// @6377376a, src/v16_program.rs:20568) calls advance_control_sequence_view ->
// require_newer_control_sequence, which is `if proposed <= current { EngineStale }`.
// Nothing but this keeper's own PushAuthMark advances that lane (the cranks do
// not touch it; the slot checks authenticate against Clock, so they cannot fire
// for a well-formed push).
//
// Each cycle (~1.5s ≈ 3-4 slots) read the watermark from chain and proposed
// current+1, then sent fire-and-forget. The previous cycle's tx routinely had
// not landed / confirmed yet, so two consecutive cycles proposed the SAME value:
//   slot 505273955 ok   nowSlot=…951 seq=253915   (cycle N+1)
//   slot 505273956 ERR  nowSlot=…944 seq=253915   (cycle N, landed late) Custom(19)
// Depending on which bank the preflight saw, the loser reverted either in
// preflight (the whole chunk dropped, then every single-market retry failed
// the same way, accruing quarantine strikes on HEALTHY markets) or on-chain
// after a clean preflight (a silent revert, logged as "batched push × N").
// The last chunk of each cycle (eacc/CATE/swordcat) is sent latest, so the next
// cycle's read was the most likely to miss it — hence their lower push count.
//
// Fix: remember the highest sequence this process has SENT per (market, asset)
// and propose max(chain, lastSent) + 1. The nonce needs only to be strictly
// increasing (gaps are fine), so this never proposes an invalid value; a
// restart or another pusher is covered by the max with chain.
const lastSentObservationSequence = new Map<string, bigint>();

// ── S3-B4 (audit 2026-10-17): superseded-cycle guard ──────────────────────────────────────────────────────────────
//
// The push loop races each cycle against a watchdog (keeper-loop.ts timeoutAfter) but cannot cancel it: an abandoned
// cycle keeps running and, when its stuck RPC call returns, sends the price it computed BEFORE the newer cycles. The
// nonce above is max(chain, lastSent) + 1, so that older price gets a HIGHER observation_sequence than the newer push
// and the program accepts it (the slot it records is the Clock's, not the cycle's): the stale mark lands on top.
// A caller that tags its pushes with a monotonically increasing `cycle` gets them dropped once any later cycle has sent
// for the same (market, asset). Untagged calls are unchanged.
const lastSentCycle = new Map<string, number>();
function supersededByLaterCycle(key: string, cycle: number | undefined): boolean {
  return cycle !== undefined && (lastSentCycle.get(key) ?? Number.NEGATIVE_INFINITY) > cycle;
}

/** Forget nonce, quarantine and terminal-log state of every market not in `keep` (deregistered). */
export function pruneAuthMarkPusherState(keep: ReadonlySet<string>): void {
  for (const m of [...quarantinedUntil.keys()]) if (!keep.has(m)) quarantinedUntil.delete(m);
  for (const m of [...quarantineStrikes.keys()]) if (!keep.has(m)) quarantineStrikes.delete(m);
  // K-7: these keys are `${market}:${assetIndex}` (pushGenerationKey), NOT bare market addresses. Comparing the
  // whole key against `keep` deleted EVERY nonce reservation on every cycle (pruneDeregisteredMarkets runs at the
  // top of each cycle), which silently disabled the 2026-09-28 self-race fix: each cycle proposed chain + 1 again,
  // and whenever the previous cycle's batch had not landed by the read the two carried the same nonce; the later
  // one reverted Custom(19) on chain (~15/h on the fresh v2.2 devnet, 411 in 30 h, always "ix 1").
  for (const k of [...lastSentObservationSequence.keys()]) if (!keep.has(generationKeyMarket(k))) lastSentObservationSequence.delete(k);
  for (const k of [...lastSentCycle.keys()]) if (!keep.has(generationKeyMarket(k))) lastSentCycle.delete(k);
  for (const k of [...landedObservationSequence.keys()]) if (!keep.has(generationKeyMarket(k))) landedObservationSequence.delete(k);
  for (const m of [...terminalLogged]) if (!keep.has(m)) terminalLogged.delete(m);
  for (const m of [...soloUntil.keys()]) if (!keep.has(m)) soloUntil.delete(m);
  for (const m of [...landedRevertTimes.keys()]) if (!keep.has(m)) landedRevertTimes.delete(m);
}

/** The market part of a {@link pushGenerationKey} (`${market}:${assetIndex}`). */
export function generationKeyMarket(key: string): string {
  const i = key.lastIndexOf(":");
  return i < 0 ? key : key.slice(0, i);
}

// ── K-7: landed-revert fault isolation ────────────────────────────────────────
//
// A batched PushAuthMark tx is atomic: if ONE market's push reverts on chain, every market in the batch loses that
// cycle's price. Preflight already isolates a market that reverts in simulation (pushChunk), but a market whose nonce
// is advanced by someone else between our preflight and our landing (another pusher on it, a duplicate keeper) reverts
// only ON CHAIN, every time, taking the whole batch with it. reconcilePushOutcomes now attributes each landed revert
// that is NOT a superseded late duplicate to the market at the failing instruction; after SOLO_AFTER_LANDED_REVERTS
// such reverts within SOLO_STRIKE_WINDOW_MS, that market is pushed in its OWN tx for SOLO_MS, so it can only cost itself.
export const SOLO_AFTER_LANDED_REVERTS = 2;
export const SOLO_STRIKE_WINDOW_MS = 10 * 60_000;
export const SOLO_MS = 10 * 60_000;
const soloUntil = new Map<string, number>();
const landedRevertTimes = new Map<string, number[]>();

/** Markets currently pushed in their own tx (for /health and tests). */
export function getSoloMarkets(nowMs: number = Date.now()): string[] {
  return [...soloUntil].filter(([, until]) => until > nowMs).map(([m]) => m);
}

function noteLandedRevert(market: string, nowMs: number): void {
  const times = (landedRevertTimes.get(market) ?? []).filter((t) => nowMs - t < SOLO_STRIKE_WINDOW_MS);
  times.push(nowMs);
  landedRevertTimes.set(market, times);
  if (times.length >= SOLO_AFTER_LANDED_REVERTS && !((soloUntil.get(market) ?? 0) > nowMs)) {
    soloUntil.set(market, nowMs + SOLO_MS);
    console.warn(
      `[push][SOLO] ${market.slice(0, 8)}… reverted on chain ${times.length}x in ${SOLO_STRIKE_WINDOW_MS / 60_000} min — ` +
        `pushing it in its own tx for ${SOLO_MS / 60_000} min so it cannot void the other markets' batch`,
    );
  }
}

/**
 * Next nonce for `key`, given `chainNext` (= chain watermark + 1, as
 * parsePushAuthMarkGenerationFields returns it): strictly above both the chain
 * watermark and anything this process already sent.
 */
function nextObservationSequence(key: string, chainNext: bigint): bigint {
  const localNext = (lastSentObservationSequence.get(key) ?? 0n) + 1n;
  return chainNext > localNext ? chainNext : localNext;
}

function recordSentObservationSequence(p: AuthMarkPushItem): void {
  const key = pushGenerationKey(p);
  const prev = lastSentObservationSequence.get(key) ?? 0n;
  if (p.observationSequence > prev) lastSentObservationSequence.set(key, p.observationSequence);
}

/** PercolatorError::EngineStale — the wrapper's error for a non-increasing observation_sequence. */
const ENGINE_STALE_CUSTOM = 19;
/** Markets already logged for a mode-2 refusal (129); cleared when their mode-2 push lands again. */
const dexRefusalLogged = new Set<string>();

// ── Late-duplicate Custom(19) (landed reverts, 2026-10-04) ────────────────────
//
// The self-race above is fixed (no two cycles propose the same nonce), yet
// ~2.6-4.6% of LANDED push txs still reverted `[1,{"Custom":19}]`, in every
// chunk, with no preflight failure logged. Measured on chain (the 1000 most
// recent txs touching Percolator 9EPm8nB8, 03:52Z-04:16Z, deployment 7b8998ac):
//   - 46 of 1000 failed, all `InstructionError [1, Custom(19)]` (ix 1 is just
//     the first market of the atomic chunk; every market in it shares the fate);
//   - ZERO had a nonce equal to another tx's -- the nonces are unique;
//   - in all 46 a tx with a HIGHER nonce for the same markets had already landed
//     (the failing tx landed 1-13 slots after its successor);
//   - landing age (landing slot - nowSlot) is 4-5 slots for a normal push (p99 9,
//     none in 10-11) but 12-22 slots for every failure: the failures are
//     delayed copies, not first deliveries.
// Cycles are 1.5s (~4 slots) apart, so cycle N is still in flight when N+1 is
// sent. If N is dropped on first delivery, the RPC node's `maxRetries`
// rebroadcast puts a copy on chain seconds later, AFTER N+1 has advanced the
// watermark: the copy is `proposed <= current` -> EngineStale. It is harmless to
// prices (N+1, fresher, already landed -- verified for all 598 failed pushes) but
// wastes a fee, shows up as a failed tx, and is invisible to the keeper (it sends
// with skipPreflight and never looks at the outcome), which is how it was
// misread as "the cycle's price update was lost for the whole chunk".
//
// A stale push has no value once its successor is in flight, so never let the
// node resend it: maxRetries 0. The next cycle (1.5s) is the retry.
export const PUSH_SEND_OPTIONS = { skipPreflight: true, maxRetries: 0 } as const;

/** J12 round 3: a refused commit is re-simulated on a later slot: wait this long between tries (~1 devnet slot)... */
export const SAME_SLOT_RETRY_WAIT_MS = 400;
/** ...at most this many times (the RPC's tip bank must pass the refused slot). */
export const SAME_SLOT_RETRY_ATTEMPTS = 3;
/** A push sent without its commit crank wakes the clock keeper this long after the send (the push has landed by then). */
export const COMMIT_FALLBACK_TICK_MS = 800;
let sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Tests: replace the retry sleep. */
export function setPushSleepForTests(f: ((ms: number) => Promise<void>) | null): void {
  sleepMs = f ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
}

/** One landed-or-not push tx we are still waiting to hear about. */
interface InFlightPush {
  signature: string;
  sentAtMs: number;
  items: Array<{ key: string; market: string; seq: bigint; held?: true; inv045?: { slotLast: bigint; maxDt: bigint } }>;
  /** J12: markets whose commit crank rides in this tx, in instruction order after the pushes (reconcile maps a crank index back). */
  crankMarkets?: string[];
  /** INV-045: index of the first push (1 + catch-up cranks before it); absent = 1. */
  lead?: number;
}
const inFlightPushes: InFlightPush[] = [];
/**
 * Highest observation_sequence per (market, asset) key seen LANDED OK in one of our push txs (read back by
 * reconcilePushOutcomes). Evidence, not intent: `lastSentObservationSequence` says what we sent, this says what the
 * chain accepted from us.
 */
const landedObservationSequence = new Map<string, bigint>();
const MAX_IN_FLIGHT_PUSHES = 64;
/** Do not ask about a tx until it has had time to land. */
export const PUSH_STATUS_MIN_AGE_MS = 4_000;
/** A signature unknown to the cluster this long after sending is treated as dropped. */
const PUSH_STATUS_GIVE_UP_MS = 90_000;
const LATE_DUPLICATE_LOG_EVERY_MS = 60_000;

/** Observed outcomes of pushes this process sent (read back from chain). */
export const pushLandingStats = {
  landedOk: 0,
  /** Custom(19) at an asset for which a higher nonce of OURS landed OK: we superseded ourselves (benign). */
  lateDuplicateReverts: 0,
  /** Any other landed revert, including Custom(19) that no landed push of ours explains: needs a human. */
  otherReverts: 0,
  /** INV-045: Custom(19) at a push that landed more than one window past the asset's slot_last (changed mark, exposed asset). */
  inv045Reverts: 0,
  /** INV-045: a landed revert at one of the tx's catch-up cranks (another crank of that market landed first). */
  catchupCrankReverts: 0,
  /** Never landed (dropped, or unknown after PUSH_STATUS_GIVE_UP_MS). */
  unlanded: 0,
};
let lastLateDuplicateLogMs = 0;
let lateDuplicatesSinceLog = 0;

/** Chain evidence for one generation key: the highest observation sequence we SENT and the highest seen LANDED OK. */
export function pushEvidence(key: string): { sent: bigint; landed: bigint } {
  return { sent: lastSentObservationSequence.get(key) ?? 0n, landed: landedObservationSequence.get(key) ?? 0n };
}

/** Test hook. */
export function resetPushLandingState(): void {
  reconcileInFlight = null;
  inFlightPushes.length = 0;
  pushLandingStats.landedOk = 0;
  pushLandingStats.lateDuplicateReverts = 0;
  pushLandingStats.otherReverts = 0;
  pushLandingStats.inv045Reverts = 0;
  pushLandingStats.catchupCrankReverts = 0;
  pushLandingStats.unlanded = 0;
  lastLateDuplicateLogMs = 0;
  lateDuplicatesSinceLog = 0;
  soloUntil.clear();
  landedRevertTimes.clear();
  lastSentCycle.clear();
  landedObservationSequence.clear();
}

/**
 * Read back what happened to the push txs we sent: one batched
 * `getSignatureStatuses` over the ones old enough to have landed (no RPC at all
 * when there are none). A landed push revert is classified rather than ignored:
 * Custom(19) at an asset for which one of OUR pushes with a higher nonce landed
 * OK is the benign late duplicate described above (counted, summarised once a
 * minute); anything else is logged loudly. Never throws.
 *
 * Keepfix2 (2026-10-29, live 4458ecc, tx ozVCGUEU… ix 15): the verdict is taken at
 * the FAILING asset, on landed evidence. The old rule needed every market in the
 * tx to have a higher nonce SENT since. A cycle that pushes only some assets (one
 * whose pool prices were unavailable pushed just cap4's five fixed-price assets)
 * left the batch's other 14 markets "unsuperseded", so our own reorder -- the
 * older batch landed in the same slot just after that cycle's cap4 tx -- was
 * logged as a LANDED REVERT and struck cap4 toward SOLO. Conversely a nonce SENT
 * is not one that landed: if another pusher advances the nonce, every one of our
 * pushes for that asset reverts, and the old rule called all but the newest
 * benign. While a newer push of ours for the failing asset is still unconfirmed,
 * the verdict waits for it.
 */
const RECONCILE_TIMEOUT_MS = 5_000;
let reconcileInFlight: Promise<void> | null = null;
/** PERF (rpc-trim 2026-12-08): when the last status read was ISSUED (any caller). */
let lastStatusReadAtMs = Number.NEGATIVE_INFINITY;
/** When the last status read COMPLETED successfully (a failed or timed-out read does not count as evidence). */
/**
 * The due cutoff (`nowMs` the pass was issued with) of the last SUCCESSFUL status read. A successful read asked about every
 * in-flight push with sentAt <= cutoff - PUSH_STATUS_MIN_AGE_MS, so a gate pending push p is covered iff cutoff - minAge >= p.sentAtMs.
 * The cutoff is the pass's own nowMs (the gate's gateNow or Date.now() at issue), never its completion time, so a read that was
 * issued before a push was old enough, or that was joined through single-flight, cannot count as covering that push.
 */
let lastStatusReadOkCutoffMs = Number.NEGATIVE_INFINITY;
export function lastStatusReadCoverCutoffMs(): number {
  return lastStatusReadOkCutoffMs;
}
/**
 * PERF (rpc-trim 2026-12-08): true when a status read was issued in the last `withinMs`. The push gate uses it to skip its own
 * extra read-back when the pusher (or an earlier gate pass) already read the same signatures moments ago.
 */
const PUSHER_STATUS_REUSE_MS = 2_000;
function skipRedundantPusherStatusRead(env: { KEEPER_PUSH_GATE?: string } = process.env): boolean {
  return (env.KEEPER_PUSH_GATE ?? "off").toLowerCase() === "on";
}
export function statusReadIssuedWithin(withinMs: number, nowMs: number = Date.now()): boolean {
  return nowMs - lastStatusReadAtMs < withinMs;
}
export function reconcilePushOutcomes(devnetConn: Connection, nowMs: number = Date.now()): Promise<void> {
  // Single flight: two overlapping passes over the same in-flight set would count one revert twice (noteLandedRevert reaches SOLO at 2).
  if (reconcileInFlight) return reconcileInFlight;
  const run = reconcilePushOutcomesOnce(devnetConn, nowMs).finally(() => {
    if (reconcileInFlight === run) reconcileInFlight = null;
  });
  reconcileInFlight = run;
  return run;
}
async function reconcilePushOutcomesOnce(devnetConn: Connection, nowMs: number): Promise<void> {
  try {
    const due = inFlightPushes.filter((f) => nowMs - f.sentAtMs >= PUSH_STATUS_MIN_AGE_MS);
    if (due.length === 0) return;
    lastStatusReadAtMs = Date.now();
    // Bounded: a hung request must not stall every later (single-flight) pass; an abandoned pass is caught below and retried next cycle.
    const { value } = await Promise.race([
      devnetConn.getSignatureStatuses(due.map((f) => f.signature)),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("getSignatureStatuses timeout")), RECONCILE_TIMEOUT_MS).unref?.()),
    ]);
    lastStatusReadOkCutoffMs = Math.max(lastStatusReadOkCutoffMs, nowMs);
    // Pass 1: what landed OK, and which txs this pass settles (status known, or given up on).
    const settled = new Set<InFlightPush>();
    due.forEach((f, i) => {
      const st = value[i];
      if (st || nowMs - f.sentAtMs >= PUSH_STATUS_GIVE_UP_MS) settled.add(f);
      if (st && !st.err) {
        for (const it of f.items) if (it.seq > (landedObservationSequence.get(it.key) ?? 0n)) landedObservationSequence.set(it.key, it.seq);
      }
    });
    due.forEach((f, i) => {
      const st = value[i];
      if (!st) {
        if (nowMs - f.sentAtMs < PUSH_STATUS_GIVE_UP_MS) return; // may still land
        pushLandingStats.unlanded++;
      } else if (!st.err) {
        pushLandingStats.landedOk++;
      } else if (f.crankMarkets && f.crankMarkets.length > 0 && failingCommitCrank(st.err, f.items.length, f.crankMarkets, f.lead ?? 1) !== null) {
        // J12 round 3: the revert is at a COMMIT crank, not a push. The tx carries one market (commit pushes go alone), so only
        // that market's push was lost; cool its commit down (Custom 22 = benign duplicate), never a SOLO / quarantine strike.
        const m = failingCommitCrank(st.err, f.items.length, f.crankMarkets, f.lead ?? 1)!;
        noteCommitCrankLandedRevert(m, st.err, nowMs);
        if (instructionErrorCode(st.err) !== COMMIT_CRANK_NON_PROGRESS) {
          console.error(`[push] LANDED COMMIT-CRANK REVERT ${f.signature.slice(0, 16)}… ${JSON.stringify(st.err).slice(0, 100)} — market ${m.slice(0, 8)}… (its push only)`);
        }
      } else if ((f.lead ?? 1) > 1 && failingCatchupCrank(st.err, (f.lead ?? 1) - 1)) {
        // INV-045: the revert is at one of the catch-up cranks before the push (another crank of this market landed between our
        // read and our landing, so a surplus crank had nothing to do). Only this market's push was lost; the next cycle re-reads
        // the asset and re-plans. Never a SOLO / quarantine strike.
        pushLandingStats.catchupCrankReverts++;
        inv045Stats.landedCatchupRace++;
        console.warn(
          `[push][INV-045] landed catch-up tx ${f.signature.slice(0, 16)}… reverted at a catch-up crank ${JSON.stringify(st.err).slice(0, 80)} — ` +
            `market ${f.items[0]?.market.slice(0, 8)}… (its push only; re-planned next cycle)`,
        );
      } else {
        const failing = parseFailingPush(st.err, f.items.length, f.lead ?? 1);
        // D8a: the wrapper refused a HELD push on chain (InvalidInstructionData at that ix): its next push goes unheld once.
        const heldItem = failing !== null && failing.position < f.items.length ? f.items[failing.position] : undefined;
        if (heldItem?.held === true && isHeldRefusal(st.err, failing!.position + (f.lead ?? 1))) noteHeldRefused(heldItem.market, st.err, nowMs, true);
        const item = failing !== null && failing.custom === ENGINE_STALE_CUSTOM ? f.items[failing.position] : undefined;
        const superseded = item !== undefined && (landedObservationSequence.get(item.key) ?? 0n) > item.seq;
        if (!superseded && item !== undefined && nowMs - f.sentAtMs < PUSH_STATUS_GIVE_UP_MS) {
          // A newer push of ours for this asset whose outcome is not known yet may be what superseded it: decide later.
          const newerPending = inFlightPushes.some(
            (g) => g !== f && !settled.has(g) && g.items.some((x) => x.key === item.key && x.seq > item.seq),
          );
          if (newerPending) return;
        }
        const landedSlot = typeof (st as { slot?: unknown }).slot === "number" ? BigInt((st as { slot: number }).slot) : null;
        if (superseded) {
          pushLandingStats.lateDuplicateReverts++;
          lateDuplicatesSinceLog++;
        } else if (item?.inv045 !== undefined && landedSlot !== null && landedSlot - item.inv045.slotLast > item.inv045.maxDt) {
          // INV-045: the push of a changed mark on an exposed asset landed more than one window past the slot_last it read (preflight
          // ran on an earlier bank, or the catch-up cranks fell short). Not a sequence race, not a bad market: no SOLO strike. The
          // next cycle reads the lag and cranks first.
          pushLandingStats.inv045Reverts++;
          inv045Stats.landedInv045++;
          console.warn(
            `[push][INV-045] landed push ${f.signature.slice(0, 16)}… refused Custom(19): landed at slot ${landedSlot}, ` +
              `${landedSlot - item.inv045.slotLast} slots past slot_last (window ${item.inv045.maxDt}) — market ${item.market.slice(0, 8)}… cranks first next cycle`,
          );
        } else {
          pushLandingStats.otherReverts++;
          if (failing !== null && failing.position < f.items.length) noteLandedRevert(f.items[failing.position].market, nowMs);
          console.error(
            `[push] LANDED REVERT ${f.signature.slice(0, 16)}… ${JSON.stringify(st.err).slice(0, 100)} — ` +
              `markets: ${f.items.map((it) => it.market.slice(0, 8) + "…").join(", ")}; not a superseded late duplicate`,
          );
        }
      }
      const at = inFlightPushes.indexOf(f);
      if (at >= 0) inFlightPushes.splice(at, 1);
    });
    if (lateDuplicatesSinceLog > 0 && nowMs - lastLateDuplicateLogMs >= LATE_DUPLICATE_LOG_EVERY_MS) {
      console.log(
        `[push] ${lateDuplicatesSinceLog} landed push tx(s) reverted Custom(19) as late duplicates of already-superseded ` +
          `pushes (a higher nonce of ours for the failing asset landed first; totals ${JSON.stringify(pushLandingStats)})`,
      );
      lateDuplicatesSinceLog = 0;
      lastLateDuplicateLogMs = nowMs;
    }
  } catch {
    // Observability only: an RPC failure here must never touch the push path.
  }
}

/**
 * Parse a simulate `err` of the real RPC shape `{"InstructionError":[i,{"Custom":n}]}`
 * into the offending push's position within `chunkLen` pushes (ix 0 is the
 * ComputeBudget ix, so push k is ix k+1). Returns null for any other shape
 * (InsufficientFundsForFee, AccountNotFound, a non-push index, …) so the caller
 * falls back to per-market isolation instead of blaming the wrong market.
 */
export function parseFailingPush(
  simErr: unknown,
  chunkLen: number,
  /** INV-045: index of the first push (1 + catch-up cranks before it; 1 when there are none). */
  lead = 1,
): { position: number; custom: number | null } | null {
  if (typeof simErr !== "object" || simErr === null) return null;
  const ie = (simErr as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || ie.length !== 2 || typeof ie[0] !== "number") return null;
  const position = ie[0] - lead;
  if (!Number.isInteger(position) || position < 0 || position >= chunkLen) return null;
  const detail = ie[1] as { Custom?: unknown } | unknown;
  const custom =
    typeof detail === "object" && detail !== null && typeof (detail as { Custom?: unknown }).Custom === "number"
      ? ((detail as { Custom: number }).Custom)
      : null;
  return { position, custom };
}

/**
 * INV-045 round 2: one catch-up-only tx for a backlog beyond one push tx: [ComputeBudget, as many catch-up cranks as fit the CU
 * and size budget]. Fire and forget (preflighted by the RPC); the market is marked in flight so the next cycle re-plans after
 * CATCHUP_IN_FLIGHT_MS. Exported for tests (the tx it builds).
 */
export function buildInv045CatchupOnlyTx(
  keeper: Keypair,
  marketAddress: string,
  anchor: PublicKey,
  blockhash: { blockhash: string; lastValidBlockHeight: number },
  /** Round 3: the asset to catch up (its catch-up cranks hint only it) and its read state (CU per crank on the carry path). */
  assetIndex = 0,
  model?: { v: Inv045View; mark: bigint },
): Transaction {
  // Round 3 (council inv045-r2c findings 2, 3): CU per crank from the carry-path model (104.6k measured at 32 steps, against the
  // 20k budget before), and one hint whatever the row's size.
  const per = model ? inv045CrankModel(model.v, model.mark).crankCu : INV045_CATCHUP_CRANK_CU;
  let n = maxPushCatchupCranks(0, 0, false, per);
  const build = (k: number) => {
    const tx = new Transaction();
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(1_400_000, per * k) }));
    for (let i = 0; i < k; i++) tx.add(buildCatchupCrankIx(keeper.publicKey, new PublicKey(marketAddress), anchor, assetIndex));
    addKeeperPriorityFee(tx);
    tx.recentBlockhash = blockhash.blockhash;
    tx.feePayer = keeper.publicKey;
    return tx;
  };
  const size = (tx: Transaction) => {
    try {
      return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  let tx = build(n);
  while (n > 1 && size(tx) > MAX_TX_BYTES - TX_SIZE_MARGIN) tx = build(--n);
  return tx;
}

async function sendInv045CatchupOnly(
  conn: Connection,
  keeper: Keypair,
  marketAddress: string,
  anchor: PublicKey,
  blockhash: { blockhash: string; lastValidBlockHeight: number },
  reach?: { v: Inv045View; readSlot: bigint; mark: bigint },
  assetIndex = 0,
): Promise<void> {
  try {
    const tx = buildInv045CatchupOnlyTx(keeper, marketAddress, anchor, blockhash, assetIndex, reach ? { v: reach.v, mark: reach.mark } : undefined);
    tx.sign(keeper);
    notePushCatchupSent(marketAddress);
    // The relaxed cover (inv045RequiredCover) starts only after a catch-up-only tx that reaches the clock with INV045_MIN_COVER_SLOTS
    // to spare; one that cannot (deep backlog) is followed by another catch-up-only tx, not by a push that may land late.
    const cranks = BigInt(tx.instructions.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId)).length);
    const lag = reach && reach.readSlot > reach.v.slotLast ? reach.readSlot - reach.v.slotLast : 0n;
    if (reach && lag + INV045_MIN_COVER_SLOTS <= cranks * inv045CrankModel(reach.v, reach.mark).advance) catchupOnlySentAt.set(marketAddress, Date.now());
    else catchupOnlySentAt.delete(marketAddress);
    inv045Stats.catchupOnlySent++;
    // Preflighted (unlike the pushes): a wrapper without the catch-up flag refuses it here, not on chain.
    await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: "processed", maxRetries: 0 });
  } catch (err) {
    if (/invalid instruction data|InvalidInstructionData/i.test(err instanceof Error ? err.message : String(err))) noteCatchupUnsupported();
    console.warn(`[push][INV-045] ${marketAddress.slice(0, 8)}… catch-up-only tx not sent: ${err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)}`);
  }
}

// ── INV-045: crank before a changed push (inv045-catchup.ts) ───────────────────────────────────────────────────────
//
// A changed mark on an exposed asset more than one window (max_accrual_dt_slots) behind is refused Custom(19) before any
// write. planInv045Catchup decides, per push, from the asset state this cycle read:
//   - "none": the push is not at risk (same mark as the staged target, no effective OI, within one window at read slot +
//     KEEPER_INV045_SLACK_SLOTS, or a layout this keeper does not decode). The push is built exactly as before.
//   - "catchup": ceil(max(0, lag - (window - slack)) / window) observation cranks (at least 1; to the clock when window <=
//     slack) on the keeper's flat accrue anchor BEFORE the push, in its own tx, and ALWAYS the commit crank after it
//     ([ComputeBudget, cranks, push, commit crank]): the pushed mark takes effect in the push slot. Needs only an anchor
//     (KEEPER_V22_ACCRUE_ANCHORS), not KEEPER_COMMIT_ON_PUSH.
//   - "defer": the push would be refused and cannot be caught up in this tx: no anchor (or a multi-asset / asset != 0 push),
//     a catch-up of this market already in flight (clock keeper's or ours), or a backlog beyond one tx's CU / size budget
//     (the clock keeper is woken; it sends the bounded catch-up txs). The push is NOT sent blind: it goes ALONE (inv045Risk)
//     and only on a validated clean preflight, which a wrapper without INV-045 (or a catch-up that landed meanwhile) gives;
//     refused or unvalidated, it is deferred: reported in skippedMarkets / inv045DeferredMarkets, logged once a minute per
//     market and reason, counted (inv045Stats), never a quarantine strike.

export type Inv045Plan =
  | { kind: "none" }
  | { kind: "catchup"; catchup: { anchor: PublicKey; cranks: number } }
  | { kind: "defer"; reason: "no-anchor" | "in-flight" | "backlog" | "catchup-refused" | "catchup-unsupported"; detail: string };

/**
 * Round 2: the wrapper refused the catch-up flag byte (InvalidInstructionData). Only a wrapper WITHOUT INV-045 does (the flag
 * ships with it), so its pushes go alone, on a validated clean preflight (inv045Risk), as before INV-045. Rechecked every 10 min
 * (a redeploy to the INV-045 wrapper needs the catch-up again).
 */
let catchupUnsupportedUntilMs = 0;
const CATCHUP_UNSUPPORTED_RECHECK_MS = 10 * 60_000;
export function noteCatchupUnsupported(nowMs: number = Date.now()): void {
  if (catchupUnsupportedUntilMs <= nowMs) {
    inv045Stats.catchupUnsupported++;
    console.warn("[push][INV-045] the wrapper refused the catch-up crank flag (InvalidInstructionData: no INV-045 there) — pushes go alone; rechecked in 10 min");
  }
  catchupUnsupportedUntilMs = nowMs + CATCHUP_UNSUPPORTED_RECHECK_MS;
}
export function catchupUnsupported(nowMs: number = Date.now()): boolean {
  return catchupUnsupportedUntilMs > nowMs;
}

/** Round 2: when this keeper last sent a catch-up-only tx for a market (backlog). */
const catchupOnlySentAt = new Map<string, number>();
/**
 * Landing delay a push tx's catch-up cranks must cover before it is sent: the full slack, or INV045_MIN_COVER_SLOTS right after a
 * catch-up-only tx for this market (so a read lag that stays above the crank cap cannot loop on catch-up-only txs).
 */
export function inv045RequiredCover(marketAddress: string, slack: bigint, nowMs: number = Date.now()): bigint {
  const t = catchupOnlySentAt.get(marketAddress);
  return t !== undefined && nowMs - t < INV045_CATCHUP_ONLY_RECENT_MS && slack > INV045_MIN_COVER_SLOTS ? INV045_MIN_COVER_SLOTS : slack;
}


export function planInv045Catchup(
  p: { marketAddress: string; assetIndex: number; multi?: boolean },
  v: Inv045View | undefined,
  markE6: bigint,
  readSlot: bigint,
  slack: bigint,
  nowMs: number = Date.now(),
): Inv045Plan {
  if (!v || !inv045NeedsCatchup(v, markE6, readSlot, slack)) return { kind: "none" };
  const lag = readSlot > v.slotLast ? readSlot - v.slotLast : 0n;
  const what = `changed mark ${markE6} (staged ${v.stagedTarget}) on an exposed asset ${lag} slots behind (window ${v.maxAccrualDtSlots}, slack ${slack})`;
  if (catchupUnsupported(nowMs)) return { kind: "defer", reason: "catchup-unsupported", detail: `${what}; the wrapper has no catch-up crank (no INV-045)` };
  const anchor = catchupAnchorFor(p.marketAddress, p.assetIndex);
  if (!anchor) return { kind: "defer", reason: "no-anchor", detail: `${what}; no accrue anchor to crank with (KEEPER_V22_ACCRUE_ANCHORS)` };
  if (clockCatchupInFlight(p.marketAddress, nowMs) || pushCatchupInFlight(p.marketAddress, nowMs)) {
    return { kind: "defer", reason: "in-flight", detail: `${what}; a catch-up of this market is in flight` };
  }
  // Round 3 (council inv045-r2c findings 1-3): count and CU from what each crank of THIS asset does on the wrapper
  // (inv045CrankModel: at most 32 slots and ~3k CU a step on the carry path); a catch-up crank hints only this asset, so a
  // multi-asset row is planned like a single asset.
  const model = inv045CrankModel(v, markE6);
  const want = inv045CatchupCranks(v, readSlot, slack, markE6);
  // A catch-up tx always carries the commit crank after the push (see the pushable loop), so its budget always reserves it.
  const max = maxPushCatchupCranks(COMPUTE_UNIT_LIMIT, COMMIT_CRANK_CU + model.commitExtraCu, true, model.crankCu);
  if (want <= max) return { kind: "catchup", catchup: { anchor, cranks: want } };
  // Fewer cranks than the slack asks for (CU / size cap): a push is sent only when they still cover the required landing delay
  // (inv045RequiredCover: the slack, or INV045_MIN_COVER_SLOTS right after a catch-up-only tx); else a catch-up-only tx goes
  // first (backlog) and the push follows on a later cycle.
  const cover = inv045CoverSlots(v, readSlot, max, markE6);
  if (cover >= inv045RequiredCover(p.marketAddress, slack, nowMs)) return { kind: "catchup", catchup: { anchor, cranks: max } };
  return { kind: "defer", reason: "backlog", detail: `${what}; needs ${want} cranks, one push tx carries ${max} (covers ${cover} slots)` };
}

const inv045DeferLoggedAt = new Map<string, number>();
const INV045_DEFER_LOG_EVERY_MS = 60_000;

/** Tests. */
export function resetInv045PusherState(): void {
  inv045DeferLoggedAt.clear();
  catchupOnlySentAt.clear();
  catchupUnsupportedUntilMs = 0;
}

/** Record a deferred push (stats, a log line at most once a minute per market and reason, wake the clock keeper on a backlog). */
function noteInv045Deferred(marketAddress: string, plan: Extract<Inv045Plan, { kind: "defer" }>, nowMs: number = Date.now()): void {
  if (plan.reason === "no-anchor") inv045Stats.deferredNoAnchor++;
  else if (plan.reason === "in-flight") inv045Stats.deferredInFlight++;
  else if (plan.reason === "backlog") inv045Stats.deferredBacklog++;
  else inv045Stats.deferredCatchupRefused++;
  if (plan.reason === "backlog" || plan.reason === "catchup-refused") requestClockKeeperTick(0);
  const k = `${marketAddress}:${plan.reason}`;
  const last = inv045DeferLoggedAt.get(k);
  if (last !== undefined && nowMs - last < INV045_DEFER_LOG_EVERY_MS) return;
  inv045DeferLoggedAt.set(k, nowMs);
  const after =
    plan.reason === "in-flight"
      ? "pushed once that catch-up lands"
      : plan.reason === "no-anchor"
        ? "pushed once something cranks the market within one window (crank loop / clock keeper)"
        : clockKeeperRunning()
          ? "the clock keeper is catching it up"
          : "no clock keeper runs (KEEPER_CLOCK_KEEPER): the crank loop must catch it up";
  console.warn(`[push][INV-045] ${marketAddress.slice(0, 8)}… push deferred (${plan.reason}): ${plan.detail} — not sent blind (it would be refused Custom(19)); ${after}`);
}

/** Last time the batch preflight logged that its simulate could not run (rate limit for that warning). */
let lastPreflightUnavailableLogAt = 0;

export async function pushAuthMarkBatch(
  devnetConn: Connection,
  keeper: Keypair,
  pushes: AuthMarkPushInput[],
  nowSlot: bigint,
  blockhash: { blockhash: string; lastValidBlockHeight: number },
  dryRun: boolean,
  /** S3-B4: the caller's cycle number; pushes of a cycle older than one that already sent for the same asset are dropped. */
  opts: {
    cycle?: number;
    /** PERF (v22-keep-1113): this cycle's generation-account read, started early by the caller (see fetchPushAuthMarkGenerationFields). */
    generationRead?: Promise<GenerationAccountsRead>;
  } = {},
): Promise<{
  pushed: boolean;
  signature?: string;
  count: number;
  /** Markets whose push actually went out — NOT the whole input batch. */
  pushedMarkets: string[];
  /** K-6: `${market}:${assetIndex}` of every push that went out (per asset; a multi-asset market has several). */
  pushedKeys?: string[];
  /** K-6: `${market}:${assetIndex}` of multi-asset pushes skipped because the asset is not Active / DrainOnly. */
  inactiveKeys?: string[];
  /** Markets dropped this cycle (reverted in preflight, or quarantined). */
  skippedMarkets: string[];
  /** B20: Resolved / tombstoned markets, not pushed and not counted as drops. */
  terminalMarkets?: string[];
  /** Round 2: markets whose landed push was mode 2 (on-chain DEX depth). */
  dexPushedMarkets?: string[];
  /** Round 2: markets whose mode-2 push was refused with 129 and went out on the attested path instead (re-read their pin). */
  dexRefusedMarkets?: string[];
  /** INV-045: markets whose push was not sent this cycle because it would be refused and could not be caught up in its tx. */
  inv045DeferredMarkets?: string[];
}> {
  if (pushes.length === 0) {
    return { pushed: false, count: 0, pushedMarkets: [], skippedMarkets: [] };
  }

  // Read back the outcome of earlier cycles' txs (no-op unless some are old enough).
  // PERF (2026-12-08): with the push gate on, the gate step earlier in this cycle already read the same signatures; skip this
  // redundant read when one was issued within PUSHER_STATUS_REUSE_MS. Flag off: unchanged (reads every push step).
  if (!(skipRedundantPusherStatusRead() && statusReadIssuedWithin(PUSHER_STATUS_REUSE_MS))) void reconcilePushOutcomes(devnetConn);

  // Drop markets currently quarantined for repeated reverts, so they cannot be
  // batched with healthy ones and freeze their prices. They re-enter
  // automatically when the timer lapses.
  const now = Date.now();
  const eligible = pushes.filter((p) => {
    const until = quarantinedUntil.get(p.marketAddress);
    if (until === undefined) return true;
    if (until > now) return false;
    quarantinedUntil.delete(p.marketAddress);
    quarantineStrikes.delete(p.marketAddress);
    console.log(`[push] ${p.marketAddress.slice(0, 8)}… leaving quarantine — will retry`);
    return true;
  });
  const skipped = pushes.length - eligible.length;
  if (skipped > 0) {
    console.warn(`[push] skipping ${skipped} quarantined market(s): ${getQuarantinedMarkets().map((m) => m.slice(0, 8) + "…").join(", ")}`);
  }
  if (eligible.length === 0) {
    return { pushed: false, count: 0, pushedMarkets: [], skippedMarkets: pushes.map((p) => p.marketAddress) };
  }

  // Live-read market_id + observation_sequence for every eligible market —
  // fresh every call, never cached. observation_sequence is the
  // OracleObservation control-sequence lane's strictly-increasing replay
  // nonce (see parsePushAuthMarkGenerationFields's doc comment): the wrapper
  // rejects a push whose proposed value is not STRICTLY GREATER than the
  // value it last stored, so reusing a stale/cached sequence across pushes
  // would make every push after the first one revert.
  const terminal = new Set<string>();
  const inactive = new Set<string>();
  const generationFields = await fetchPushAuthMarkGenerationFields(devnetConn, eligible, terminal, inactive, opts.generationRead);
  for (const k of inactive) {
    if (!inactiveLogged.has(k)) {
      inactiveLogged.add(k);
      console.log(`[push] ${k.slice(0, 8)}…:${k.slice(k.lastIndexOf(":") + 1)} asset is not Active/DrainOnly — not pushed (K-6)`);
    }
  }
  for (const k of [...inactiveLogged]) if (!inactive.has(k) && eligible.some((p) => pushGenerationKey(p) === k)) inactiveLogged.delete(k);
  const inactiveKeys = [...inactive];
  for (const m of terminal) {
    if (!terminalLogged.has(m)) {
      terminalLogged.add(m);
      console.log(`[push] ${m.slice(0, 8)}… is not Live (Recovery/Resolved/closed) — not pushed (B20)`);
    }
  }
  const terminalMarkets = [...terminal];
  const pushable: AuthMarkPushItem[] = [];
  /** J12 r3: markets whose CHANGED mark goes without a crank this cycle because their commit is cooled down. */
  const cooledDownChanged = new Set<string>();
  const missingGeneration: string[] = [];
  const supersededKeys: string[] = [];
  /** INV-045: pushes not sent this cycle (planInv045Catchup "defer", or a catch-up the program refused twice). */
  const inv045Deferred: string[] = [];
  const slack = inv045SlackSlots();
  for (let p of eligible) {
    if (terminal.has(p.marketAddress)) continue;
    if (inactive.has(pushGenerationKey(p))) continue;
    if (supersededByLaterCycle(pushGenerationKey(p), opts.cycle)) {
      supersededKeys.push(pushGenerationKey(p));
      continue;
    }
    const fields = generationFields.get(pushGenerationKey(p));
    if (!fields) {
      missingGeneration.push(p.marketAddress);
      continue;
    }
    const markE6 = perLotMarkFromE12(p.priceE6, p.priceE12, fields.lotExp);
    if (markE6 === null) {
      console.warn(
        `[push] ${p.marketAddress.slice(0, 8)}… per-lot mark out of range (price ${p.priceE6} x 10^${fields.lotExp}) — skipped this cycle`,
      );
      missingGeneration.push(p.marketAddress);
      continue;
    }
    // Mode 2 only for the pin made for THIS asset slot and generation; anything else stays on the attested path.
    const dex = p.dex && p.dex.assetIndex === p.assetIndex && p.dex.marketId === fields.marketId ? p.dex : undefined;
    // J12: a push that does not change the committed mark has nothing to commit; its crank could only answer Custom(22) and,
    // if another crank lands first in the same slot, revert the push with it. The clock keeper keeps that market's clock.
    // Round 3: also skip when OUR in-flight push of the same mark (not yet visible on chain) will commit it.
    const sameMark = (fields.committedTarget !== undefined && fields.committedTarget === markE6) || sameMarkInFlight(p.marketAddress, markE6);
    const commit = sameMark ? undefined : (commitPortfolioFor(p.marketAddress, p.assetIndex) ?? undefined);
    // A changed mark pushed without its crank because the market's commit is cooled down: wake the clock keeper after the send.
    if (!sameMark && !commit && p.assetIndex === 0 && commitCooledDown(p.marketAddress)) cooledDownChanged.add(p.marketAddress);
    // INV-045: a changed mark on an exposed asset more than one window behind is refused unless cranks precede it in the tx.
    let plan = planInv045Catchup(p, fields.inv045, markE6, nowSlot, slack);
    // D8a: the previous HELD push of this market was refused on chain: this one goes unheld (HELD again on the next edge).
    if (p.held === true && takeUnheldOnce(p.marketAddress)) p = { ...p, held: false };
    const base: AuthMarkPushItem = { ...p, dex, marketId: fields.marketId, observationSequence: fields.observationSequence, lotExp: fields.lotExp, markE6, commit };
    // A catch-up tx must fit the 1232-byte limit too (the planner checks the CU budget): fewer cranks while they still cover
    // INV045_MIN_COVER_SLOTS of landing delay, else it is a backlog.
    if (plan.kind === "catchup") {
      const cu0 = plan.catchup;
      const fits = (cranks: number) =>
        buildPushTx(keeper, [{ ...base, commit: base.commit ?? cu0.anchor, catchup: { ...cu0, cranks } }], nowSlot, blockhash).size <=
        MAX_TX_BYTES - TX_SIZE_MARGIN;
      let cranks = cu0.cranks;
      while (cranks > 1 && !fits(cranks)) cranks--;
      if (!fits(cranks) || (cranks < cu0.cranks && fields.inv045 && inv045CoverSlots(fields.inv045, nowSlot, cranks, markE6) < inv045RequiredCover(p.marketAddress, slack))) {
        plan = { kind: "defer", reason: "backlog", detail: `${cu0.cranks} catch-up cranks do not fit one tx` };
      } else if (cranks < cu0.cranks) {
        plan = { kind: "catchup", catchup: { ...cu0, cranks } };
      }
    }
    if (plan.kind === "defer" && plan.reason === "backlog") {
      requestClockKeeperTick(0);
      // Round 2: the clock keeper does not serve multi-asset rows, and on a 1-slot window one of its passes may not outrun the
      // clock. Send a catch-up-only tx of catch-up cranks now (never refused 22: a no-op once at the clock); the push follows on
      // a later cycle (in flight for CATCHUP_IN_FLIGHT_MS, then re-planned from a fresh read).
      const anchor = catchupAnchorFor(p.marketAddress, p.assetIndex);
      if (anchor && !dryRun) void sendInv045CatchupOnly(devnetConn, keeper, p.marketAddress, anchor, blockhash, fields.inv045 ? { v: fields.inv045, readSlot: nowSlot, mark: markE6 } : undefined, p.assetIndex);
    }
    pushable.push({
      ...base,
      // INV-045: a catch-up tx ALWAYS carries the commit crank after the push (even with KEEPER_COMMIT_ON_PUSH off or the
      // commit cooled down): it applies the pushed mark to the residual lag in the push slot. A commit crank the program then
      // refuses in preflight is dropped by the existing J12 handling, and the push still goes with its catch-up cranks.
      ...(plan.kind === "catchup" ? { catchup: plan.catchup, commit: base.commit ?? plan.catchup.anchor } : {}),
      ...(plan.kind === "defer" ? { inv045Risk: plan } : {}),
      ...(fields.inv045 ? { inv045: fields.inv045 } : {}),
    });
  }
  if (supersededKeys.length > 0) {
    console.warn(`[push] cycle ${opts.cycle} superseded by a later cycle — not sending its older price for ${supersededKeys.length} asset(s)`);
  }
  if (missingGeneration.length > 0) {
    console.warn(
      `[push] skipping ${missingGeneration.length} market(s) — could not live-read market_id/observation_sequence this cycle: ` +
        missingGeneration.map((m) => m.slice(0, 8) + "…").join(", "),
    );
  }
  if (pushable.length === 0) {
    return {
      pushed: false,
      count: 0,
      pushedMarkets: [],
      pushedKeys: [],
      inactiveKeys,
      skippedMarkets: pushes.map((p) => p.marketAddress).filter((m) => !terminal.has(m)),
      terminalMarkets,
      ...(inv045Deferred.length > 0 ? { inv045DeferredMarkets: inv045Deferred } : {}),
    };
  }

  // K-7: a market isolated for landed reverts goes in its own tx; the rest batch as before.
  const solo = new Set(getSoloMarkets());
  // Mode-2 (on-chain depth) pushes are chunked apart from every other push, so a mode-2 failure can never share a
  // transaction with (and so can never fail) a market on the attested path.
  // J12 round 3: a push that carries a commit crank goes in its OWN tx, so a crank refused or reverted on chain can only ever
  // cost that one market's push (round-2 finding 3: a runtime crank revert took every push in the batch). Pushes without a
  // commit crank (flag off, cooldown, same mark) batch exactly as before, so the flag-off txs are unchanged.
  // INV-045: a push with catch-up cranks also goes alone (its cranks sit before it: see buildPushTx's layout), and so does one the
  // read says would be refused (inv045Risk): a refusal of it, even one that lands, can then never cost another market's push.
  const ownTx = (p: AuthMarkPushItem) => solo.has(p.marketAddress) || p.commit !== undefined || p.catchup !== undefined || p.inv045Risk !== undefined;
  const chunks = [
    ...chunkPushes(keeper, pushable.filter((p) => !ownTx(p) && !p.dex), nowSlot, blockhash),
    ...chunkPushes(keeper, pushable.filter((p) => !ownTx(p) && p.dex), nowSlot, blockhash),
    ...pushable.filter((p) => ownTx(p)).map((p) => [p]),
  ].filter((c) => c.length > 0);

  if (dryRun) {
    console.log(
      `[DRY-RUN] PushAuthMark × ${pushable.length} in ${chunks.length} tx(s) @ slot ${nowSlot} ` +
        `(${pushable.map((p) => `$${(Number(p.priceE6) / 1e6).toFixed(4)}${p.lotExp ? ` x1e${p.lotExp} = mark ${p.markE6}` : ""}${p.catchup ? ` after ${p.catchup.cranks} INV-045 catch-up crank(s)` : ""}`).join(", ")})`,
    );
    return {
      pushed: false,
      count: pushable.length,
      pushedMarkets: pushable.map((p) => p.marketAddress),
      pushedKeys: pushable.map((p) => pushGenerationKey(p)),
      inactiveKeys,
      skippedMarkets: [...missingGeneration, ...inv045Deferred],
      terminalMarkets,
      ...(inv045Deferred.length > 0 ? { inv045DeferredMarkets: inv045Deferred } : {}),
    };
  }

  let firstSig: string | undefined;
  const pushedMarkets: string[] = [];
  const pushedKeys: string[] = [];
  const dexPushedMarkets: string[] = [];
  const dexRefusedMarkets: string[] = [];
  const errors: string[] = [];
  /** J12 round 3: markets whose commit crank was given up this cycle (the clock keeper is woken for them after the send). */
  const commitDropped = new Set<string>();

  /**
   * Preflight one tx so an ON-CHAIN revert is visible before we send.
   * Returns the simulate `err` (null = would execute, or could not validate).
   *
   * PREFLIGHT (2026-07-27). This used to send with skipPreflight:true and never
   * await confirmation, so a chunk that REVERTED on-chain was counted as pushed —
   * the phantom-success problem. PushAuthMark reverts for the whole atomic batch
   * if ANY market in it is ineligible (`group.header.mode != 0` ->
   * EngineLockActive, a non-increasing observation_sequence -> EngineStale, or a
   * junk slab -> Unauthorized), so one bad market silently froze the price for
   * every market batched with it (the 2026-07-13 outage shape).
   */
  /** J12: whether the last preflight actually ran (and was not BlockhashNotFound), and its logs. */
  let preflightValidated = false;
  let preflightLogs: ReadonlyArray<string> | null = null;
  /** J12 round 3: the bank slot the last preflight ran on (null when unknown), and whether it failed only on minContextSlot. */
  let preflightSlot: number | null = null;
  let preflightBehindMinSlot = false;
  const preflight = async (chunk: AuthMarkPushItem[], at?: { minContextSlot: number }): Promise<unknown> => {
    const { tx } = buildPushTx(keeper, chunk, nowSlot, blockhash);
    addKeeperPriorityFee(tx); // S3-A2: optional CU price, appended last (OFF by default)
    tx.sign(keeper);
    let simErr: unknown = null;
    preflightValidated = false;
    preflightLogs = null;
    preflightSlot = null;
    preflightBehindMinSlot = false;
    try {
      // PERF (v22-keep-1113): simulate the SAME message as a VersionedTransaction. A legacy Transaction makes web3.js
      // discard the tx's blockhash and fetch its own (getLatestBlockhash("finalized"), polled until it changes, every
      // 30 s) before simulating: an extra serial RTT on the push path. `replaceRecentBlockhash` has the RPC use its
      // latest blockhash instead, which is what the legacy path effectively did, and is why sigVerify stays false (it
      // was false before: no signers were passed). Same program, accounts, CU limit, CU price and commitment.
      const sim = await devnetConn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), {
        sigVerify: false,
        replaceRecentBlockhash: true,
        // Round 3 same-slot retry only: the tip bank, at least one slot past the slot the refusal was simulated on.
        ...(at ? { commitment: "processed" as const, minContextSlot: at.minContextSlot } : {}),
      });
      simErr = sim.value.err;
      preflightSlot = typeof sim.context?.slot === "number" ? sim.context.slot : null;
      preflightLogs = sim.value.logs ?? null;
      preflightValidated = simErr === null || !/Blockhash\s*not\s*found/i.test(JSON.stringify(simErr));
    } catch (err) {
      if (at && /minimum context slot/i.test(err instanceof Error ? err.message : String(err))) {
        // The RPC's bank has not reached the retry slot yet: the caller waits and asks again.
        preflightBehindMinSlot = true;
        return null;
      }
      // A simulate that cannot even run (RPC hiccup) must not drop the push —
      // fall through and send, which is the old behaviour. Logged (at most once a minute) so a preflight that
      // persistently cannot run (e.g. an RPC that rejects a simulate param) is visible rather than silently off.
      simErr = null;
      const nowMs = Date.now();
      if (nowMs - lastPreflightUnavailableLogAt >= 60_000) {
        lastPreflightUnavailableLogAt = nowMs;
        console.warn(`[push] preflight simulate could not run (sending unvalidated): ${(err instanceof Error ? err.message : String(err)).slice(0, 160)}`);
      }
    }
    // BlockhashNotFound is NOT a program revert. On a load-balanced devnet RPC
    // pool (the padre endpoint) the node that runs simulateTransaction often lags
    // the node that served getLatestBlockhash, so the preflight fails
    // "BlockhashNotFound" even though the SEND lands fine. Reclassify it to
    // "couldn't validate" and fall through to the send; a genuine program revert
    // still surfaces as Custom(N), so isolation/quarantine is unaffected.
    if (simErr && /Blockhash\s*not\s*found/i.test(JSON.stringify(simErr))) {
      simErr = null;
    }
    return simErr;
  };

  /** Record a proven revert against ONE market (strikes -> quarantine). */
  const strike = (bad: AuthMarkPushItem, simErr: unknown): void => {
    const strikes = (quarantineStrikes.get(bad.marketAddress) ?? 0) + 1;
    quarantineStrikes.set(bad.marketAddress, strikes);
    if (strikes >= QUARANTINE_AFTER_STRIKES) {
      quarantinedUntil.set(bad.marketAddress, Date.now() + QUARANTINE_MS);
      console.error(
        `[push][QUARANTINE] ${bad.marketAddress.slice(0, 8)}… reverted ${strikes}× ` +
          `(${JSON.stringify(simErr).slice(0, 80)}) — skipping it for ${QUARANTINE_MS / 60_000}min ` +
          `so it cannot freeze the other markets' prices. Investigate: is it Live (mode 0)?`,
      );
    }
    errors.push(`${bad.marketAddress.slice(0, 8)}…: ${JSON.stringify(simErr).slice(0, 80)}`);
  };

  /** Submit a chunk that preflighted clean. Fire-and-forget on confirmation. */
  const send = async (chunkIn: AuthMarkPushItem[]): Promise<void> => {
    // S3-B4: re-checked at send time; a later cycle may have sent while this one awaited its preflight.
    const chunk = chunkIn.filter((p) => !supersededByLaterCycle(pushGenerationKey(p), opts.cycle));
    if (chunk.length === 0) return;
    const { tx, crankMarkets, lead } = buildPushTx(keeper, chunk, nowSlot, blockhash);
    addKeeperPriorityFee(tx); // S3-A2: optional CU price, appended last (OFF by default)
    tx.sign(keeper);
    try {
      const rawTx = tx.serialize();
      if (crankMarkets.length > 0) {
        noteCommitCranksAppended(crankMarkets.length);
        for (const m of crankMarkets) noteCommitCrankOk(m);
      }
      const signature = await devnetConn.sendRawTransaction(rawTx, PUSH_SEND_OPTIONS);
      firstSig ??= signature;
      inFlightPushes.push({
        signature,
        sentAtMs: Date.now(),
        items: chunk.map((p) => ({
          key: pushGenerationKey(p),
          market: p.marketAddress,
          seq: p.observationSequence,
          ...(p.held === true ? { held: true as const } : {}),
          // INV-045: what a landed Custom(19) at this push is checked against. Round 3 (council inv045-r2c finding 1): slot_last
          // as READ, before this tx's catch-up cranks: a 19 at a push the INV-045 rule can explain at the landing slot is never a
          // strike, whatever the cranks did (on the carry path they accrue at most 32 slots each, not a window).
          ...(p.inv045 && p.inv045.exposed && p.markE6 !== p.inv045.stagedTarget
            ? { inv045: { slotLast: p.inv045.slotLast, maxDt: p.inv045.maxAccrualDtSlots } }
            : {}),
        })),
        ...(crankMarkets.length > 0 ? { crankMarkets } : {}),
        ...(lead > 1 ? { lead } : {}),
      });
      for (const p of chunk) {
        if (!p.catchup) continue;
        notePushCatchupSent(p.marketAddress);
        inv045Stats.catchupPushes++;
        inv045Stats.catchupCranks += p.catchup.cranks;
      }
      for (const p of chunk) if (p.commit) noteCommitMarkSent(p.marketAddress, p.markE6);
      // A market whose commit crank was given up this cycle: the clock keeper commits it on its next read (~1 slot after landing).
      if (chunk.some((p) => commitDropped.has(p.marketAddress) || cooledDownChanged.has(p.marketAddress))) requestClockKeeperTick(COMMIT_FALLBACK_TICK_MS);
      if (inFlightPushes.length > MAX_IN_FLIGHT_PUSHES) inFlightPushes.splice(0, inFlightPushes.length - MAX_IN_FLIGHT_PUSHES);
      for (const p of chunk) {
        pushedMarkets.push(p.marketAddress);
        pushedKeys.push(pushGenerationKey(p));
        if (p.dex) {
          dexPushedMarkets.push(p.marketAddress);
          dexRefusalLogged.delete(p.marketAddress);
        }
        // A clean push clears any accumulated strikes…
        quarantineStrikes.delete(p.marketAddress);
        // D8a: a HELD push that preflighted clean clears that market's refusal alert.
        if (p.held === true && preflightValidated) noteHeldAccepted(p.marketAddress);
        // …and reserves its nonce, so the NEXT cycle proposes above it even if
        // this tx has not landed/confirmed by the time that cycle reads chain.
        recordSentObservationSequence(p);
        if (opts.cycle !== undefined) {
          const k = pushGenerationKey(p);
          if ((lastSentCycle.get(k) ?? Number.NEGATIVE_INFINITY) < opts.cycle) lastSentCycle.set(k, opts.cycle);
        }
      }
      // KEEPER_PUSH_SEND_FANOUT=on: same signed tx to a vetted second devnet RPC (fire-and-forget), after bookkeeping.
      try {
        fanoutSignedPush(rawTx);
      } catch {
        // never affects the push
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${chunk.length} market(s): ${msg.slice(0, 120)}`);
    }
  };

  /**
   * Re-read observation_sequence for `items` after an EngineStale preflight and
   * propose strictly above both the fresh chain value and what we tried. Returns
   * null if the re-read itself failed (caller then isolates instead).
   */
  const refreshSequences = async (items: AuthMarkPushItem[]): Promise<AuthMarkPushItem[] | null> => {
    try {
      const fresh = await fetchPushAuthMarkGenerationFields(devnetConn, items, terminal);
      return items.map((p) => {
        const f = fresh.get(pushGenerationKey(p));
        const bumped = p.observationSequence + 1n;
        const seq = f && f.observationSequence > bumped ? f.observationSequence : bumped;
        // INV-045: the same read also refreshes the asset state the refusal is classified on.
        return { ...p, observationSequence: seq, ...(f?.inv045 ? { inv045: f.inv045 } : {}) };
      });
    } catch {
      return null;
    }
  };

  /**
   * Push one chunk so that ONE failing market can never black out the rest.
   *
   * On a preflight revert the real RPC error names the failing instruction
   * (`{"InstructionError":[i,{"Custom":n}]}`, ix 0 = ComputeBudget, so push i-1).
   * - Custom(19) EngineStale -> re-read the nonces once and retry the SAME chunk
   *   (a stale observation_sequence is a keeper-side race, not a bad market, so
   *   it must not cost the market a cycle or a quarantine strike).
   * - anything else -> exclude exactly that market (strike it) and re-preflight
   *   the remainder as ONE tx, in the same cycle.
   * - an error that does not name a push ix -> fall back to one-at-a-time.
   */
  /**
   * J12: a push whose preflight could not run (or was BlockhashNotFound). A 1-push tx keeps its commit crank: every commit-carrying
   * push is its own tx (round 3), so a crank that reverts on chain costs only that push, while stripping it lands the mark
   * uncommitted until the clock keeper's next tick (live 10 Dec 20:11-20:41 on 324c887: up to 93 slots). A multi-push tx is sent
   * WITHOUT commit cranks: an unvalidated crank never shares a tx with another market's push.
   */
  const withoutUnvalidatedCommits = (items: AuthMarkPushItem[]): AuthMarkPushItem[] => {
    if (preflightValidated || !items.some((p) => p.commit)) return items;
    if (items.length === 1) {
      noteUnvalidatedCommitSent();
      return items;
    }
    return items.map((p) => (p.commit ? { ...p, commit: undefined } : p));
  };
  /**
   * J12 round 3: re-simulate a refused commit crank on a LATER slot. Returns true when the chunk then preflights clean (it was
   * the one-target-change-per-slot refusal against the bank where this market's previous commit landed), false otherwise.
   */
  const retryOnLaterSlot = async (items: AuthMarkPushItem[], refusedSlot: number | null): Promise<boolean> => {
    if (refusedSlot === null) return false;
    for (let attempt = 0; attempt < SAME_SLOT_RETRY_ATTEMPTS; attempt++) {
      await sleepMs(SAME_SLOT_RETRY_WAIT_MS);
      const err = await preflight(items, { minContextSlot: refusedSlot + 1 });
      if (preflightBehindMinSlot) continue;
      const ok = err === null && preflightValidated;
      noteSameSlotRetry(ok);
      return ok;
    }
    noteSameSlotRetry(false);
    return false;
  };
  /** INV-045: the slot a preflight refusal is classified at (the bank it ran on, never before the cycle's read slot). */
  const bankSlot = (): bigint => (preflightSlot !== null && BigInt(preflightSlot) > nowSlot ? BigInt(preflightSlot) : nowSlot);
  /** INV-045: a push the program refused in this cycle's preflight and that cannot be caught up now: not sent, no strike. */
  const deferNow = (p: AuthMarkPushItem, detail: string, reason: Extract<Inv045Plan, { kind: "defer" }>["reason"] = "catchup-refused"): void => {
    noteInv045Deferred(p.marketAddress, { kind: "defer", reason, detail });
    inv045Deferred.push(p.marketAddress);
  };
  /** INV-045: pushes split off a batch to be re-sent alone with their catch-up cranks (processed after the current chunks). */
  const extraChunks: AuthMarkPushItem[][] = [];
  const pushChunk = async (chunk: AuthMarkPushItem[]): Promise<void> => {
    let pending = chunk;
    let refreshed = false;
    let sameSlotRetried = false;
    let inv045Retried = false;
    let catchupReplanned = false;
    // Each non-refresh iteration removes one market, so this is bounded.
    // (+ one downgrade per mode-2 market and one HELD -> unheld per market (D8a), which do not shrink `pending`.)
    // (+ one INV-045 re-plan and one INV-045 reclassification per chunk, which do not shrink it either.)
    for (let guard = 0; pending.length > 0 && guard <= 3 * chunk.length + 4; guard++) {
      const simErr = await preflight(pending);
      if (!simErr) {
        let out = withoutUnvalidatedCommits(pending);
        // INV-045: a push the read says would be refused goes only on a VALIDATED clean preflight, never blind.
        if (!preflightValidated) {
          for (const p of out) if (p.inv045Risk && !p.catchup) deferNow(p, `${p.inv045Risk.detail}; preflight could not run, not sent blind`, p.inv045Risk.reason);
          out = out.filter((p) => !(p.inv045Risk && !p.catchup));
        }
        if (out.length > 0) await send(out);
        return;
      }
      const layout = buildPushTx(keeper, pending, nowSlot, blockhash);
      // INV-045: a refused catch-up crank (in practice Custom(22): another crank of this market landed after our read, so a
      // surplus crank has nothing to do). Never a strike: re-read the asset once and re-plan, else defer this push.
      if (layout.lead > 1 && failingCatchupCrank(simErr, layout.lead - 1)) {
        const item = pending.find((p) => p.catchup !== undefined)!;
        // Round 2: InvalidInstructionData at a catch-up crank = a wrapper without the catch-up flag, i.e. without INV-045 (the
        // live pre-INV-045 one). Its push needs no catch-up there: send it alone on a validated clean preflight.
        if (invalidInstructionDataAt(simErr, 1, layout.lead - 1)) {
          noteCatchupUnsupported();
          const { catchup: _c, commit: _m, ...rest } = item;
          // The commit crank it would have had without the catch-up (flag on, anchor, no cooldown) stays.
          const commit = commitPortfolioFor(item.marketAddress, item.assetIndex) ?? undefined;
          const alone: AuthMarkPushItem = {
            ...rest,
            ...(commit ? { commit } : {}),
            inv045Risk: { kind: "defer", reason: "catchup-unsupported", detail: "the wrapper refused the catch-up crank flag (no INV-045)" },
          };
          pending = pending.map((p) => (p === item ? alone : p));
          continue;
        }
        if (!catchupReplanned) {
          catchupReplanned = true;
          inv045Stats.catchupReplanned++;
          const next = await refreshSequences([item]);
          const fresh = next?.[0];
          const plan = fresh ? planInv045Catchup(fresh, fresh.inv045, fresh.markE6, bankSlot(), slack) : null;
          if (fresh && plan && plan.kind !== "defer") {
            console.warn(
              `[push][INV-045] ${item.marketAddress.slice(0, 8)}… catch-up crank refused in preflight (${JSON.stringify(simErr).slice(0, 60)}) — ` +
                `re-read: ${plan.kind === "catchup" ? `${plan.catchup.cranks} crank(s)` : "no catch-up needed now"}`,
            );
            const { catchup: _old, ...rest } = fresh;
            pending = pending.map((p) => (p === item ? (plan.kind === "catchup" ? { ...rest, catchup: plan.catchup, commit: rest.commit ?? plan.catchup.anchor } : rest) : p));
            continue;
          }
        }
        deferNow(item, `catch-up crank refused in preflight (${JSON.stringify(simErr).slice(0, 60)})`);
        pending = pending.filter((p) => p !== item);
        continue;
      }
      // J12: a refused COMMIT crank never costs the push: drop that crank, cool the market down, re-preflight.
      const badCommit = failingCommitCrank(simErr, pending.length, layout.crankMarkets, layout.lead);
      if (badCommit !== null) {
        if (instructionErrorCode(simErr) === COMMIT_CRANK_NON_PROGRESS) noteCommitCrankNonProgress();
        else {
          // Round 3: first re-simulate on a later slot (one target change per market per slot, see commit-crank.ts).
          if (!sameSlotRetried) {
            sameSlotRetried = true;
            const refusedLogs = preflightLogs;
            if (await retryOnLaterSlot(pending, preflightSlot)) {
              await send(pending);
              return;
            }
            preflightLogs = refusedLogs;
          }
          noteCommitCrankRefused(badCommit, simErr, Date.now(), preflightLogs);
          commitDropped.add(badCommit);
        }
        pending = pending.map((p) => (p.marketAddress === badCommit ? { ...p, commit: undefined } : p));
        continue;
      }
      const failing = parseFailingPush(simErr, pending.length, layout.lead);
      if (failing === null) {
        if (pending.length === 1) {
          strike(pending[0], simErr);
          return;
        }
        console.warn(
          `[push] chunk of ${pending.length} reverted in preflight (${JSON.stringify(simErr).slice(0, 80)}) ` +
            `— retrying individually to isolate the bad market`,
        );
        for (const single0 of pending) {
          let single = single0;
          let singleErr = await preflight([single]);
          // J12: the single-push fallback must not strike a market for its COMMIT crank: drop the crank and retry once.
          if (singleErr && single.commit && failingCommitCrank(singleErr, 1, [single.marketAddress]) !== null) {
            if (instructionErrorCode(singleErr) === COMMIT_CRANK_NON_PROGRESS) noteCommitCrankNonProgress();
            else {
              noteCommitCrankRefused(single.marketAddress, singleErr, Date.now(), preflightLogs);
              commitDropped.add(single.marketAddress);
            }
            single = { ...single, commit: undefined };
            singleErr = await preflight([single]);
          }
          if (singleErr) strike(single, singleErr);
          else await send(withoutUnvalidatedCommits([single]));
        }
        return;
      }
      const culprit = pending[failing.position];
      // Custom(19) EngineStale at a push is EITHER the observation-sequence race (below, unchanged) OR the INV-045 catch-up rule.
      // Classified on a fresh read of the asset (the same read that refreshes the nonces): a changed mark on an exposed asset
      // more than one window behind at the bank's slot, after this tx's own catch-up cranks, is INV-045. That push is retried
      // ALONE with catch-up cranks before it (or deferred), never counted as a sequence race or a strike.
      if (failing.custom === ENGINE_STALE_CUSTOM && (!refreshed || (!inv045Retried && culprit.inv045 !== undefined))) {
        const next = await refreshSequences(pending);
        if (next) {
          const c = next[failing.position];
          const bank = bankSlot();
          if (c.inv045 && inv045RefusesAfterCranks(c.inv045, c.markE6, bank, c.catchup?.cranks ?? 0)) {
            const rest = next.filter((_, i) => i !== failing.position);
            if (inv045Retried) {
              deferNow(c, `refused Custom(19) again after ${c.catchup?.cranks ?? 0} catch-up crank(s) at slot ${bank}`);
              pending = rest;
              continue;
            }
            inv045Retried = true;
            inv045Stats.preflightReclassified++;
            const plan = planInv045Catchup(c, c.inv045, c.markE6, bank, slack);
            console.warn(
              `[push][INV-045] ${c.marketAddress.slice(0, 8)}… Custom(19) is the INV-045 catch-up rule (${bank - c.inv045.slotLast} slots behind, ` +
                `window ${c.inv045.maxAccrualDtSlots}, changed mark on an exposed asset), not a sequence race — ` +
                (plan.kind === "catchup" ? `retrying alone with ${plan.catchup.cranks} catch-up crank(s) first` : `deferred (${plan.kind === "defer" ? plan.reason : "none"})`),
            );
            if (plan.kind === "catchup") {
              const { inv045Risk: _risk, ...cc } = c;
              const retry = { ...cc, catchup: plan.catchup, commit: cc.commit ?? plan.catchup.anchor };
              if (pending.length === 1) {
                pending = [retry];
                continue;
              }
              extraChunks.push([retry]);
            } else if (plan.kind === "defer") {
              noteInv045Deferred(c.marketAddress, plan);
              inv045Deferred.push(c.marketAddress);
            } else {
              deferNow(c, `refused Custom(19) at slot ${bank} but the fresh read plans no catch-up`);
            }
            pending = rest;
            continue;
          }
          if (!refreshed) {
            refreshed = true;
            console.warn(
              `[push] ${culprit.marketAddress.slice(0, 8)}… observation_sequence stale (Custom(19)) — ` +
                `re-read nonces, retrying the chunk of ${pending.length}`,
            );
            pending = next;
            continue;
          }
        } else if (!refreshed) {
          refreshed = true;
        }
      }
      // D8a: the wrapper refused the HELD byte (InvalidInstructionData at this HELD push): not a bad market. Re-send THIS push
      // unheld in the same cycle (the mark still steps; opens re-armed for 150 slots), critical alert, no strike. HELD is tried
      // again on the next clamp edge. A thrown / transport simulate error never reaches here (preflight returns null for it).
      if (culprit.held === true && isHeldRefusal(simErr, failing.position + layout.lead)) {
        noteHeldRefused(culprit.marketAddress, simErr, Date.now(), false);
        pending = pending.map((p, i) => (i === failing.position ? { ...p, held: false } : p));
        continue;
      }
      // Round 2: 129 on a mode-2 push = the pin no longer matches the chain. That is not a bad market: fall back to the
      // attested path (mode 1 if the cycle has a depth, else 35 B) for THIS cycle, log once, no strike, and let the
      // caller re-read the pin next cycle.
      if (failing.custom === WRAPPER_ERR_DEPTH_SOURCE_INVALID && culprit.dex) {
        dexRefusedMarkets.push(culprit.marketAddress);
        if (!dexRefusalLogged.has(culprit.marketAddress)) {
          dexRefusalLogged.add(culprit.marketAddress);
          console.warn(
            `[push] ${culprit.marketAddress.slice(0, 8)}… mode-2 depth refused (Custom(129) DepthSourceInvalid) — ` +
              `falling back to the attested path this cycle; the depth source is re-read next cycle`,
          );
        }
        pending = pending.map((p, i) => (i === failing.position ? { ...p, dex: undefined } : p));
        continue;
      }
      // Round 3 (council inv045-r2c finding 1): a Custom(19) at a push the INV-045 rule can explain at the bank slot (a changed
      // mark on an exposed asset more than one window behind as read, before any catch-up crank) is never a strike, even when
      // the model said the cranks would cover it: defer it (the next cycle re-reads and re-plans).
      if (failing.custom === ENGINE_STALE_CUSTOM && culprit.inv045 && inv045Eligible(culprit.inv045, culprit.markE6, bankSlot())) {
        deferNow(culprit, `refused Custom(19) at slot ${bankSlot()} after ${culprit.catchup?.cranks ?? 0} catch-up crank(s): the INV-045 rule, not a strike`);
        pending = pending.filter((_, i) => i !== failing.position);
        continue;
      }
      strike(culprit, simErr);
      pending = pending.filter((_, i) => i !== failing.position);
      if (pending.length > 0) {
        console.warn(
          `[push] ${culprit.marketAddress.slice(0, 8)}… reverted in preflight ` +
            `(${JSON.stringify(simErr).slice(0, 80)}) — excluded; re-sending the other ${pending.length}`,
        );
      }
    }
  };

  for (const chunk of chunks) {
    await pushChunk(chunk);
  }
  // INV-045: pushes split off a batch by a reclassified Custom(19), each alone with its catch-up cranks (never re-split).
  while (extraChunks.length > 0) await pushChunk(extraChunks.shift()!);

  if (errors.length > 0) {
    console.error(`[push] ${errors.length} push(es) failed — ${errors.join(" | ")}`);
  }

  const pushedSet = new Set(pushedMarkets);
  return {
    pushed: pushedMarkets.length > 0,
    signature: firstSig,
    count: pushedMarkets.length,
    pushedMarkets,
    pushedKeys,
    inactiveKeys,
    // Everything asked for that did NOT go out — quarantined or reverting. The
    // caller must not stamp these as freshly pushed (that was the /health lie).
    skippedMarkets: pushes.map((p) => p.marketAddress).filter((m) => !pushedSet.has(m) && !terminal.has(m)),
    terminalMarkets,
    dexPushedMarkets,
    dexRefusedMarkets,
    ...(inv045Deferred.length > 0 ? { inv045DeferredMarkets: inv045Deferred } : {}),
  };
}
