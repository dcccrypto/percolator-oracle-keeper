/**
 * Audit 1205 C-07: VERSION 19 has two live market layouts that only the account LENGTH tells apart.
 *   variant B  live 4059-B markets (engine db019142): 592 + 806 + n * 2661
 *   variant D  4107-B markets (engine 514e416d / wrapper 30081c90, tag-126 migrated): 592 + 790 + n * 2725
 * Fixtures: __fixtures__/markets-4059-4107/<name>-4059.b64 are the six real live accounts of percolator-prog
 * ed787e6d tests/fixtures/markets-4059/*.bin; <name>-4107.b64 are the SAME accounts run through the prog migrator
 * (`WRITE_EXPECTED_DIR=... cargo test --test migrate_market_4107`, percolator_prog::migrate_market_4107). The
 * *-migrated-4107.b64 files are the repo's two real 5-slot B markets (14,703 B) migrated the same way (15,007 B).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LAYOUTS_BY_VERSION, LAYOUT_V22_VARIANT_B } from "@percolatorct/sdk";
import type { LayoutTable } from "@percolatorct/sdk";
import {
  MARKET_LAYOUTS,
  MAX_ACCOUNT_LEN,
  assetSlotsOff,
  detectLayout,
  engineSlotBase,
  layoutById,
  marketAccountLen,
  rowAgreesWithSdk,
  sdkVariantDTable,
  tileMarketLayout,
  tiledSlots,
} from "./market-layout.ts";
import type { MarketLayout } from "./market-layout.ts";
import { GROUP_V19_B, GROUP_V19_D, decodeTerminalState, isLiveMarket, isTerminalMarket, marketMode } from "./market-state.ts";
import { layoutGuardSnapshot, resetLayoutGuardMetrics } from "./layout-guard-metrics.ts";
import { layoutHealthFor } from "./recovery-cranker.ts";
import { buildV22MarketCtx } from "./v22/market.ts";
import { WRAPPER_PROGRAM_ID } from "../program-ids.ts";
import { selectMarketGroupOffset } from "../wrapper-market-group-offset.ts";
import { parsePushAuthMarkGenerationFields } from "./auth-mark-pusher.ts";
import { creatorPayoutCap, payeeGrace, readCreatorFeeState } from "./creator-fee-payee.ts";
import { readFeeLegs } from "./fee-legs.ts";
import { decodeLivenessState } from "./liveness-repair.ts";
import { hedgedLockoutPlacement } from "./p2b-hedged-lockout.ts";
import { asset0InsuranceAuthority } from "./terminal-insurance.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (n: string): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", `${n}.b64`), "utf8").trim(), "base64"));
const fxTop = (n: string): Uint8Array => new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", `${n}.b64`), "utf8").trim(), "base64"));
const NAMES = ["gato", "glitch", "pengu", "percolator", "pump", "sol"] as const;
const B = layoutById("v2.2-b");
const D = layoutById("v2.2-d");
const G = 592;
const MAGIC = 0x5045_5243_5631_3600n;

const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u64 = (d: Uint8Array, o: number) => dv(d).getBigUint64(o, true);
const u128 = (d: Uint8Array, o: number) => u64(d, o) | (u64(d, o + 8) << 64n);

/**
 * core::mem::offset_of! / size_of! printed from engine 514e416d (variant D) and db019142 (variant B) with a probe crate
 * (`percolator = { path, features = ["fuzz"] }`). Group-relative (header) / engine-slot-relative (asset, slot).
 * These are typed here INDEPENDENTLY of market-layout.ts so a wrong row fails the test.
 */
