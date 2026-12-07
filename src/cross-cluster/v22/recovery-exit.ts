/**
 * cross-cluster/v22/recovery-exit.ts   (KEEPER_V22_RECOVERY_EXIT, default OFF, its own flag)
 *
 * Exits for the legs of a RECOVERY asset (asset lifecycle 5) on a Live v2.2 market.
 *
 * Why this exists (fffu finding, 2026-12-07). Nothing in the keeper cranked a Recovery asset's portfolios:
 *   - the v2.2 round (loop.ts `runRoundFor`) declines any market whose refresh asset is not Active/DrainOnly;
 *   - the legacy recovery-cranker is the LP-accrual crank only (one portfolio, the LP);
 *   - nothing sent tag 64 `ForceCloseAbandonedAsset` or tag 130 `CloseRecoveryLegAtMark` at all.
 * So after a force-shutdown the legs sat until their owners acted, and a deficit left on a retained zero-basis
 * obligation by a tag-130 close waited forever: a refresh alone never clears it, only the permissionless auto-crank
 * (tag 5) does (engine dcccrypto/percolator#420 `k3_retained_obligation_deficit_cleared_by_auto_crank_not_by_refresh`).
 *
 * Plan per Recovery asset, once per turn (the PROGRAM still decides: every send is simulated first, a refusal costs nothing):
 *   0. wait until `last_good_oracle_slot + force_close_delay_slots` (tag 64's gate, wrapper
 *      `handle_force_close_abandoned_asset`); `last_good_oracle_slot == 0` or `force_close_delay_slots == 0` = no exit.
 *   1. both sides still hold live legs (nonzero basis): tag 64, one long + one short per call, at the frozen mark
 *      (the engine sizes the close; `close_q` is a budget, we pass the larger raw basis). Vault LP last.
 *   2. only one side has live legs: tag 130, one leg per call, once `last_good_oracle_slot + max(delay, 10)` (Toly's
 *      MIN_EXIT_WINDOW_SLOTS, wrapper `handle_close_recovery_leg_at_mark`) has passed. EVERY tag 130 is followed by a
 *      tag-5 auto-crank of the same portfolio: the close may retain the leg as a zero-basis obligation carrying the
 *      account's deficit, and only the auto-crank resolves it.
 *   3. tag-5 auto-crank (no observations) of every portfolio that holds a retained zero-basis obligation leg.
 *   4. tag 45 FinalizeResetSide on each ResetPending side (the program refuses Stale while anything is still open).
 *      A crank-then-finalize order needs one more crank; the next turn does it (the obligation is still visible).
 *
 * Offsets: lifecycle / side mode come from the detected layout row; `force_close_delay_slots` is wrapper config +144
 * (absolute 160) and `last_good_oracle_slot` is AssetOracleProfileV16 +216 at the asset's wrapper slot (both the SDK's
 * own parsers, `parseWrapperConfigV17` / `parseAssetOracleProfileV17`, checked against prog 9c19be41
 * `WrapperConfigV16` / `AssetOracleProfileV16`). They are a SCHEDULING hint only: a wrong read makes the keeper try
 * early (simulation refuses LockActive 21, nothing sent) or late, never send something the program would not accept.
 */
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Connection } from "@solana/web3.js";
import { parsePortfolioV17 } from "@percolatorct/sdk";
import { fetchMarketPortfolios } from "../recovery-cranker.ts";
import { engineSlotBase, wrapperSlotBase } from "../market-layout.ts";
import { buildRefreshCrankIx } from "../positioned-refresh.ts";
import { buildFinalizeResetSideIx } from "../liveness-repair.ts";
import { simulateAndSend } from "./exec.ts";
import type { ExecContext, ExecOutcome } from "./exec.ts";
import type { V22MarketCtx } from "./market.ts";

