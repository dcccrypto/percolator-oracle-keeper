/**
 * J12 council r1 (6811fec): the bound vault-LP tail on every counterparty crank, and the CU reserve for it. No network.
 *  5. buildMergedRoundSlots(..., lpTail); runSettleRound merged path with input.liq.vaultLpCounterparty; culprit probes carry the tail
 *  6. V22Loop.runRoundFor reserves ceil(MATCHED_F1_RESERVE_CU / CU_PER_WEIGHT) weight when the tail applies, not otherwise
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/v22/lp-tail-r2.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as sdk from "@percolatorct/sdk";
import { parsePortfolioV17 } from "@percolatorct/sdk";
import type { MarketEntry } from "../registry.ts";
import { bindObservationRegistry, resetMultiAssetState } from "../multi-asset.ts";
import { riskSnapOf } from "../positioned-refresh.ts";
import type { PositionedPortfolio } from "../positioned-refresh.ts";
import { layoutById, wrapperSlotBase } from "../market-layout.ts";
import { WRAPPER_PROGRAM_ID } from "../../program-ids.ts";
import { DEFAULT_SWEEP_ROUND_CONFIG, buildMergedRoundSlots, resetMergedSkipLog, resetPairingStats, runSettleRound } from "./sweep.ts";
import type { RoundInput } from "./sweep.ts";
import { resetJobCounters } from "./exec.ts";
import { resetLiquidationGuard, MATCHED_F1_RESERVE_CU } from "./liquidation.ts";
import { CU_PER_WEIGHT, markV22Market, resetKnownV22Markets, weightBudgetFor } from "./settle-pairing.ts";
import { V22Loop } from "./loop.ts";
import { v22FlagsFromEnv } from "./flags.ts";
import { computeAt, execCtx, fakeExecConn, fakeLoopConn, key, portfolioBytes, registryBytes, v22MarketBytes, vaultLpStateBytes } from "./test-helpers.ts";


/** J12 r3 (round-2 finding 10): the wrapper's AssetVaultLpV18 record of asset 0 says `lp` is the bound vault LP (the keeper now requires it equal vault_lp_state's). */
function withWrapperBoundLp(data: Uint8Array, lp: PublicKey): Uint8Array {
  const S = sdk as unknown as { ASSET_VAULT_LP_SLOT_OFF_P3: number; ASSET_VAULT_LP_FIELD_OFF_P3: { vaultLpPortfolio: number; flags: number } };
  const out = new Uint8Array(data);
  const off = wrapperSlotBase(layoutById("v2.2-b"), 0) + S.ASSET_VAULT_LP_SLOT_OFF_P3;
  out.set(lp.toBytes(), off + S.ASSET_VAULT_LP_FIELD_OFF_P3.vaultLpPortfolio);
  out[off + S.ASSET_VAULT_LP_FIELD_OFF_P3.flags] = 1;
  return out;
}

const here = dirname(fileURLToPath(import.meta.url));
const OWNER = key(1);
const MARKET = key(900);
const LP = key(500);
const TAIL = key(501);
const b58 = (k: PublicKey) => k.toBase58();

