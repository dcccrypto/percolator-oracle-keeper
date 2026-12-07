/**
 * v22/recovery-exit.ts: Recovery-asset exits (KEEPER_V22_RECOVERY_EXIT, fffu 2026-12-07).
 * Pure planner: window gates (tag 64 at lastGood + delay, tag 130 at lastGood + max(delay, 10)), pair-before-single, EVERY
 * tag 130 followed by a tag-5 crank of the same portfolio, standing obligations cranked, ResetPending sides finalized
 * last. Then the turn against the shared fake connection (exact tags / accounts / bytes), and the loop wiring (flag OFF =
 * nothing simulated or sent).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { WRAPPER_PROGRAM_ID } from "../../program-ids.ts";
import { V22Loop } from "./loop.ts";
import { engineSlotBase, wrapperSlotBase } from "../market-layout.ts";
import { v22FlagsFromEnv } from "./flags.ts";
import {
  CFG_FORCE_CLOSE_DELAY_SLOTS_OFF,
  PROFILE_LAST_GOOD_ORACLE_SLOT_OFF,
  RECOVERY_RETRY_SLOTS,
  buildCloseRecoveryLegAtMarkIx,
  buildForceCloseAbandonedIx,
  freshRecoveryExitState,
  planRecoveryExit,
  recoveryExitOnce,
  recoveryLegs,
  recoveryWindowOf,
} from "./recovery-exit.ts";
import type { RecoveryLeg, RecoveryStep } from "./recovery-exit.ts";
import { customAt, execCtx, fakeExecConn, fakeLoopConn, key, portfolioBytes, registryBytes, v22Ctx, vaultLpStateBytes, LAYOUT_V22 } from "./test-helpers.ts";

const LAST_GOOD = 600_000n;
const DELAY = 216_000n;
const OPEN = LAST_GOOD + DELAY; // both tag 64 and tag 130 are open (delay >= 10)

function recoveryCtx(o: { slot?: bigint; lastGood?: bigint; delay?: bigint; modeLong?: number; modeShort?: number; lifecycle?: number } = {}) {
  const ctx = v22Ctx({ currentSlot: o.slot ?? OPEN, lifecycle: o.lifecycle ?? 5 });
  const b = Buffer.from(ctx.data.buffer, ctx.data.byteOffset, ctx.data.byteLength);
  b.writeBigUInt64LE(o.delay ?? DELAY, CFG_FORCE_CLOSE_DELAY_SLOTS_OFF);
  b.writeBigUInt64LE(o.lastGood ?? LAST_GOOD, wrapperSlotBase(ctx.layout, 0) + PROFILE_LAST_GOOD_ORACLE_SLOT_OFF);
  const e = engineSlotBase(ctx.layout, 0);
  b[e + ctx.layout.asset.modeLong] = o.modeLong ?? 0;
  b[e + ctx.layout.asset.modeShort] = o.modeShort ?? 0;
  return ctx;
}

const LP = key(901);
const L1 = key(11);
const L2 = key(12);
const S1 = key(21);
const OBL = key(31);
const pfLong = (pk: PublicKey, basis = 100n) => ({ pubkey: pk, data: portfolioBytes({ owner: key(1), legs: [{ side: 0, basis }] }) });
const pfShort = (pk: PublicKey, basis = 100n) => ({ pubkey: pk, data: portfolioBytes({ owner: key(2), legs: [{ side: 1, basis: -basis }] }) });
const pfObligation = (pk: PublicKey) => ({ pubkey: pk, data: portfolioBytes({ owner: key(3), pnl: -5_000n, legs: [{ side: 0, basis: 0n }] }) });

const leg = (pubkey: PublicKey, side: 0 | 1, basis = 100n, isLp = false): RecoveryLeg => ({ pubkey, side, basis, isLp });
const kinds = (s: RecoveryStep[]) => s.map((x) => (x.kind === "crank-5" ? `5:${x.portfolio.toBase58().slice(0, 4)}${x.after130 ? "+" : ""}` : x.kind));
const view = (o: Partial<Parameters<typeof planRecoveryExit>[0]> = {}) => ({ nowSlot: OPEN, lastGoodOracleSlot: LAST_GOOD, forceCloseDelaySlots: DELAY, live: [], obligations: [], resetPendingSides: [], ...o });

describe("encoders (prog 9c19be41 Instruction::decode)", () => {
  it("tag 130: 11 B [130, asset u16, now_slot u64]; [cranker s, market w, portfolio w]", () => {
    const ix = buildCloseRecoveryLegAtMarkIx(WRAPPER_PROGRAM_ID, { cranker: key(1), market: key(2), portfolio: key(3) }, 2, 0x0102030405060708n);
    assert.deepEqual([...ix.data], [130, 2, 0, 8, 7, 6, 5, 4, 3, 2, 1]);
    assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), [[true, false], [false, true], [false, true]]);
  });
  it("tag 64: 27 B [64, asset u16, now_slot u64, close_q u128]; [cranker s, market w, a w, b w]", () => {
    const ix = buildForceCloseAbandonedIx(WRAPPER_PROGRAM_ID, { cranker: key(1), market: key(2), a: key(3), b: key(4) }, 1, 9n, (1n << 64n) + 5n);
    assert.equal(ix.data.length, 27);
    assert.equal(ix.data[0], 64);
    assert.equal(ix.data.readUInt16LE(1), 1);
    assert.equal(ix.data.readBigUInt64LE(3), 9n);
    assert.equal(ix.data.readBigUInt64LE(11), 5n);
    assert.equal(ix.data.readBigUInt64LE(19), 1n);
    assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), [[true, false], [false, true], [false, true], [false, true]]);
  });
});

describe("recoveryLegs / recoveryWindowOf", () => {
  it("live legs carry |basis|; zero-basis active legs are obligations; other assets / lengths ignored", () => {
    const r = recoveryLegs([pfLong(L1), pfShort(S1, 40n), pfObligation(OBL), { pubkey: key(40), data: portfolioBytes({ owner: key(4), legs: [{ side: 0, basis: 7n, assetIndex: 1 }] }) }, { pubkey: key(41), data: new Uint8Array(9_563) }], 0, LAYOUT_V22.portfolio.accountLen, LP);
    assert.deepEqual(r.live.map((l) => [l.pubkey.toBase58(), l.side, l.basis]), [[L1.toBase58(), 0, 100n], [S1.toBase58(), 1, 40n]]);
    assert.deepEqual(r.obligations.map((p) => p.toBase58()), [OBL.toBase58()]);
  });
  it("reads force_close_delay_slots (config +144) and the asset's last_good_oracle_slot (profile +216)", () => {
    assert.deepEqual(recoveryWindowOf(recoveryCtx(), 0), { lastGoodOracleSlot: LAST_GOOD, forceCloseDelaySlots: DELAY });
  });
});

describe("planRecoveryExit", () => {
  it("no exit window: last_good 0 or delay 0 -> skip", () => {
    assert.equal(planRecoveryExit(view({ lastGoodOracleSlot: 0n })).kind, "skip");
    assert.equal(planRecoveryExit(view({ forceCloseDelaySlots: 0n })).kind, "skip");
  });
  it("before last_good + delay: wait until exactly then", () => {
    assert.deepEqual(planRecoveryExit(view({ nowSlot: OPEN - 1n, live: [leg(L1, 0)] })), { kind: "wait", eligibleAtSlot: OPEN });
  });
  it("both sides live: tag 64 pairs (larger raw basis as the budget, vault LP last), no tag 130", () => {
    const p = planRecoveryExit(view({ live: [leg(LP, 1, 300n, true), leg(L1, 0, 100n), leg(S1, 1, 40n), leg(L2, 0, 50n)] }));
    assert.equal(p.kind, "steps");
    if (p.kind !== "steps") return;
    assert.deepEqual(kinds(p.steps), ["pair-64", "pair-64"]);
    const pairs = p.steps.filter((s) => s.kind === "pair-64") as Array<Extract<RecoveryStep, { kind: "pair-64" }>>;
    assert.ok(pairs[0].b.pubkey.equals(S1) && pairs[1].b.pubkey.equals(LP), "users first, the vault LP last");
    assert.equal(pairs[0].closeQ, 100n);
  });
  it("one-sided residue: EVERY tag 130 is immediately followed by the tag-5 crank of the SAME portfolio", () => {
    const p = planRecoveryExit(view({ live: [leg(L1, 0), leg(L2, 0)] }));
    assert.equal(p.kind, "steps");
    if (p.kind !== "steps") return;
    assert.deepEqual(p.steps.map((s) => s.kind), ["single-130", "crank-5", "single-130", "crank-5"]);
    for (let i = 0; i < p.steps.length; i += 2) {
      const [close, crank] = [p.steps[i], p.steps[i + 1]];
      assert.ok(close.kind === "single-130" && crank.kind === "crank-5" && crank.after130 && crank.portfolio.equals(close.leg.pubkey), "post-130 crank of the closed portfolio");
    }
  });
  it("tag 130 window is max(delay, 10): with delay 3 pairs are open at +3 but a single waits until +10", () => {
    const early = planRecoveryExit(view({ forceCloseDelaySlots: 3n, nowSlot: LAST_GOOD + 5n, live: [leg(L1, 0)], obligations: [OBL] }));
    assert.equal(early.kind, "steps");
    if (early.kind !== "steps") return;
    assert.equal(early.singleEligibleAtSlot, LAST_GOOD + 10n);
    assert.deepEqual(kinds(early.steps), [`5:${OBL.toBase58().slice(0, 4)}`], "standing obligations are still cranked");
    const pair = planRecoveryExit(view({ forceCloseDelaySlots: 3n, nowSlot: LAST_GOOD + 5n, live: [leg(L1, 0), leg(S1, 1)] }));
    assert.ok(pair.kind === "steps" && pair.steps[0].kind === "pair-64");
    const late = planRecoveryExit(view({ forceCloseDelaySlots: 3n, nowSlot: LAST_GOOD + 10n, live: [leg(L1, 0)] }));
    assert.ok(late.kind === "steps" && late.steps[0].kind === "single-130");
  });
  it("order: closes, post-130 cranks, standing obligations (deduplicated), then FinalizeResetSide", () => {
    const p = planRecoveryExit(view({ live: [leg(L1, 0)], obligations: [OBL, L1], resetPendingSides: [0, 1] }));
    assert.ok(p.kind === "steps");
    if (p.kind !== "steps") return;
    assert.deepEqual(kinds(p.steps), ["single-130", `5:${L1.toBase58().slice(0, 4)}+`, `5:${OBL.toBase58().slice(0, 4)}`, "finalize-45", "finalize-45"]);
  });
  it("caps closes per turn", () => {
    const p = planRecoveryExit(view({ live: [leg(L1, 0), leg(L2, 0), leg(key(13), 0)] }), 1);
    assert.ok(p.kind === "steps" && p.steps.filter((s) => s.kind === "single-130").length === 1);
  });
});

describe("recoveryExitOnce", () => {
  it("a non-Recovery asset: no read, no simulation, no send", async () => {
    const f = fakeExecConn();
    let reads = 0;
    const r = await recoveryExitOnce(recoveryCtx({ lifecycle: 2 }), freshRecoveryExitState(), { exec: execCtx(f.conn), fetchPortfolios: async () => (reads++, []) });
    assert.deepEqual(r, []);
    assert.equal(reads + f.sims.length + f.sent.length, 0);
  });

  it("inside the window: waits until last_good + delay without reading portfolios", async () => {
    const f = fakeExecConn();
    let reads = 0;
    const st = freshRecoveryExitState();
    const ctx = recoveryCtx({ slot: OPEN - 100n });
    const r = await recoveryExitOnce(ctx, st, { exec: execCtx(f.conn), fetchPortfolios: async () => (reads++, [pfLong(L1)]) });
    assert.deepEqual(r[0].action, { kind: "waiting", eligibleAtSlot: OPEN });
    assert.equal(reads + f.sims.length + f.sent.length, 0);
    assert.equal(st.nextSlot.get(`${ctx.marketAddress}|0`), OPEN);
  });

  it("one-sided residue: sends tag 130 then the tag-5 crank of the same portfolio, then tag 45 on the ResetPending side", async () => {
    const f = fakeExecConn();
    const ctx = recoveryCtx({ modeShort: 2 });
    const r = await recoveryExitOnce(ctx, freshRecoveryExitState(), { exec: execCtx(f.conn), fetchPortfolios: async () => [pfLong(L1)] });
    assert.equal(r[0].action.kind, "ran");
    assert.deepEqual(f.sent.map((s) => s.tags[0]), [130, 5, 45]);
    assert.equal(f.sent[0].keys[0][2], L1.toBase58(), "tag 130 [2] = the portfolio");
    assert.equal(f.sent[1].keys[0][2], L1.toBase58(), "post-130 crank of the SAME portfolio");
    assert.deepEqual([...f.sentData[0][0]], [130, 0, 0, ...Buffer.from(new BigUint64Array([OPEN]).buffer)]);
    assert.equal(f.sentData[1][0][0], 5);
    assert.equal(f.sentData[1][0][9], 0, "tag 5 with NO observations (the engine auto-crank)");
    assert.deepEqual([...f.sentData[2][0]], [45, 0, 0, 1]);
  });

  it("both sides live: tag 64 on the pair, no tag 130", async () => {
    const f = fakeExecConn();
    await recoveryExitOnce(recoveryCtx(), freshRecoveryExitState(), { exec: execCtx(f.conn), fetchPortfolios: async () => [pfLong(L1), pfShort(S1)] });
    assert.deepEqual(f.sent.map((s) => s.tags[0]), [64]);
    assert.deepEqual(f.sent[0].keys[0].slice(2), [L1.toBase58(), S1.toBase58()]);
  });

  it("a standing zero-basis obligation (no live legs left) is cranked with tag 5", async () => {
    const f = fakeExecConn();
    await recoveryExitOnce(recoveryCtx(), freshRecoveryExitState(), { exec: execCtx(f.conn), fetchPortfolios: async () => [pfObligation(OBL)] });
    assert.deepEqual(f.sent.map((s) => [s.tags[0], s.keys[0][2]]), [[5, OBL.toBase58()]]);
  });

  it("a refused tag 130 (21 LockActive): no post-130 crank, no further closes; the asset backs off", async () => {
    const f = fakeExecConn({ simErr: (d) => (d.tags[0] === 130 ? customAt(0, 21) : null) });
    const st = freshRecoveryExitState();
    const ctx = recoveryCtx();
    const r = await recoveryExitOnce(ctx, st, { exec: execCtx(f.conn), fetchPortfolios: async () => [pfLong(L1), pfLong(L2)] });
    assert.equal(f.sent.length, 0);
    assert.deepEqual(f.sims.map((s) => s.tags[0]), [130]);
    assert.ok(r[0].action.kind === "ran");
    assert.equal(st.nextSlot.get(`${ctx.marketAddress}|0`), OPEN + RECOVERY_RETRY_SLOTS);
  });

  it("dry-run: nothing reaches the chain", async () => {
    const f = fakeExecConn();
    await recoveryExitOnce(recoveryCtx(), freshRecoveryExitState(), { exec: execCtx(f.conn, true), fetchPortfolios: async () => [pfLong(L1)] });
    assert.equal(f.sent.length, 0);
    assert.deepEqual(f.sims.map((s) => s.tags[0]), [130, 5]);
  });
});

describe("KEEPER_V22_RECOVERY_EXIT", () => {
  it("is OFF by default, its own flag, strict", () => {
    assert.equal(v22FlagsFromEnv({ KEEPER_V22: "on" }).recoveryExit, false);
    assert.equal(v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_RECOVERY_EXIT: "on" }).recoveryExit, true);
    assert.throws(() => v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_RECOVERY_EXIT: "maybe" }));
  });
});

describe("V22Loop wiring", () => {
  async function tickWith(env: Record<string, string>) {
    const ctx = recoveryCtx();
    const f = fakeLoopConn({ readSlot: Number(OPEN), market: ctx.data, registry: registryBytes({ bound: true, ext: true, bond: false }), vaultLpState: vaultLpStateBytes(LP, 0n), portfolios: [pfLong(L1)] });
    const lines: string[] = [];
    const loop = new V22Loop({ conn: f.conn as never, keeper: Keypair.generate(), programId: WRAPPER_PROGRAM_ID, markets: () => [{ marketAddress: ctx.marketAddress, label: "REC/T" }], flags: v22FlagsFromEnv({ KEEPER_V22: "on", ...env }), dryRun: false, log: (l) => lines.push(l) });
    await loop.tick();
    return { f, lines, health: loop.healthFields() };
  }
  it("flag on: a Recovery asset gets tag 130 and its post-130 crank from the tick", async () => {
    const r = await tickWith({ KEEPER_V22_RECOVERY_EXIT: "on" });
    assert.deepEqual(r.f.sent.map((s) => s.tags[0]), [130, 5], r.lines.join("\n"));
    assert.ok(r.lines.some((l) => l.includes("[v22][recovery-exit]")), r.lines.join("\n"));
    assert.match(JSON.stringify(r.health), /recoveryExit/);
  });
  it("NEGATIVE CONTROL: flag unset -> no tag 64 / 130 / 45 simulated or sent", async () => {
    const r = await tickWith({});
    const tags = [...r.f.sims, ...r.f.sent].map((s) => s.tags[0]);
    assert.equal(tags.filter((t) => t === 130 || t === 64 || t === 45).length, 0, tags.join(","));
  });
});