const ENGINE = {
  B: {
    headerLen: 806, engineSlotLen: 1637, assetLen: 627,
    header: { maxMarketSlots: 34, maxAccrualDtSlots: 150, insurance: 349, cTot: 365, srcInsRes: 493, budgetTotal: 509, materialized: 565, currentSlot: 661, lossStaleActive: 671, mode: 674, resolvedSlot: 675 },
    asset: { lifecycle: 16, rawOracleTargetPrice: 17, effectivePrice: 25, slotLast: 41, kfEpochLong: 145, kfEpochShort: 153, oiEffLong: 289, oiEffShort: 305, storedPosLong: 321, storedPosShort: 329, staleLong: 337, staleShort: 345, pendingOblLong: 353, pendingOblShort: 361, lossWeightSumLong: 369, lossWeightSumShort: 385, modeLong: 513, modeShort: 514 },
    slot: { insBudgetLong: 627, insBudgetShort: 643, insSpentLong: 659, insSpentShort: 675, barrierLong: 691, barrierShort: 699, insReservationLong: 1269, insReservationShort: 1341, driftLong: 1413, driftShort: 1493 },
  },
  D: {
    headerLen: 790, engineSlotLen: 1701, assetLen: 659,
    header: { maxMarketSlots: 34, maxAccrualDtSlots: 150, insurance: 333, cTot: 349, srcInsRes: 477, budgetTotal: 493, materialized: 549, currentSlot: 645, lossStaleActive: 655, mode: 658, resolvedSlot: 659 },
    asset: { lifecycle: 16, rawOracleTargetPrice: 17, effectivePrice: 25, slotLast: 41, kfEpochLong: 145, kfEpochShort: 153, oiEffLong: 289, oiEffShort: 305, storedPosLong: 353, storedPosShort: 361, staleLong: 369, staleShort: 377, pendingOblLong: 385, pendingOblShort: 393, lossWeightSumLong: 401, lossWeightSumShort: 417, modeLong: 545, modeShort: 546 },
    slot: { insBudgetLong: 659, insBudgetShort: 675, insSpentLong: 691, insSpentShort: 707, barrierLong: 723, barrierShort: 731, insReservationLong: 1301, insReservationShort: 1373, driftLong: 1445, driftShort: 1525, backingLong: 1107, backingShort: 1204 },
    rawBasisLong: 321, rawBasisShort: 337, floorLong: 1669, floorShort: 1685,
  },
} as const;

/** u64/u128/u8 width of each named field (for the B-vs-D value comparison). */
const W128 = new Set(["insurance", "cTot", "srcInsRes", "budgetTotal", "oiEffLong", "oiEffShort", "lossWeightSumLong", "lossWeightSumShort", "insBudgetLong", "insBudgetShort", "insSpentLong", "insSpentShort", "insReservationLong", "insReservationShort"]);
const W8 = new Set(["lossStaleActive", "mode", "lifecycle", "modeLong", "modeShort"]);
const W4 = new Set(["maxMarketSlots"]);
const read = (d: Uint8Array, name: string, off: number): bigint =>
  W128.has(name) ? u128(d, off) : W8.has(name) ? BigInt(d[off]) : W4.has(name) ? BigInt(dv(d).getUint32(off, true)) : u64(d, off);

/** A synthetic VERSION-19 market of `l` with `n` slots (header words only). */
function synth(l: MarketLayout, n: number, version = 19): Uint8Array {
  const b = new Uint8Array(marketAccountLen(l, n));
  dv(b).setBigUint64(0, MAGIC, true);
  dv(b).setUint16(8, version, true);
  b[10] = 1;
  dv(b).setUint32(l.groupOff + l.header.maxMarketSlots, n, true);
  return b;
}
const setSlots = (d: Uint8Array, n: number): Uint8Array => {
  const c = new Uint8Array(d);
  dv(c).setUint32(G + 34, n, true);
  return c;
};

/** The pre-fix market-state decode: VERSION 19 => ONE table (header 806, mode +674, ...). Kept to prove the bug. */
function oldGroupV19OnlyDecode(d: Uint8Array): { kind: string; budget: bigint; materialized: bigint } | null {
  if (u64(d, 0) !== MAGIC || dv(d).getUint16(8, true) !== 19 || d[10] !== 1 || d.length < G + 806) return null;
  return { kind: d[G + 674] === 1 ? "resolved" : "live", budget: u128(d, G + 509), materialized: u64(d, G + 565) };
}

beforeEach(() => resetLayoutGuardMetrics());