// ── 5a. buildMergedRoundSlots ──────────────────────────────────────────────────────────────────────────────────────
describe("J12 r1: buildMergedRoundSlots lpTail", () => {
  const cps = [key(10), key(11), key(12)];
  const sig = (s: { ix: { keys: Array<{ pubkey: PublicKey; isSigner: boolean; isWritable: boolean }>; data: Uint8Array } }) => ({
    keys: s.ix.keys.map((k) => `${b58(k.pubkey)}/${k.isSigner}/${k.isWritable}`),
    data: Buffer.from(s.ix.data).toString("hex"),
  });

  it("with lpTail: the observe crank and every counterparty refresh carry it LAST (writable); the LP's own crank does not", () => {
    const base = buildMergedRoundSlots(OWNER, MARKET, cps, LP);
    const s = buildMergedRoundSlots(OWNER, MARKET, cps, LP, [], TAIL);
    assert.deepEqual(s.map((x) => x.role), ["observe", "refresh", "refresh", "lp"]);
    for (let i = 0; i < 3; i++) {
      const last = s[i].ix.keys[s[i].ix.keys.length - 1];
      assert.ok(last.pubkey.equals(TAIL), `slot ${i} ends with the tail`);
      assert.equal(last.isWritable, true);
      assert.equal(last.isSigner, false);
      assert.equal(s[i].ix.keys.length, base[i].ix.keys.length + 1);
      assert.deepEqual(Buffer.from(s[i].ix.data), Buffer.from(base[i].ix.data), "data unchanged");
    }
    assert.deepEqual(sig(s[3]), sig(base[3]), "the LP's crank is untouched");
    assert.ok(!s[3].ix.keys.some((k) => k.pubkey.equals(TAIL)));
  });

  it("the tail follows oracle accounts on the observe crank", () => {
    const o = [key(60), key(61)];
    const s = buildMergedRoundSlots(OWNER, MARKET, cps, LP, o, TAIL);
    const k = s[0].ix.keys.map((x) => b58(x.pubkey));
    assert.deepEqual(k.slice(-3), [b58(o[0]), b58(o[1]), b58(TAIL)]);
  });

  it("absent lpTail (or null) is byte-identical to the previous shape", () => {
    const a = buildMergedRoundSlots(OWNER, MARKET, cps, LP, [key(60)]);
    const b = buildMergedRoundSlots(OWNER, MARKET, cps, LP, [key(60)], null);
    assert.deepEqual(b.map(sig), a.map(sig));
    for (const x of a) assert.ok(!x.ix.keys.some((k) => k.pubkey.equals(TAIL)));
    assert.equal(a[1].ix.keys.length, 3);
  });
});

// ── 5b. runSettleRound merged path ─────────────────────────────────────────────────────────────────────────────────
describe("J12 r1: runSettleRound merged path carries input.liq.vaultLpCounterparty", () => {
  const ADD = JSON.parse(readFileSync(join(here, "..", "..", "..", "registry-additions-v22-multiasset.json"), "utf8")) as { markets: MarketEntry[] };
  const M2XHS = "2xhsLP9NLkUMMsCsyzkHM9R1zsVU2V2vDo6v9WuPBzVw";
  const row = (): MarketEntry => structuredClone(ADD.markets.find((m) => m.marketAddress === M2XHS)!);
  const MLP = new PublicKey("6w14eZR3S4e1AxkWEtruGZ6dRSj2mDaNsWtfcKZ3Dg4W");
  const GV86 = new PublicKey("GV86syBheFoAZkCB9EXEHfphAoKJSgQ3dvfwCwiK7QJ4");
  const OTHER = key(77);
  const cp = (pubkey: PublicKey): PositionedPortfolio => ({ pubkey, longLegs: 4, shortLegs: 0, isLp: false, lossWeight: pubkey.equals(GV86) ? 10n : 1n });
  const L = layoutById("v2.2-b");
  beforeEach(() => {
    resetPairingStats();
    resetJobCounters();
    resetMergedSkipLog();
    bindObservationRegistry(() => [row()]);
  });
  afterEach(() => resetMultiAssetState());

  const go = (f: ReturnType<typeof fakeExecConn>, liq?: RoundInput["liq"], lpTailAll = false) =>
    runSettleRound(
      { exec: execCtx(f.conn), getSlot: async () => 1010, hold: () => {}, release: () => {} },
      { market: new PublicKey(M2XHS), label: "2xhs" },
      { lp: MLP, lpWeight: 1_000, counterparties: [cp(GV86), cp(OTHER)], ...(liq ? { liq } : {}), ...(lpTailAll ? { lpTailAll: true } : {}) },
      DEFAULT_SWEEP_ROUND_CONFIG,
    );

  it("with lpTailAll on: the ONE merged tx: observe + counterparty refresh end with the LP tail; the LP crank does not", async () => {
    const f = fakeExecConn();
    await go(f, { layout: L, slots: 1, params: null, vaultLpCounterparty: MLP }, true);
    assert.equal(f.sent.length, 1, "merged: exactly one tx");
    assert.deepEqual(f.sent[0].tags, [5, 5, 5]);
    const [obs, ref, lp] = f.sent[0].keys;
    assert.equal(obs[obs.length - 1], b58(MLP), "observe crank carries the LP");
    assert.equal(obs[2], b58(GV86));
    assert.equal(ref[ref.length - 1], b58(MLP), "counterparty refresh carries the LP");
    assert.equal(ref[2], b58(OTHER));
    assert.equal(lp[2], b58(MLP));
    assert.equal(lp.length, 3, "the LP's own crank has the 3 base accounts");
    // the simulated tx is the sent tx
    assert.deepEqual(f.sims[f.sims.length - 1].keys, f.sent[0].keys);
  });

  it("control: no liq input / vaultLpCounterparty null -> no crank carries the tail", async () => {
    for (const liq of [undefined, { layout: L, slots: 1, params: null, vaultLpCounterparty: null }] as const) {
      const f = fakeExecConn();
      await go(f, liq);
      assert.equal(f.sent.length, 1);
      assert.deepEqual(f.sent[0].keys.map((k) => k.length), [3, 3, 3]);
    }
  });
});