export const ASSET_LIFECYCLE_RECOVERY = 5;
export const SIDE_MODE_RESET_PENDING = 2;
/** Toly's MIN_EXIT_WINDOW_SLOTS (wrapper `constants::MIN_EXIT_WINDOW_SLOTS`): tag 130's window floor. */
export const MIN_EXIT_WINDOW_SLOTS = 10n;
export const TAG_FORCE_CLOSE_ABANDONED = 64;
export const TAG_CLOSE_RECOVERY_LEG_AT_MARK = 130;
/** Wrapper config at +16; `force_close_delay_slots` at config +144. */
export const CFG_FORCE_CLOSE_DELAY_SLOTS_OFF = 16 + 144;
/** AssetOracleProfileV16 `last_good_oracle_slot`, relative to the asset's wrapper slot. */
export const PROFILE_LAST_GOOD_ORACLE_SLOT_OFF = 216;
export const RECOVERY_CLOSE_UNITS = 600_000;
export const RECOVERY_CRANK_UNITS = 600_000;
export const RECOVERY_FINALIZE_UNITS = 60_000;
/** After a turn that sent nothing useful (refusal / nothing to do), leave the asset alone this long. */
export const RECOVERY_RETRY_SLOTS = 150n;

const u64 = (d: Uint8Array, off: number): bigint => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readBigUInt64LE(off);
const abs = (v: bigint): bigint => (v < 0n ? -v : v);

// ── instruction encoders (prog 9c19be41 `Instruction::decode`) ──────────────────────────────────────────────────

/** Tag 64: [64, asset u16, now_slot u64, close_q u128] (27 B); accounts [cranker s, market w, a w, b w]. */
export function buildForceCloseAbandonedIx(programId: PublicKey, p: { cranker: PublicKey; market: PublicKey; a: PublicKey; b: PublicKey }, assetIndex: number, nowSlot: bigint, closeQ: bigint): TransactionInstruction {
  const data = Buffer.alloc(27);
  data[0] = TAG_FORCE_CLOSE_ABANDONED;
  data.writeUInt16LE(assetIndex, 1);
  data.writeBigUInt64LE(nowSlot, 3);
  data.writeBigUInt64LE(closeQ & 0xffff_ffff_ffff_ffffn, 11);
  data.writeBigUInt64LE(closeQ >> 64n, 19);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: p.cranker, isSigner: true, isWritable: false },
      { pubkey: p.market, isSigner: false, isWritable: true },
      { pubkey: p.a, isSigner: false, isWritable: true },
      { pubkey: p.b, isSigner: false, isWritable: true },
    ],
    data,
  });
}

/** Tag 130: [130, asset u16, now_slot u64] (11 B); accounts [cranker s, market w, portfolio w]. */
export function buildCloseRecoveryLegAtMarkIx(programId: PublicKey, p: { cranker: PublicKey; market: PublicKey; portfolio: PublicKey }, assetIndex: number, nowSlot: bigint): TransactionInstruction {
  const data = Buffer.alloc(11);
  data[0] = TAG_CLOSE_RECOVERY_LEG_AT_MARK;
  data.writeUInt16LE(assetIndex, 1);
  data.writeBigUInt64LE(nowSlot, 3);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: p.cranker, isSigner: true, isWritable: false },
      { pubkey: p.market, isSigner: false, isWritable: true },
      { pubkey: p.portfolio, isSigner: false, isWritable: true },
    ],
    data,
  });
}

// ── pure decode / plan ─────────────────────────────────────────────────────────────────────────────────────────

export interface RecoveryLeg {
  pubkey: PublicKey;
  side: 0 | 1;
  /** |raw basis| of the leg on this asset. */
  basis: bigint;
  isLp: boolean;
}

/** Live legs (nonzero basis) and retained zero-basis obligation legs on `assetIndex`. Pure. */
export function recoveryLegs(
  accounts: ReadonlyArray<{ pubkey: PublicKey; data: Uint8Array }>,
  assetIndex: number,
  portfolioLen: number,
  lp: PublicKey | null,
): { live: RecoveryLeg[]; obligations: PublicKey[] } {
  const live: RecoveryLeg[] = [];
  const obligations: PublicKey[] = [];
  for (const { pubkey, data } of accounts) {
    if (data.length !== portfolioLen) continue;
    let p;
    try {
      p = parsePortfolioV17(data);
    } catch {
      continue;
    }
    let obligation = false;
    for (const leg of p.legs) {
      if (!leg.active || leg.assetIndex !== assetIndex) continue;
      if (leg.basisPosQ === 0n) obligation = true;
      else live.push({ pubkey, side: leg.side === 0 ? 0 : 1, basis: abs(leg.basisPosQ), isLp: lp !== null && pubkey.equals(lp) });
    }
    if (obligation) obligations.push(pubkey);
  }
  return { live, obligations };
}