describe("C-07 variant D row: every offset equals engine 514e416d offset_of! (and B equals db019142)", () => {
  for (const [row, e] of [[B, ENGINE.B], [D, ENGINE.D]] as const) {
    it(`${row.id}: geometry and offsets`, () => {
      assert.equal(row.wrapperVersion, 19);
      assert.equal(row.groupOff, G);
      assert.equal(row.headerLen, e.headerLen);
      assert.equal(row.wrapperLen, 1024);
      assert.equal(row.engineSlotLen, e.engineSlotLen);
      assert.equal(row.slotStride, 1024 + e.engineSlotLen);
      assert.equal(row.header.maxMarketSlots, e.header.maxMarketSlots);
      assert.equal(row.header.maxAccrualDtSlots, e.header.maxAccrualDtSlots);
      assert.equal(row.header.insurance, e.header.insurance);
      assert.equal(row.header.sourceInsuranceReservedTotal, e.header.srcInsRes);
      assert.equal(row.header.currentSlot, e.header.currentSlot);
      assert.equal(row.header.lossStaleActive, e.header.lossStaleActive);
      assert.deepEqual({ ...row.asset }, { ...e.asset });
      assert.deepEqual({ ...row.slot }, { ...e.slot });
      const g = row.id === "v2.2-b" ? GROUP_V19_B : GROUP_V19_D;
      assert.deepEqual(
        { len: g.groupLen, mode: g.mode, rs: g.resolvedSlot, mat: g.materializedPortfolioCount, bud: g.budgetRemainingTotal, c: g.cTot },
        { len: e.headerLen, mode: e.header.mode, rs: e.header.resolvedSlot, mat: e.header.materialized, bud: e.header.budgetTotal, c: e.header.cTot },
        "market-state header table",
      );
    });
  }
  it("cap-1 lengths: B 4059 = 592+806+2661, D 4107 = 592+790+2725; portfolio 10,607 / leg 217 for both", () => {
    assert.equal(marketAccountLen(B, 1), 4059);
    assert.equal(marketAccountLen(D, 1), 4107);
    assert.equal(D.portfolioAccountLen, B.portfolioAccountLen);
    assert.equal(D.portfolioLegLen, B.portfolioLegLen);
    // the D asset state ends where the slot words begin (size_of 659)
    assert.equal(D.slot.insBudgetLong, ENGINE.D.assetLen);
  });
});