// ── 5c. culprit probes carry the tail ──────────────────────────────────────────────────────────────────────────────
describe("J12 r1: culprit probe simulations carry the LP tail when the real tx does", () => {
  const FX = JSON.parse(readFileSync(join(here, "fixtures", "f1-live-2026-10-14.json"), "utf8")) as { accounts: Record<string, { data: string }> };
  const underwater = new Uint8Array(Buffer.from(FX.accounts["penguUnderwater"].data, "base64"));
  const entry = (n: number): PositionedPortfolio => ({ pubkey: key(n), longLegs: 1, shortLegs: 0, isLp: false, activeLegs: 1, lossWeight: BigInt(n), risk: riskSnapOf(parsePortfolioV17(underwater)) });
  const book = () => [entry(1), entry(3), entry(4)];
  beforeEach(() => {
    resetLiquidationGuard();
    resetPairingStats();
    resetJobCounters();
  });

  /** The full tx fails with a runtime error that carries no program code (compute exhaustion); every smaller tx (the probes) passes. */
  async function probeRun(vaultLp: PublicKey | null, lpTailAll = true) {
    const f = fakeExecConn({ simErr: (d) => (d.tags.length >= 3 ? computeAt(1) : null) });
    await runSettleRound(
      { exec: execCtx(f.conn), getSlot: async () => 1010, hold: () => {}, release: () => {} },
      { market: MARKET, label: "PENGU" },
      { lp: LP, counterparties: book(), ...(lpTailAll ? { lpTailAll: true } : {}), ...(vaultLp ? { liq: { layout: layoutById("v2.2-b"), slots: 1, params: null, vaultLpCounterparty: vaultLp } } : {}) },
      DEFAULT_SWEEP_ROUND_CONFIG,
    );
    return f;
  }
  const cpSet = new Set(book().map((c) => b58(c.pubkey)));

  it("with lpTailAll on: the probe simulations (accrue + ONE counterparty refresh) end with the LP tail", async () => {
    const f = await probeRun(LP);
    const probes = f.sims.filter((s) => s.tags.length === 2);
    assert.ok(probes.length >= 1, "probes ran");
    const cpRefreshes = probes.flatMap((s) => s.keys.filter((k) => cpSet.has(k[2])));
    assert.ok(cpRefreshes.length >= 1, "a probe contains a counterparty refresh");
    for (const k of cpRefreshes) {
      assert.equal(k.length, 4);
      assert.equal(k[3], b58(LP));
    }
    // and the real (failing) tx had it too, so probe == real
    const real = f.sims[0];
    assert.ok(real.keys.filter((k) => cpSet.has(k[2])).every((k) => k[3] === b58(LP)));
  });

  it("control: no vault LP -> the probes carry no tail", async () => {
    const f = await probeRun(null);
    const probes = f.sims.filter((s) => s.tags.length === 2);
    assert.ok(probes.length >= 1);
    for (const s of probes) for (const k of s.keys) assert.equal(k.length, 3);
  });
});