export interface RecoveryView {
  nowSlot: bigint;
  lastGoodOracleSlot: bigint;
  forceCloseDelaySlots: bigint;
  live: ReadonlyArray<RecoveryLeg>;
  obligations: ReadonlyArray<PublicKey>;
  resetPendingSides: ReadonlyArray<0 | 1>;
}

export type RecoveryStep =
  | { kind: "pair-64"; a: RecoveryLeg; b: RecoveryLeg; closeQ: bigint }
  | { kind: "single-130"; leg: RecoveryLeg }
  /** `after130`: the crank that resolves what the preceding tag 130 on this portfolio may have retained. */
  | { kind: "crank-5"; portfolio: PublicKey; after130: boolean }
  | { kind: "finalize-45"; side: 0 | 1 };

export type RecoveryPlan =
  | { kind: "skip"; reason: string }
  | { kind: "wait"; eligibleAtSlot: bigint }
  | { kind: "steps"; steps: RecoveryStep[]; /** set when tag 130 is not open yet: come back then. */ singleEligibleAtSlot: bigint | null };

/** Users first, the vault LP last, then by key (deterministic). */
const byLpLastThenKey = (x: RecoveryLeg, y: RecoveryLeg): number =>
  x.isLp !== y.isLp ? (x.isLp ? 1 : -1) : x.pubkey.toBase58() < y.pubkey.toBase58() ? -1 : x.pubkey.toBase58() > y.pubkey.toBase58() ? 1 : 0;

/** The turn's plan for one Recovery asset. Pure. */
export function planRecoveryExit(v: RecoveryView, maxCloses = 3): RecoveryPlan {
  if (v.lastGoodOracleSlot === 0n) return { kind: "skip", reason: "last_good_oracle_slot is 0 (no exit window)" };
  if (v.forceCloseDelaySlots === 0n) return { kind: "skip", reason: "force_close_delay_slots is 0 (exits disabled)" };
  const pairAt = v.lastGoodOracleSlot + v.forceCloseDelaySlots;
  if (v.nowSlot < pairAt) return { kind: "wait", eligibleAtSlot: pairAt };
  const singleAt = v.lastGoodOracleSlot + (v.forceCloseDelaySlots > MIN_EXIT_WINDOW_SLOTS ? v.forceCloseDelaySlots : MIN_EXIT_WINDOW_SLOTS);

  const steps: RecoveryStep[] = [];
  const longs = v.live.filter((l) => l.side === 0).sort(byLpLastThenKey);
  const shorts = v.live.filter((l) => l.side === 1).sort(byLpLastThenKey);
  let singleEligibleAtSlot: bigint | null = null;
  if (longs.length > 0 && shorts.length > 0) {
    // 1. prefer the pair close while both sides hold live legs
    for (let i = 0; i < Math.min(longs.length, shorts.length, maxCloses); i++) {
      const [a, b] = [longs[i], shorts[i]];
      if (a.pubkey.equals(b.pubkey)) continue; // tag 64 refuses a == b
      steps.push({ kind: "pair-64", a, b, closeQ: a.basis > b.basis ? a.basis : b.basis });
    }
  } else if (longs.length + shorts.length > 0) {
    // 2. the one-sided residue: tag 130, each followed by the auto-crank of the same portfolio
    if (v.nowSlot < singleAt) singleEligibleAtSlot = singleAt;
    else
      for (const leg of [...longs, ...shorts].slice(0, maxCloses)) {
        steps.push({ kind: "single-130", leg });
        steps.push({ kind: "crank-5", portfolio: leg.pubkey, after130: true });
      }
  }
  // 3. retained zero-basis obligations already on chain
  const cranked = new Set(steps.filter((s) => s.kind === "crank-5").map((s) => (s as { portfolio: PublicKey }).portfolio.toBase58()));
  for (const p of [...v.obligations].sort((x, y) => (x.toBase58() < y.toBase58() ? -1 : 1))) {
    if (cranked.has(p.toBase58())) continue;
    cranked.add(p.toBase58());
    steps.push({ kind: "crank-5", portfolio: p, after130: false });
  }
  // 4. finalize the ResetPending sides last
  for (const side of v.resetPendingSides) steps.push({ kind: "finalize-45", side });
  return { kind: "steps", steps, singleEligibleAtSlot };
}