describe("C-07 real fixtures: six live 4059-B accounts and their migrated 4107-B bytes", () => {
  for (const name of NAMES) {
    it(`${name}: 4059 tiles v2.2-b (1 slot), migrated 4107 tiles v2.2-d (1 slot), every field reads the same value at its own offset`, () => {
      const b = fx(`${name}-4059`);
      const d = fx(`${name}-4107`);
      assert.equal(b.length, 4059);
      assert.equal(d.length, 4107);
      const db = detectLayout(b);
      const dd = detectLayout(d);
      assert.ok(db.known && db.layout.id === "v2.2-b" && db.slots === 1, JSON.stringify(db));
      assert.ok(dd.known && dd.layout.id === "v2.2-d" && dd.slots === 1, JSON.stringify(dd));
      // wrapper header+config and wrapper oracle slot are untouched by the migration
      assert.deepEqual(d.subarray(0, G), b.subarray(0, G));
      assert.deepEqual(d.subarray(assetSlotsOff(D), assetSlotsOff(D) + 1024), b.subarray(assetSlotsOff(B), assetSlotsOff(B) + 1024));
      let nonZero = 0;
      for (const [k, ob] of Object.entries(ENGINE.B.header)) {
        const od = (ENGINE.D.header as Record<string, number>)[k];
        const vb = read(b, k, G + ob);
        assert.equal(read(d, k, G + od), vb, `header.${k}`);
        if (vb !== 0n) nonZero++;
      }
      const eb = engineSlotBase(B, 0), ed = engineSlotBase(D, 0);
      for (const sec of ["asset", "slot"] as const) {
        for (const [k, ob] of Object.entries(ENGINE.B[sec]) as Array<[string, number]>) {
          const od = (ENGINE.D[sec] as Record<string, number>)[k];
          const vb = read(b, k, eb + ob);
          assert.equal(read(d, k, ed + od), vb, `${sec}.${k}`);
          if (vb !== 0n) nonZero++;
        }
      }
      // the backing buckets (2 x 97 B) and the drift tails (80 B each) are byte-identical, just 32 B later in D
      assert.deepEqual(d.subarray(ed + 1107, ed + 1107 + 194), b.subarray(eb + 1075, eb + 1075 + 194), "backing buckets");
      assert.deepEqual(d.subarray(ed + D.slot.driftLong!, ed + D.slot.driftLong! + 160), b.subarray(eb + B.slot.driftLong!, eb + B.slot.driftLong! + 160));
      // non-vacuous: real state, not a zero page (current_slot, slot_last, prices, max_accrual_dt ...)
      assert.ok(nonZero >= 6, `${name}: only ${nonZero} non-zero fields`);
      assert.ok(read(b, "currentSlot", G + ENGINE.B.header.currentSlot) > 500_000_000n, "a real mainnet-era engine clock");
      // NEGATIVE CONTROL: the B offsets on the D bytes read a DIFFERENT current_slot (16 B late into the header)
      assert.notEqual(u64(d, G + ENGINE.B.header.currentSlot), u64(b, G + ENGINE.B.header.currentSlot));
    });

    it(`${name}: terminal-state decode is identical on B and D (live), and Resolved at each layout's own mode offset decodes Resolved`, () => {
      const b = fx(`${name}-4059`);
      const d = fx(`${name}-4107`);
      const sb = decodeTerminalState(b);
      const sd = decodeTerminalState(d);
      assert.ok(sb && sd);
      assert.equal(sb.kind, "live");
      assert.deepEqual(sd, sb, "same live state (budget, materialized) from both layouts");
      assert.equal(marketMode(b), 0);
      assert.equal(marketMode(d), 0);
      assert.equal(isLiveMarket(d), true);

      const rb = new Uint8Array(b);
      rb[G + 674] = 1;
      const rd = new Uint8Array(d);
      rd[G + 658] = 1;
      dv(rb).setBigUint64(G + 675, 123_456n, true);
      dv(rd).setBigUint64(G + 659, 123_456n, true);
      const tb = decodeTerminalState(rb);
      const td = decodeTerminalState(rd);
      assert.ok(tb?.kind === "resolved" && td?.kind === "resolved", `${tb?.kind} / ${td?.kind}`);
      assert.equal(td.resolvedSlot, 123_456n);
      assert.deepEqual(td, tb, "resolved state (budget, materialized, resolved_slot, c_tot) equal on B and D");
      assert.equal(isTerminalMarket(rd), true);
      assert.equal(isLiveMarket(rd), false);
      assert.equal(marketMode(rd), 1);
      // the B mode offset is NOT the D mode byte: writing it leaves a D market Live
      const wrong = new Uint8Array(d);
      wrong[G + 674] = 1;
      assert.equal(marketMode(wrong), 0);
    });

    it(`${name}: REGRESSION — the old GROUP_V19-only decode misreads the 4107-B market (Resolved -> live, budget 16 B late)`, () => {
      const d = fx(`${name}-4107`);
      const rd = new Uint8Array(d);
      rd[G + 658] = 1;
      const old = oldGroupV19OnlyDecode(rd);
      const now = decodeTerminalState(rd);
      assert.equal(old?.kind, "live", "pre-fix behaviour: a Resolved 4107-B market decodes as Live (windDownOnce does nothing)");
      assert.equal(now?.kind, "resolved");
      // pre-fix budget / materialized are the bytes 16 B later, not the engine words
      assert.equal(old!.budget, u128(rd, G + 509));
      assert.notEqual(G + 509, G + GROUP_V19_D.budgetRemainingTotal);
      // on the 4059-B bytes the old and new decode agree (B is unchanged)
      const b = fx(`${name}-4059`);
      const ob = oldGroupV19OnlyDecode(b)!;
      const nb = decodeTerminalState(b)!;
      assert.equal(ob.kind, nb.kind);
      assert.equal(ob.budget, (nb as { budget: bigint }).budget);
    });
  }

  it("the D fixtures carry the migrator's raw_basis_sum pair at 321/337 and the protection floors last (1669/1685)", () => {
    for (const name of NAMES) {
      const d = fx(`${name}-4107`);
      const ed = engineSlotBase(D, 0);
      // A == ADL_ONE on the live six, so raw_basis == oi_eff on each side (migrate_market_4107 raw_basis_sum_preserving_a)
      assert.equal(u128(d, ed + ENGINE.D.rawBasisLong), u128(d, ed + ENGINE.D.asset.oiEffLong), `${name} raw long`);
      assert.equal(u128(d, ed + ENGINE.D.rawBasisShort), u128(d, ed + ENGINE.D.asset.oiEffShort), `${name} raw short`);
      assert.equal(ENGINE.D.floorShort + 16, D.engineSlotLen);
      void u128(d, ed + ENGINE.D.floorLong);
    }
  });
});