// ── 6. V22Loop weight reserve ──────────────────────────────────────────────────────────────────────────────────────
describe("J12 r1: V22Loop.runRoundFor reserves the matched-liquidation CU when the LP tail applies", () => {
  const ADDR = b58(MARKET);
  const VLP = key(901);
  const clock = { t: 1_000_000 };
  beforeEach(() => {
    resetKnownV22Markets();
    markV22Market(ADDR);
  });
  afterEach(() => resetKnownV22Markets());

  async function budgetFor(env: Record<string, string>, o: { bound?: boolean } = {}): Promise<number | null> {
    const f = fakeLoopConn({
      readSlot: 5000,
      market: withWrapperBoundLp(v22MarketBytes({ currentSlot: 5000n, slotLast: 5000n }), VLP),
      registry: registryBytes({ bound: o.bound ?? true, ext: true, bond: false }),
      vaultLpState: vaultLpStateBytes(VLP, 0n),
      lpAccount: portfolioBytes({ owner: key(8), capital: 1_000_000_000n, legs: [{ side: 1, basis: 1_000_000n }] }),
      portfolios: [{ pubkey: key(2), data: portfolioBytes({ owner: key(52), capital: 1_000_000_000_000n, legs: [{ side: 0, basis: 1_000_000_000n }] }) }],
    });
    const loop = new V22Loop({
      conn: f.conn as never,
      keeper: Keypair.generate(),
      programId: WRAPPER_PROGRAM_ID,
      markets: () => [{ marketAddress: ADDR, label: "T/T", lpPortfolio: b58(VLP) }],
      flags: v22FlagsFromEnv({ KEEPER_V22: "on", KEEPER_V22_SWEEP: "on", ...env }),
      dryRun: true,
      now: () => clock.t,
      log: () => {},
      schedule: () => {},
    });
    // The round config object is built by roundConfig() and then adjusted in place by runRoundFor before runSettleRound: keep a handle on it.
    let seen: { weightBudget: number } | null = null;
    const orig = (loop as unknown as { roundConfig(): { weightBudget: number } }).roundConfig.bind(loop);
    (loop as unknown as { roundConfig: unknown }).roundConfig = () => (seen = orig());
    await (loop as unknown as { runRoundFor(c: unknown, e: unknown, p: boolean): Promise<boolean> }).runRoundFor(f.conn, { marketAddress: ADDR, label: "T/T", lpPortfolio: b58(VLP) }, false);
    return seen === null ? null : (seen as { weightBudget: number }).weightBudget;
  }

  const RESERVE = Math.ceil(MATCHED_F1_RESERVE_CU / CU_PER_WEIGHT);
  const BASE = weightBudgetFor();

  it("premise: the reserve is a real, non-zero number of weight units below the base budget", () => {
    assert.ok(RESERVE > 0);
    assert.ok(BASE - RESERVE >= 6);
  });

  it("liquidate + match-vault-lp on, registry bound, LP == state LP: weightBudget = base - ceil(MATCHED_F1_RESERVE_CU / CU_PER_WEIGHT) with KEEPER_V22_LP_TAIL_ALL on", async () => {
    const w = await budgetFor({ KEEPER_V22_LIQUIDATE: "on", KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP: "on", KEEPER_V22_LP_TAIL_ALL: "on" });
    assert.equal(w, BASE - RESERVE);
  });

  it("match-vault-lp flag off: the full base budget", async () => {
    assert.equal(await budgetFor({ KEEPER_V22_LIQUIDATE: "on" }), BASE);
  });

  it("liquidate off (match flag on): the full base budget", async () => {
    assert.equal(await budgetFor({ KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP: "on", KEEPER_V22_LP_TAIL_ALL: "on" }), BASE);
  });

  it("registry NOT bound: no tail, the full base budget", async () => {
    assert.equal(await budgetFor({ KEEPER_V22_LIQUIDATE: "on", KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP: "on", KEEPER_V22_LP_TAIL_ALL: "on" }, { bound: false }), BASE);
  });
});