/** The exit window of `assetIndex` from the market bytes (scheduling hint; see the module doc). Pure. */
export function recoveryWindowOf(ctx: Pick<V22MarketCtx, "data" | "layout">, assetIndex: number): { lastGoodOracleSlot: bigint; forceCloseDelaySlots: bigint } {
  return {
    lastGoodOracleSlot: u64(ctx.data, wrapperSlotBase(ctx.layout, assetIndex) + PROFILE_LAST_GOOD_ORACLE_SLOT_OFF),
    forceCloseDelaySlots: u64(ctx.data, CFG_FORCE_CLOSE_DELAY_SLOTS_OFF),
  };
}

// ── one turn ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface RecoveryExitState {
  /** `market|asset` -> slot before which the asset is not looked at again. */
  nextSlot: Map<string, bigint>;
}
export const freshRecoveryExitState = (): RecoveryExitState => ({ nextSlot: new Map() });

export interface RecoveryExitResult {
  assetIndex: number;
  action:
    | { kind: "waiting"; eligibleAtSlot: bigint }
    | { kind: "skipped"; reason: string }
    | { kind: "ran"; sent: Array<{ step: RecoveryStep["kind"]; outcome: ExecOutcome["kind"] }> };
}

export interface RecoveryExitDeps {
  exec: ExecContext;
  fetchPortfolios?: (market: PublicKey, portfolioLen: number) => Promise<Array<{ pubkey: PublicKey; data: Uint8Array }>>;
  send?: typeof simulateAndSend;
  maxClosesPerTurn?: number;
  log?: (s: string) => void;
}

function defaultFetch(conn: Connection) {
  return async (market: PublicKey, len: number) =>
    (await fetchMarketPortfolios(conn, market, len)).map((a) => ({ pubkey: a.pubkey, data: new Uint8Array(a.account.data) }));
}

const okOutcome = (o: ExecOutcome): boolean => (o.kind === "sent" && o.landed === "landed") || o.kind === "dry-run";

/**
 * One turn over every Recovery asset of a Live v2.2 market. Never throws. Each step is its own transaction
 * (simulated first by simulateAndSend). A refused close stops further closes this turn; a post-130 crank is sent only
 * when its tag 130 went through (else there is nothing new to resolve); standing obligations and finalizes still run.
 */