describe("C-07 multi-slot: B and D tile for n = 1..N; a truncated multi-slot read is refused, never re-tiled", () => {
  for (const f of ["k6-2xhs-market-v22", "v22-cap4b-market-v19-5assets"]) {
    it(`${f}: real 5-slot B (14,703 B) and its migrated D (15,007 B)`, () => {
      const b = fxTop(f);
      const d = fx(`${f}-migrated-4107`);
      assert.equal(b.length, 14_703);
      assert.equal(d.length, 15_007);
      const db = detectLayout(b);
      const dd = detectLayout(d);
      assert.ok(db.known && db.layout.id === "v2.2-b" && db.slots === 5);
      assert.ok(dd.known && dd.layout.id === "v2.2-d" && dd.slots === 5);
      assert.deepEqual(decodeTerminalState(d), decodeTerminalState(b));
      for (let i = 0; i < 5; i++) {
        assert.equal(d[engineSlotBase(D, i) + D.asset.lifecycle], b[engineSlotBase(B, i) + B.asset.lifecycle], `asset ${i} lifecycle`);
        assert.equal(u64(d, engineSlotBase(D, i) + D.asset.effectivePrice), u64(b, engineSlotBase(B, i) + B.asset.effectivePrice), `asset ${i} price`);
        assert.equal(u64(d, engineSlotBase(D, i) + D.asset.staleLong), u64(b, engineSlotBase(B, i) + B.asset.staleLong), `asset ${i} stale`);
      }
      // the app-PR bug: a 4107-B slice of the multi-slot B account must NOT tile as D
      for (const cut of [4107, 4059, 1400, 1398, marketAccountLen(D, 2), marketAccountLen(B, 4)]) {
        const sb = b.subarray(0, cut);
        const t = tileMarketLayout(sb);
        assert.equal(t.ok, false, `B slice ${cut}`);
        assert.equal(detectLayout(sb).known, false);
        assert.equal(decodeTerminalState(sb), null, `B slice ${cut}: never Live / Resolved`);
        assert.equal(marketMode(sb), null);
        const sd = d.subarray(0, Math.min(cut, d.length));
        assert.equal(tileMarketLayout(sd).ok, false, `D slice ${cut}`);
        assert.equal(decodeTerminalState(sd), null);
      }
      const t4107 = tileMarketLayout(b.subarray(0, 4107));
      assert.ok(!t4107.ok && t4107.code === "SLOT_COUNT_MISMATCH", JSON.stringify(t4107));
      // resolved multi-slot: mode at each layout's offset
      const rb = new Uint8Array(b); rb[G + 674] = 1;
      const rd = new Uint8Array(d); rd[G + 658] = 1;
      assert.equal(decodeTerminalState(rb)?.kind, "resolved");
      assert.equal(decodeTerminalState(rd)?.kind, "resolved");
    });
  }

  it("synthetic B and D for n = 1..64 detect with the right row and n; terminal state decodes on both", () => {
    for (let n = 1; n <= 64; n++) {
      for (const l of [B, D]) {
        const a = synth(l, n);
        const det = detectLayout(a);
        assert.ok(det.known && det.layout.id === l.id && det.slots === n, `${l.id} n=${n}: ${JSON.stringify(det)}`);
        assert.equal(decodeTerminalState(a)?.kind, "live");
        a[l.groupOff + (l.id === "v2.2-b" ? 674 : 658)] = 1;
        assert.equal(decodeTerminalState(a)?.kind, "resolved", `${l.id} n=${n}`);
        // header n disagreeing with the tiled n is refused
        const lie = setSlots(a, n + 1);
        assert.equal(detectLayout(lie).known, false);
        assert.equal(decodeTerminalState(lie), null);
      }
    }
    assert.equal(layoutGuardSnapshot().byCode.SLOT_COUNT_MISMATCH, 128);
  });

  it("for every n up to the 10 MiB account limit, B_n tiles only B and D_n tiles only D, except the one collision 5,440,482", () => {
    const rows19 = MARKET_LAYOUTS.filter((l) => l.wrapperVersion === 19);
    const collisions = new Set<number>();
    for (const l of [B, D]) {
      for (let n = 1; marketAccountLen(l, n) <= MAX_ACCOUNT_LEN; n++) {
        const len = marketAccountLen(l, n);
        const other = l === B ? D : B;
        if (tiledSlots(other, len) !== null) collisions.add(len);
      }
    }
    assert.deepEqual([...collisions], [5_440_482]);
    assert.equal(marketAccountLen(B, 2044), 5_440_482);
    assert.equal(marketAccountLen(D, 1996), 5_440_482);
    assert.ok(rows19.some((l) => l.id === "v2.2-d"));
  });
});

describe("C-07 ambiguity and unknown lengths fail closed (refuse, never guess)", () => {
  it("the B/D collision length 5,440,482 is AMBIGUOUS_ROW whichever max_market_slots the header claims", () => {
    for (const [l, n] of [[B, 2044], [D, 1996]] as const) {
      const a = synth(l, n);
      assert.equal(a.length, 5_440_482);
      const t = tileMarketLayout(a);
      assert.ok(!t.ok && t.code === "AMBIGUOUS_ROW", JSON.stringify(t).slice(0, 200));
      if (!t.ok) assert.match(t.reason, /v2\.2-b \(2044 slots\) \/ v2\.2-d \(1996 slots\)/);
      const det = detectLayout(a);
      assert.equal(det.known, false);
      a[G + 674] = 1;
      a[G + 658] = 1;
      assert.equal(decodeTerminalState(a), null, "an ambiguous account is neither Live nor Resolved");
      assert.equal(marketMode(a), null);
      assert.equal(isLiveMarket(a), false);
    }
    assert.equal(layoutGuardSnapshot().byCode.AMBIGUOUS_ROW, 2);
  });

  it("every same-VERSION collision of ANY two rows within 10 MiB is refused as ambiguous", () => {
    let checked = 0;
    for (const l of MARKET_LAYOUTS) {
      for (let n = 1; marketAccountLen(l, n) <= MAX_ACCOUNT_LEN; n++) {
        const len = marketAccountLen(l, n);
        const others = MARKET_LAYOUTS.filter((o) => o !== l && o.wrapperVersion === l.wrapperVersion && tiledSlots(o, len) !== null);
        if (others.length === 0) continue;
        const a = new Uint8Array(len);
        dv(a).setUint16(8, l.wrapperVersion, true);
        dv(a).setUint32(l.groupOff + l.header.maxMarketSlots, n, true);
        const t = tileMarketLayout(a);
        assert.ok(!t.ok && t.code === "AMBIGUOUS_ROW", `${l.id} n=${n} len=${len}`);
        checked++;
      }
    }
    assert.ok(checked >= 2, `collisions checked: ${checked}`);
  });

  it("a VERSION-19 length that tiles no row (4059 + 7, 4107 - 1, 4043 = the never-deployed variant C) decodes to null", () => {
    for (const len of [4066, 4106, 4043, 4108, 1382, 1398]) {
      const a = new Uint8Array(len);
      dv(a).setBigUint64(0, MAGIC, true);
      dv(a).setUint16(8, 19, true);
      a[10] = 1;
      dv(a).setUint32(G + 34, 1, true);
      a[G + 658] = 1;
      a[G + 674] = 1;
      assert.equal(decodeTerminalState(a), null, `len ${len}`);
      assert.equal(marketMode(a), null);
      assert.equal(isLiveMarket(a), false);
      assert.equal(isTerminalMarket(a), false);
      assert.equal(detectLayout(a).known, false);
    }
  });

  it("a CloseSlab tombstone (kind 8) is still 'closed' whatever its length; VERSION 18 decode is unchanged", () => {
    const t = new Uint8Array(4107);
    dv(t).setBigUint64(0, MAGIC, true);
    dv(t).setUint16(8, 19, true);
    t[10] = 8;
    assert.deepEqual(decodeTerminalState(t), { kind: "closed" });
    const v18 = fxTop("sol-market-v18");
    assert.equal(decodeTerminalState(v18)?.kind !== undefined, true);
  });
});