export async function recoveryExitOnce(ctx: V22MarketCtx, st: RecoveryExitState, d: RecoveryExitDeps): Promise<RecoveryExitResult[]> {
  const out: RecoveryExitResult[] = [];
  const log = d.log ?? d.exec.log ?? ((s: string) => console.log(s));
  const send = d.send ?? simulateAndSend;
  const nowSlot = BigInt(ctx.readSlot);
  const keeper = d.exec.keeper.publicKey;
  let cache: Array<{ pubkey: PublicKey; data: Uint8Array }> | null = null;
  for (let assetIndex = 0; assetIndex < ctx.slots; assetIndex++) {
    const k = `${ctx.marketAddress}|${assetIndex}`;
    try {
      const e = engineSlotBase(ctx.layout, assetIndex);
      if (ctx.data.length <= e + ctx.layout.asset.modeShort) continue;
      if (ctx.data[e + ctx.layout.asset.lifecycle] !== ASSET_LIFECYCLE_RECOVERY) {
        st.nextSlot.delete(k);
        continue;
      }
      if ((st.nextSlot.get(k) ?? 0n) > nowSlot) continue;
      const win = recoveryWindowOf(ctx, assetIndex);
      // decide on the window before any RPC
      const pre = planRecoveryExit({ nowSlot, ...win, live: [], obligations: [], resetPendingSides: [] });
      if (pre.kind === "skip") {
        st.nextSlot.set(k, nowSlot + RECOVERY_RETRY_SLOTS);
        out.push({ assetIndex, action: { kind: "skipped", reason: pre.reason } });
        continue;
      }
      if (pre.kind === "wait") {
        st.nextSlot.set(k, pre.eligibleAtSlot);
        out.push({ assetIndex, action: { kind: "waiting", eligibleAtSlot: pre.eligibleAtSlot } });
        continue;
      }
      cache ??= await (d.fetchPortfolios ?? defaultFetch(d.exec.conn as unknown as Connection))(ctx.market, ctx.layout.portfolioAccountLen);
      const legs = recoveryLegs(cache, assetIndex, ctx.layout.portfolioAccountLen, ctx.lpPortfolio);
      const resetPendingSides = ([0, 1] as const).filter((s) => ctx.data[e + (s === 0 ? ctx.layout.asset.modeLong : ctx.layout.asset.modeShort)] === SIDE_MODE_RESET_PENDING);
      const plan = planRecoveryExit({ nowSlot, ...win, ...legs, resetPendingSides }, d.maxClosesPerTurn ?? 3);
      if (plan.kind !== "steps") continue; // unreachable: the window was checked above
      if (plan.steps.length === 0) {
        const next = plan.singleEligibleAtSlot ?? nowSlot + RECOVERY_RETRY_SLOTS;
        st.nextSlot.set(k, next);
        out.push(plan.singleEligibleAtSlot !== null ? { assetIndex, action: { kind: "waiting", eligibleAtSlot: next } } : { assetIndex, action: { kind: "skipped", reason: "nothing open on the asset" } });
        continue;
      }
      const sent: Array<{ step: RecoveryStep["kind"]; outcome: ExecOutcome["kind"] }> = [];
      let closesRefused = false;
      let last130Ok = false;
      for (const s of plan.steps) {
        if ((s.kind === "pair-64" || s.kind === "single-130") && closesRefused) continue;
        if (s.kind === "crank-5" && s.after130 && !last130Ok) continue;
        let ix: TransactionInstruction;
        let units: number;
        let label: string;
        if (s.kind === "pair-64") {
          ix = buildForceCloseAbandonedIx(ctx.programId, { cranker: keeper, market: ctx.market, a: s.a.pubkey, b: s.b.pubkey }, assetIndex, nowSlot, s.closeQ);
          [units, label] = [RECOVERY_CLOSE_UNITS, `pair-close a${assetIndex} ${s.a.pubkey.toBase58().slice(0, 6)}/${s.b.pubkey.toBase58().slice(0, 6)}`];
        } else if (s.kind === "single-130") {
          ix = buildCloseRecoveryLegAtMarkIx(ctx.programId, { cranker: keeper, market: ctx.market, portfolio: s.leg.pubkey }, assetIndex, nowSlot);
          [units, label] = [RECOVERY_CLOSE_UNITS, `leg-close a${assetIndex} ${s.leg.pubkey.toBase58().slice(0, 6)}${s.leg.isLp ? " (vault LP)" : ""}`];
        } else if (s.kind === "crank-5") {
          ix = buildRefreshCrankIx(keeper, ctx.market, s.portfolio);
          ix.programId = ctx.programId;
          [units, label] = [RECOVERY_CRANK_UNITS, `obligation crank a${assetIndex} ${s.portfolio.toBase58().slice(0, 6)}${s.after130 ? " (post-130)" : ""}`];
        } else {
          ix = buildFinalizeResetSideIx(ctx.market, assetIndex, s.side);
          ix.programId = ctx.programId;
          [units, label] = [RECOVERY_FINALIZE_UNITS, `finalize a${assetIndex} ${s.side === 0 ? "long" : "short"}`];
        }
        const outcome = await send(d.exec, [ix], { job: "recovery-exit", label: `${ctx.label} ${label}`, units });
        sent.push({ step: s.kind, outcome: outcome.kind });
        if (s.kind === "pair-64" || s.kind === "single-130") {
          const ok = okOutcome(outcome);
          if (!ok) closesRefused = true;
          if (s.kind === "single-130") last130Ok = ok;
        }
      }
      log(`[v22][recovery-exit] ${ctx.label} asset ${assetIndex}: ${sent.map((x) => `${x.step}:${x.outcome}`).join(" ")}`);
      // progress: look again next slot; a turn where every step was refused backs off
      st.nextSlot.set(k, sent.some((x) => x.outcome === "sent" || x.outcome === "dry-run") ? nowSlot + 1n : plan.singleEligibleAtSlot ?? nowSlot + RECOVERY_RETRY_SLOTS);
      out.push({ assetIndex, action: { kind: "ran", sent } });
    } catch (err) {
      st.nextSlot.set(k, nowSlot + RECOVERY_RETRY_SLOTS);
      out.push({ assetIndex, action: { kind: "skipped", reason: (err instanceof Error ? err.message : String(err)).slice(0, 120) } });
    }
  }
  return out;
}