describe("C-07 SDK pin gap: the D row is keeper-authoritative and not mis-refused", () => {
  it("the pinned SDK has no variant D table; rowAgreesWithSdk passes D on the shared fields and B as before", () => {
    assert.equal(sdkVariantDTable(), null, "pinned SDK d13e1a48 has no variant D (percolator-sdk #752 not pinned)");
    assert.equal(LAYOUTS_BY_VERSION.get(19)?.marketGroupLen, 806, "the SDK's VERSION-19 table is variant B");
    assert.equal(rowAgreesWithSdk(D), null);
    assert.equal(rowAgreesWithSdk(B), null);
    assert.equal(B.headerLen, LAYOUT_V22_VARIANT_B.marketGroupLen);
  });

  it("D is still refused when a SHARED field moves (portfolio / wrapper slot), or when an SDK D table disagrees", () => {
    const v19 = LAYOUTS_BY_VERSION.get(19)!;
    const moved = new Map<number, LayoutTable>([[19, { ...v19, portfolio: { ...v19.portfolio, accountLen: 10_639 } }]]);
    assert.match(rowAgreesWithSdk(D, moved, null) ?? "", /portfolioAccountLen keeper 10607 != SDK 10639/);
    const d = synth(D, 1);
    assert.equal(detectLayout(d, moved).known, false);
    // a future SDK with a variant-D table is compared on the full geometry
    const sdkD: LayoutTable = { ...v19, marketGroupLen: 790, assetSlotStride: 2725, engineSlotLen: 1701,
      group: { ...v19.group, insurance: 333, currentSlot: 645 },
      engineSlot: { ...v19.engineSlot, insuranceDomainBudgetLong: 659, insuranceReservationLong: 1301 } };
    assert.equal(rowAgreesWithSdk(D, LAYOUTS_BY_VERSION, sdkD), null, "SDK #752 numbers agree with the keeper row");
    assert.match(rowAgreesWithSdk(D, LAYOUTS_BY_VERSION, { ...sdkD, assetSlotStride: 2661 }) ?? "", /slotStride keeper 2725 != SDK 2661/);
    assert.equal(sdkVariantDTable({ LAYOUT_V22_ROWS: { variantD: sdkD } }), sdkD);
    assert.equal(sdkVariantDTable({ LAYOUT_V22_VARIANT_D: sdkD }), sdkD);
    assert.equal(sdkVariantDTable({}), null);
  });
});

describe("C-07 consumers: a detected D market never reaches the legacy sweep; the v2.2 layer loads it at D's offsets", () => {
  it("legacy cranker: variant D is 'unsupported' (otherwise its SDK-sized portfolios would pass and the legacy sweep would run)", () => {
    const h = layoutHealthFor(detectLayout(fx("sol-4107")), null);
    assert.equal(h.id, "v2.2-d");
    assert.equal(h.kind, "unsupported");
    assert.match(h.problem ?? "", /variant-D/);
    assert.equal(h.accountLen, 4107);
  });

  it("v2.2 loader (keeper-dlayer-1205): variant D now LOADS as v2.2-d (it was layout-unsupported under #526); variant B as v2.2-b", () => {
    const load = (data: Uint8Array) => buildV22MarketCtx({
      marketAddress: "11111111111111111111111111111111",
      label: "TEST/D",
      programId: WRAPPER_PROGRAM_ID,
      data,
      readSlot: 1,
      registryData: null,
      vaultLpStateData: null,
    });
    const d = load(fx("sol-4107"));
    const b = load(fx("sol-4059"));
    assert.ok(d.ok && b.ok, JSON.stringify([d.ok ? "" : d.detail, b.ok ? "" : b.detail]));
    if (d.ok && b.ok) {
      assert.equal(d.ctx.layout.id, "v2.2-d");
      assert.equal(b.ctx.layout.id, "v2.2-b");
      assert.deepEqual(d.ctx.band, b.ctx.band, "band / rent words: same values, each at its own row's offsets");
    }
  });
});

describe("C-07 other VERSION-19 readers pick the tiled geometry (no B offsets on D bytes)", () => {
  for (const name of NAMES) {
    it(`${name}: wrapper-slot geometry, fee legs, payee, liveness repairs and the hedged-lockout band read the same values on B and D`, () => {
      const b = fx(`${name}-4059`);
      const d = fx(`${name}-4107`);
      const gb = selectMarketGroupOffset(b);
      const gd = selectMarketGroupOffset(d);
      assert.ok(gb.ok && gd.ok);
      assert.deepEqual([gb.marketGroupOff, gb.marketGroupLen, gb.assetSlotStride, gb.wrapperSlotLen], [592, 806, 2661, 1024]);
      assert.deepEqual([gd.marketGroupOff, gd.marketGroupLen, gd.assetSlotStride, gd.wrapperSlotLen], [592, 790, 2725, 1024]);
      assert.deepEqual(asset0InsuranceAuthority(d)?.toBase58(), asset0InsuranceAuthority(b)?.toBase58());
      assert.deepEqual(parsePushAuthMarkGenerationFields(d, 0), parsePushAuthMarkGenerationFields(b, 0));
      assert.notEqual(parsePushAuthMarkGenerationFields(b, 0), null);
      assert.deepEqual(readCreatorFeeState(d), readCreatorFeeState(b));
      assert.deepEqual(readFeeLegs(d), readFeeLegs(b));
      assert.deepEqual(decodeLivenessState(d), decodeLivenessState(b), "liveness repairs: buckets + side reset state");
      const hb = hedgedLockoutPlacement(b, 0, 7);
      const hd = hedgedLockoutPlacement(d, 0, 7);
      assert.equal(hd?.v22?.bandBps, hb?.v22?.bandBps, "band_bps (D group+265, B group+281)");
      assert.equal(hd?.assetStateOff, engineSlotBase(D, 0));
      // payee grace: Resolved at each layout's own offsets
      const rb = new Uint8Array(b); rb[G + 674] = 1; dv(rb).setBigUint64(G + 675, 1_000n, true);
      const rd = new Uint8Array(d); rd[G + 658] = 1; dv(rd).setBigUint64(G + 659, 1_000n, true);
      const pb = payeeGrace(rb, 2_000_000n);
      const pd = payeeGrace(rd, 2_000_000n);
      assert.ok(pb?.resolved && pd?.resolved, `${pb?.resolved} / ${pd?.resolved}`);
      assert.deepEqual(pd, pb);
      assert.equal(payeeGrace(d, 2_000_000n)?.resolved, false);
      // creator payout cap (keeper-dlayer-1205, N2): D's vault / insurance / reserved / budget / rent words are read keeper-side
      // at D's offsets (engine 514e416d), so the migrated market has the SAME cap as its B original (it was 0 under #526).
      assert.equal(typeof creatorPayoutCap(b, 10n ** 18n), "bigint");
      assert.equal(creatorPayoutCap(d, 10n ** 18n), creatorPayoutCap(b, 10n ** 18n));
    });
  }

  it("hedged-lockout band_bps on D is read at group + 265 (B: 281); the live fixtures have band off, so set it", () => {
    for (const [l, bandOff, nextOff] of [[B, 281, 297], [D, 265, 281]] as const) {
      const m = synth(l, 1);
      dv(m).setBigUint64(G + bandOff, 130n, true); // band_bps
      dv(m).setBigUint64(G + nextOff, 9_000n, true); // band_max_pin_slots (D) / a later word (B): must not be read
      assert.equal(hedgedLockoutPlacement(m, 0, 1)?.v22?.bandBps, 130, l.id);
    }
  });

  it("a truncated multi-slot read or a non-tiling VERSION-19 length is refused by selectMarketGroupOffset (untiled-length)", () => {
    const b = fxTop("v22-cap4b-market-v19-5assets");
    for (const cut of [4107, 4059]) {
      const r = selectMarketGroupOffset(b.subarray(0, cut));
      assert.ok(!r.ok && r.reason === "untiled-length", `cut ${cut}`);
      assert.equal(parsePushAuthMarkGenerationFields(b.subarray(0, cut), 0), null);
    }
    const g5 = selectMarketGroupOffset(b);
    assert.ok(g5.ok && g5.marketGroupLen === 806);
    const g5d = selectMarketGroupOffset(fx("v22-cap4b-market-v19-5assets-migrated-4107"));
    assert.ok(g5d.ok && g5d.marketGroupLen === 790 && g5d.assetSlotStride === 2725);
  });
});
