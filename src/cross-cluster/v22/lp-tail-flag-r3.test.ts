/**
 * J12 round 3: KEEPER_V22_LP_TAIL_ALL (flags.lpTailAll, default OFF). With liquidateMatchVaultLp on but lpTailAll OFF the round tx is
 * the PRE-J12 shape: only a Stage-B-flagged account's refresh + liq crank carry the vault LP; the observing crank, the accrue crank,
 * the merged round, the probes and the backoff accrue carry none; weightBudget has no reserve.
 *
 *  (a) flag-OFF controls for the 8 behaviours the J12 tests pin with the flag ON (exact account counts), plus a byte-level check
 *      against a reference model of the pre-J12 builder (d0d691c6 sweep.ts buildSweepTxSlots, rebuilt from the unchanged primitives).
 *  (b) round-2 finding M6: the V22Loop backoff accrue crank carries the LP LAST (writable) with lpTailAll on; none with it off.
 *
 * Run with: node --import tsx/esm --test src/cross-cluster/v22/lp-tail-flag-r3.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import * as sdk from "@percolatorct/sdk";
import { parsePortfolioV17 } from "@percolatorct/sdk";
import type { MarketEntry } from "../registry.ts";
import { bindObservationRegistry, resetMultiAssetState } from "../multi-asset.ts";
import { buildObservationCrankIx, buildRefreshCrankIx, riskSnapOf } from "../positioned-refresh.ts";
import type { PositionedPortfolio } from "../positioned-refresh.ts";
import { layoutById, wrapperSlotBase } from "../market-layout.ts";
import { WRAPPER_PROGRAM_ID } from "../../program-ids.ts";
import { DEFAULT_SWEEP_ROUND_CONFIG, buildSweepTxSlots, resetMergedSkipLog, resetPairingStats, runSettleRound } from "./sweep.ts";
import type { BuildTxArgs, RoundInput } from "./sweep.ts";
import { resetJobCounters } from "./exec.ts";
import { resetLiquidationGuard, readMarginParams } from "./liquidation.ts";
import { CU_PER_WEIGHT, markV22Market, resetKnownV22Markets, weightBudgetFor } from "./settle-pairing.ts";
import { V22Loop } from "./loop.ts";
import { V22_FLAG_DEFAULTS, v22FlagsFromEnv } from "./flags.ts";
import { computeAt, execCtx, fakeExecConn, fakeLoopConn, key, portfolioBytes, registryBytes, v22MarketBytes, vaultLpStateBytes } from "./test-helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const OWNER = key(1);
const MARKET = key(900);
const LP = key(500);
const b58 = (k: PublicKey) => k.toBase58();
const MATCH_ON = { KEEPER_V22: "on", KEEPER_V22_SWEEP: "on", KEEPER_V22_LIQUIDATE: "on", KEEPER_V22_LIQUIDATE_MATCH_VAULT_LP: "on" };


/** J12 r3 (round-2 finding 10): the wrapper's AssetVaultLpV18 record of asset 0 says `lp` is the bound vault LP (the keeper now requires it equal vault_lp_state's). */
function withWrapperBoundLp(data: Uint8Array, lp: PublicKey): Uint8Array {
  const S = sdk as unknown as { ASSET_VAULT_LP_SLOT_OFF_P3: number; ASSET_VAULT_LP_FIELD_OFF_P3: { vaultLpPortfolio: number; flags: number } };
  const out = new Uint8Array(data);
  const off = wrapperSlotBase(layoutById("v2.2-b"), 0) + S.ASSET_VAULT_LP_SLOT_OFF_P3;
  out.set(lp.toBytes(), off + S.ASSET_VAULT_LP_FIELD_OFF_P3.vaultLpPortfolio);
  out[off + S.ASSET_VAULT_LP_FIELD_OFF_P3.flags] = 1;
  return out;
}
const p = (n: number): PositionedPortfolio => ({ pubkey: key(n), longLegs: 1, shortLegs: 0, isLp: false });
const a = p(1), t = p(2), c = p(3);
type Sig = { keys: string[]; data: string };
const sig = (ix: { keys: Array<{ pubkey: PublicKey; isSigner: boolean; isWritable: boolean }>; data: Uint8Array }): Sig => ({
  keys: ix.keys.map((k) => `${b58(k.pubkey)}/${k.isSigner}/${k.isWritable}`),
  data: Buffer.from(ix.data).toString("hex"),
});
const last = (ix: { keys: Array<{ pubkey: PublicKey; isWritable: boolean; isSigner: boolean }> }) => ix.keys[ix.keys.length - 1];

describe("J12 r3: the flag", () => {
  it("lpTailAll defaults OFF, parses KEEPER_V22_LP_TAIL_ALL, independent of the match flag", () => {
    assert.equal(V22_FLAG_DEFAULTS.lpTailAll, false);
    assert.equal(v22FlagsFromEnv({ KEEPER_V22: "on" }).lpTailAll, false);
    assert.equal(v22FlagsFromEnv(MATCH_ON).lpTailAll, false, "match-vault-lp alone does not turn it on");
    assert.equal(v22FlagsFromEnv({ ...MATCH_ON, KEEPER_V22_LP_TAIL_ALL: "on" }).lpTailAll, true);
  });
});

// ── 0. byte-level: buildSweepTxSlots with lpTailAll false == the pre-J12 builder ───────────────────────────────────
/** d0d691c6 buildSweepTxSlots, rebuilt from the (unchanged since d0d691c6) crank builders. */
function preJ12Slots(owner: PublicKey, market: PublicKey, tx: BuildTxArgs): Array<{ kind: string; key: string | null; sig: Sig }> {
  const out: Array<{ kind: string; key: string | null; sig: Sig }> = [];
  const liq = tx.liquidate ?? new Set<string>();
  if (tx.accrue !== "none" && tx.accrueTarget) {
    const k = tx.accrueTarget.toBase58();
    out.push({ kind: "accrue", key: k, sig: sig(buildObservationCrankIx(owner, market, tx.accrueTarget, tx.oracleAccounts ?? [])) });
    if (tx.accrue === "counterparty" && liq.has(k)) out.push({ kind: "liq", key: k, sig: sig(buildRefreshCrankIx(owner, market, tx.accrueTarget, tx.vaultLpCounterparty)) });
  }
  const firstObserves = tx.accrue === "none";
  let first = true;
  for (const q of tx.refresh) {
    const k = q.pubkey.toBase58();
    const observe = firstObserves && first;
    first = false;
    const lpTail = liq.has(k) ? tx.vaultLpCounterparty : null;
    out.push({ kind: "refresh", key: k, sig: sig(observe ? buildObservationCrankIx(owner, market, q.pubkey, tx.oracleAccounts ?? []) : buildRefreshCrankIx(owner, market, q.pubkey, lpTail)) });
    if (liq.has(k)) out.push({ kind: "liq", key: k, sig: sig(buildRefreshCrankIx(owner, market, q.pubkey, tx.vaultLpCounterparty)) });
  }
  return out;
}

describe("J12 r3 (a): byte-level, lpTailAll false == the pre-J12 builder", () => {
  const o1 = key(60), o2 = key(61);
  const cases: Array<[string, BuildTxArgs]> = [
    ["lp accrue, flagged t", { accrue: "lp", accrueTarget: LP, refresh: [a, t, c], liquidate: new Set([b58(t.pubkey)]) }],
    ["lp accrue, plain (no liq set)", { accrue: "lp", accrueTarget: LP, refresh: [a, t, c] }],
    ["counterparty accrue, target flagged", { accrue: "counterparty", accrueTarget: t.pubkey, refresh: [a], liquidate: new Set([b58(t.pubkey)]) }],
    ["counterparty accrue, plain", { accrue: "counterparty", accrueTarget: t.pubkey, refresh: [a, c] }],
    ["accrue none (observing first crank), flagged c", { accrue: "none", accrueTarget: null, refresh: [a, t, c], liquidate: new Set([b58(c.pubkey)]) }],
    ["accrue none, plain, with oracle accounts", { accrue: "none", accrueTarget: null, refresh: [a, t], oracleAccounts: [o1, o2] }],
    ["lp accrue, oracle accounts, flagged a + c", { accrue: "lp", accrueTarget: LP, refresh: [a, t, c], oracleAccounts: [o1, o2], liquidate: new Set([b58(a.pubkey), b58(c.pubkey)]) }],
  ];
  for (const lpTailAll of [undefined, false] as const) {
    for (const [name, base] of cases) {
      it(`${name}: vaultLpCounterparty set, lpTailAll ${lpTailAll === undefined ? "absent" : "false"} -> keys + data identical to the pre-J12 builder`, () => {
        const args: BuildTxArgs = { ...base, vaultLpCounterparty: LP, ...(lpTailAll === undefined ? {} : { lpTailAll }) };
        const got = buildSweepTxSlots(OWNER, MARKET, args).map((s) => ({ kind: s.kind, key: s.key, sig: sig(s.ix) }));
        assert.deepEqual(got, preJ12Slots(OWNER, MARKET, args));
      });
    }
  }

  it("explicit per-slot key lists (flagged t, lp accrue): [accrue 3][refresh a 3][refresh t 4, LP last][liq t 4, LP last][refresh c 3]", () => {
    const s = buildSweepTxSlots(OWNER, MARKET, { accrue: "lp", accrueTarget: LP, refresh: [a, t, c], liquidate: new Set([b58(t.pubkey)]), vaultLpCounterparty: LP, lpTailAll: false });
    assert.deepEqual(s.map((x) => x.kind), ["accrue", "refresh", "refresh", "liq", "refresh"]);
    assert.deepEqual(s.map((x) => x.ix.keys.length), [3, 3, 4, 4, 3]);
    for (const i of [2, 3]) assert.deepEqual(last(s[i].ix), { pubkey: LP, isSigner: false, isWritable: true });
    for (const i of [0, 1, 4]) assert.ok(!s[i].ix.keys.slice(3).some((k) => k.pubkey.equals(LP)), `slot ${i} has no LP tail`);
  });

  it("lpTailAll ON differs from the pre-J12 builder (the reference is not vacuous)", () => {
    const args: BuildTxArgs = { accrue: "lp", accrueTarget: LP, refresh: [a, t, c], liquidate: new Set([b58(t.pubkey)]), vaultLpCounterparty: LP, lpTailAll: true };
    const got = buildSweepTxSlots(OWNER, MARKET, args).map((s) => ({ kind: s.kind, key: s.key, sig: sig(s.ix) }));
    assert.notDeepEqual(got, preJ12Slots(OWNER, MARKET, args));
  });
});

// ── 1,2. liq-lp-tail-round: plain refreshes, no candidate ──────────────────────────────────────────────────────────
describe("J12 r3 (a): round with a bound LP, nobody flagged, lpTailAll OFF", () => {
  const FX = JSON.parse(readFileSync(join(here, "fixtures", "f1-live-2026-10-14.json"), "utf8")) as { accounts: Record<string, { data: string }> };
  const bytes = (n: string): Uint8Array => new Uint8Array(Buffer.from(FX.accounts[n].data, "base64"));
  const L = layoutById("v2.2-b");
  const PARAMS = readMarginParams(bytes("penguMarket"), L, 1)!;
  const underwater = bytes("penguUnderwater");
  const entry = (n: number): PositionedPortfolio => ({ pubkey: key(n), longLegs: 1, shortLegs: 0, isLp: false, activeLegs: 1, lossWeight: BigInt(n), risk: riskSnapOf(parsePortfolioV17(underwater)) });
  const book = () => [entry(1), entry(3), entry(4)];
  const cpKeys = new Set(book().map((x) => b58(x.pubkey)));
  beforeEach(() => {
    resetLiquidationGuard();
    resetPairingStats();
    resetJobCounters();
  });

  it("(1) every counterparty refresh has the 3 base accounts, the LP crank 3, no crank carries the LP as a tail", async () => {
    const f = fakeExecConn();
    // padBps 0 + params null: Stage A flags nobody (same as the lpTailAll-on test's premise); the LP is bound.
    await runSettleRound(
      { exec: execCtx(f.conn), getSlot: async () => 1010, hold: () => {}, release: () => {} },
      { market: MARKET, label: "PENGU" },
      { lp: LP, counterparties: book(), liq: { layout: L, slots: 1, params: null, vaultLpCounterparty: LP } },
      DEFAULT_SWEEP_ROUND_CONFIG,
    );
    const cranks = f.sent.flatMap((s) => s.keys.map((ks) => ({ ks, portfolio: ks[2] })));
    assert.ok(cranks.some((x) => cpKeys.has(x.portfolio)));
    for (const x of cranks) {
      assert.equal(x.ks.length, 3, `crank on ${x.portfolio} has exactly the 3 base accounts`);
      if (x.portfolio !== b58(LP)) assert.ok(!x.ks.includes(b58(LP)), "no counterparty crank carries the LP");
    }
  });

  it("(2) accrue/observation crank AND every refresh behind it have 3 accounts: [3,3,3]", () => {
    const ixs = buildSweepTxSlots(key(1), MARKET, { accrue: "lp", accrueTarget: LP, refresh: [entry(3), entry(4)], vaultLpCounterparty: LP }).map((s) => s.ix);
    assert.deepEqual(ixs.map((i) => i.keys.length), [3, 3, 3]);
  });
  void PARAMS;
});

// ── 3,4,5. liq-match-vault-lp builder tests ────────────────────────────────────────────────────────────────────────
describe("J12 r3 (a): buildSweepTxSlots, lpTailAll OFF (vaultLpCounterparty set)", () => {
  it("(3) flagged t: [accrue LP 3, refresh a 3, refresh t 4, liq t 4, refresh c 3]; only t's two cranks carry the LP", () => {
    const s = buildSweepTxSlots(OWNER, MARKET, { accrue: "lp", accrueTarget: LP, refresh: [a, t, c], liquidate: new Set([b58(t.pubkey)]), vaultLpCounterparty: LP });
    assert.deepEqual(s.map((x) => x.ix.keys.length), [3, 3, 4, 4, 3]);
    assert.deepEqual(s.map((x) => x.ix.keys.some((k) => k.pubkey.equals(LP) && k !== x.ix.keys[2])), [false, false, true, true, false]);
  });

  it("(4) the PLAIN tx (no liquidation set): every crank has 3 accounts, no LP anywhere", () => {
    const s = buildSweepTxSlots(OWNER, MARKET, { accrue: "lp", accrueTarget: LP, refresh: [a, t, c], vaultLpCounterparty: LP });
    assert.deepEqual(s.map((x) => x.ix.keys.length), [3, 3, 3, 3]);
    // identical to the no-vault-LP plain tx
    const none = buildSweepTxSlots(OWNER, MARKET, { accrue: "lp", accrueTarget: LP, refresh: [a, t, c], vaultLpCounterparty: null });
    assert.deepEqual(s.map((x) => sig(x.ix)), none.map((x) => sig(x.ix)));
  });

  it("(5) counterparty form: the accrue-target observation crank has 3 accounts (no LP); its liq crank has 4; refresh a 3", () => {
    const s = buildSweepTxSlots(OWNER, MARKET, { accrue: "counterparty", accrueTarget: t.pubkey, refresh: [a], liquidate: new Set([b58(t.pubkey)]), vaultLpCounterparty: LP });
    assert.deepEqual(s.map((x) => x.kind), ["accrue", "liq", "refresh"]);
    assert.deepEqual(s.map((x) => x.ix.keys.length), [3, 4, 3]);
    assert.deepEqual(last(s[1].ix), { pubkey: LP, isSigner: false, isWritable: true });
  });

  it("(5b) observing first crank (accrue none) carries no LP even when its account is flagged", () => {
    const s = buildSweepTxSlots(OWNER, MARKET, { accrue: "none", accrueTarget: null, refresh: [a, t], liquidate: new Set([b58(a.pubkey)]), vaultLpCounterparty: LP });
    assert.deepEqual(s.map((x) => x.kind), ["refresh", "liq", "refresh"]);
    assert.deepEqual(s.map((x) => x.ix.keys.length), [3, 4, 3], "obs crank on flagged a: 3 (the liq crank right behind it carries the LP)");
  });
});

// ── 6. merged round ────────────────────────────────────────────────────────────────────────────────────────────────
describe("J12 r3 (a): runSettleRound merged path, lpTailAll OFF", () => {
  const ADD = JSON.parse(readFileSync(join(here, "..", "..", "..", "registry-additions-v22-multiasset.json"), "utf8")) as { markets: MarketEntry[] };
  const M2XHS = "2xhsLP9NLkUMMsCsyzkHM9R1zsVU2V2vDo6v9WuPBzVw";
  const row = (): MarketEntry => structuredClone(ADD.markets.find((m) => m.marketAddress === M2XHS)!);
  const MLP = new PublicKey("6w14eZR3S4e1AxkWEtruGZ6dRSj2mDaNsWtfcKZ3Dg4W");
  const GV86 = new PublicKey("GV86syBheFoAZkCB9EXEHfphAoKJSgQ3dvfwCwiK7QJ4");
  const cp = (pubkey: PublicKey): PositionedPortfolio => ({ pubkey, longLegs: 4, shortLegs: 0, isLp: false, lossWeight: pubkey.equals(GV86) ? 10n : 1n });
  beforeEach(() => {
    resetPairingStats();
    resetJobCounters();
    resetMergedSkipLog();
    bindObservationRegistry(() => [row()]);
  });
  afterEach(() => resetMultiAssetState());

  const go = (f: ReturnType<typeof fakeExecConn>, extra: Partial<RoundInput>) =>
    runSettleRound(
      { exec: execCtx(f.conn), getSlot: async () => 1010, hold: () => {}, release: () => {} },
      { market: new PublicKey(M2XHS), label: "2xhs" },
      { lp: MLP, lpWeight: 1_000, counterparties: [cp(GV86), cp(key(77))], liq: { layout: layoutById("v2.2-b"), slots: 1, params: null, vaultLpCounterparty: MLP }, ...extra },
      DEFAULT_SWEEP_ROUND_CONFIG,
    );

  it("(6) the ONE merged tx is [observe 3, refresh 3, LP crank 3]: no crank carries the LP tail (lpTailAll absent and false)", async () => {
    for (const extra of [{}, { lpTailAll: false }] as Array<Partial<RoundInput>>) {
      const f = fakeExecConn();
      await go(f, extra);
      assert.equal(f.sent.length, 1, "merged: exactly one tx");
      assert.deepEqual(f.sent[0].tags, [5, 5, 5]);
      assert.deepEqual(f.sent[0].keys.map((k) => k.length), [3, 3, 3]);
      assert.ok(f.sent[0].keys.every((k, i) => i === 2 || !k.includes(b58(MLP))));
    }
  });

  it("control: lpTailAll true on the same input puts the LP last on observe + refresh ([4,4,3])", async () => {
    const f = fakeExecConn();
    await go(f, { lpTailAll: true });
    assert.deepEqual(f.sent[0].keys.map((k) => k.length), [4, 4, 3]);
  });
});

// ── 7. probe simulations ───────────────────────────────────────────────────────────────────────────────────────────
describe("J12 r3 (a): culprit probes, lpTailAll OFF", () => {
  const FX = JSON.parse(readFileSync(join(here, "fixtures", "f1-live-2026-10-14.json"), "utf8")) as { accounts: Record<string, { data: string }> };
  const underwater = new Uint8Array(Buffer.from(FX.accounts["penguUnderwater"].data, "base64"));
  const entry = (n: number): PositionedPortfolio => ({ pubkey: key(n), longLegs: 1, shortLegs: 0, isLp: false, activeLegs: 1, lossWeight: BigInt(n), risk: riskSnapOf(parsePortfolioV17(underwater)) });
  const book = () => [entry(1), entry(3), entry(4)];
  beforeEach(() => {
    resetLiquidationGuard();
    resetPairingStats();
    resetJobCounters();
  });

  async function probeRun(lpTailAll: boolean) {
    const f = fakeExecConn({ simErr: (d) => (d.tags.length >= 3 ? computeAt(1) : null) });
    await runSettleRound(
      { exec: execCtx(f.conn), getSlot: async () => 1010, hold: () => {}, release: () => {} },
      { market: MARKET, label: "PENGU" },
      { lp: LP, counterparties: book(), ...(lpTailAll ? { lpTailAll: true } : {}), liq: { layout: layoutById("v2.2-b"), slots: 1, params: null, vaultLpCounterparty: LP } },
      DEFAULT_SWEEP_ROUND_CONFIG,
    );
    return f;
  }

  it("(7) the probe simulations (accrue + ONE counterparty refresh) have 3 accounts each; the real tx too", async () => {
    const f = await probeRun(false);
    const probes = f.sims.filter((s) => s.tags.length === 2);
    assert.ok(probes.length >= 1, "probes ran");
    assert.ok(f.sims.some((s) => s.tags.length >= 3), "the full tx was simulated");
    for (const s of f.sims) for (const k of s.keys) assert.equal(k.length, 3, `no LP tail in ${s.tags.length}-ix sim`);
  });

  it("control: lpTailAll on, same inputs -> the counterparty refresh in a probe has 4 accounts", async () => {
    const f = await probeRun(true);
    const cp = new Set(book().map((x) => b58(x.pubkey)));
    const refs = f.sims.filter((s) => s.tags.length === 2).flatMap((s) => s.keys.filter((k) => cp.has(k[2])));
    assert.ok(refs.length >= 1);
    for (const k of refs) assert.equal(k.length, 4);
  });
});

// ── 8 + M6. V22Loop ────────────────────────────────────────────────────────────────────────────────────────────────
describe("J12 r3 (a)(b): V22Loop weight reserve and backoff accrue", () => {
  const ADDR = b58(MARKET);
  const VLP = key(901);
  const clock = { t: 1_000_000 };
  beforeEach(() => {
    resetKnownV22Markets();
    markV22Market(ADDR);
    resetPairingStats();
    resetJobCounters();
  });
  afterEach(() => resetKnownV22Markets());

  type Setup = { env: Record<string, string>; backoff?: boolean; anchor?: boolean; anchorBad?: boolean; bound?: boolean };
  async function drive(o: Setup) {
    const keeper = Keypair.generate();
    const cps = [
      { pubkey: key(2), data: portfolioBytes({ owner: key(52), capital: 1_000_000_000_000n, legs: [{ side: 0, basis: 1_000_000_000n }] }) },
      { pubkey: key(3), data: portfolioBytes({ owner: key(53), capital: 1_000_000_000_000n, legs: [{ side: 0, basis: 2_000_000_000n }] }) },
    ];
    const anchor = o.anchor ? [{ pubkey: key(77), data: portfolioBytes({ owner: keeper.publicKey }) }] : [];
    const f = fakeLoopConn({
      readSlot: 5000,
      market: withWrapperBoundLp(v22MarketBytes({ currentSlot: 5000n, slotLast: 5000n }), VLP),
      registry: registryBytes({ bound: o.bound ?? true, ext: true, bond: false }),
      vaultLpState: vaultLpStateBytes(VLP, 0n),
      lpAccount: portfolioBytes({ owner: key(8), capital: 1_000_000_000n, legs: [{ side: 1, basis: 1_000_000n }] }),
      portfolios: [...cps, ...anchor],
    });
    // record the writability of every sent instruction's accounts
    const sentIx: Array<Array<{ pubkey: string; isWritable: boolean; isSigner: boolean }>> = [];
    const realSend = f.conn.sendRawTransaction.bind(f.conn);
    Object.assign(f.conn, {
      async sendRawTransaction(raw: Uint8Array) {
        const tx = Transaction.from(Buffer.from(raw));
        for (const ix of tx.instructions) if (ix.programId.equals(WRAPPER_PROGRAM_ID)) sentIx.push(ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isWritable: k.isWritable, isSigner: k.isSigner })));
        return realSend(raw);
      },
    });
    const entry = { marketAddress: ADDR, label: "T/T", lpPortfolio: b58(VLP) };
    const loop = new V22Loop({
      conn: f.conn as never,
      keeper,
      programId: WRAPPER_PROGRAM_ID,
      markets: () => [entry],
      flags: v22FlagsFromEnv({ ...o.env }),
      dryRun: false,
      now: () => clock.t,
      log: () => {},
      schedule: () => {},
    });
    const rt = (loop as unknown as { rtFor(a: string): { gapBackoff: { skipRounds: number }; anchorBadRounds: number } }).rtFor(ADDR);
    if (o.backoff) rt.gapBackoff.skipRounds = 1;
    if (o.anchorBad) rt.anchorBadRounds = 1;
    let seen: { weightBudget: number } | null = null;
    const orig = (loop as unknown as { roundConfig(): { weightBudget: number } }).roundConfig.bind(loop);
    (loop as unknown as { roundConfig: unknown }).roundConfig = () => (seen = orig());
    await (loop as unknown as { runRoundFor(c: unknown, e: unknown, p: boolean): Promise<boolean> }).runRoundFor(f.conn, entry, false);
    return { sentIx, budget: seen === null ? null : (seen as { weightBudget: number }).weightBudget };
  }

  it("(8) liquidate + match-vault-lp on, registry bound, LP == state LP, lpTailAll OFF: weightBudget = the full base (no reserve)", async () => {
    const BASE = weightBudgetFor();
    assert.equal((await drive({ env: MATCH_ON })).budget, BASE);
    assert.equal((await drive({ env: { ...MATCH_ON, KEEPER_V22_LP_TAIL_ALL: "off" } })).budget, BASE);
  });

  it("control: the same with lpTailAll ON reserves, so the budget is strictly lower", async () => {
    const BASE = weightBudgetFor();
    const w = (await drive({ env: { ...MATCH_ON, KEEPER_V22_LP_TAIL_ALL: "on" } })).budget;
    assert.ok(w !== null && w < BASE);
    assert.ok(CU_PER_WEIGHT > 0);
  });

  it("V22Loop round (not backed off), lpTailAll OFF: no sent crank carries the vault LP as a tail; ON (control): the counterparty cranks do", async () => {
    const tails = (sentIx: Awaited<ReturnType<typeof drive>>["sentIx"]) => sentIx.filter((ks) => ks.slice(3).some((k) => k.pubkey === b58(VLP)));
    const off = await drive({ env: MATCH_ON });
    assert.ok(off.sentIx.length >= 1, "the round sent");
    assert.equal(tails(off.sentIx).length, 0, "pre-J12 round: no LP tail on the unflagged cranks");
    const on = await drive({ env: { ...MATCH_ON, KEEPER_V22_LP_TAIL_ALL: "on" } });
    const cpCranks = on.sentIx.filter((ks) => [key(2), key(3)].map(b58).includes(ks[2].pubkey));
    assert.ok(cpCranks.length >= 1);
    for (const ks of cpCranks) assert.equal(ks[ks.length - 1].pubkey, b58(VLP), "lpTailAll on: the LP is the last account");
  });

  // M6 (round-2 finding): the backoff accrue crank (no flat anchor / anchorBadRounds > 0) carries the LP.
  const ON = { ...MATCH_ON, KEEPER_V22_LP_TAIL_ALL: "on" };
  const backoffCranks = (sentIx: Awaited<ReturnType<typeof drive>>["sentIx"]) => sentIx;

  it("M6: backedOff round, NO flat anchor, LP bound, liquidate + match-vault-lp + lpTailAll on -> the sent backoff observation crank's LAST account is the vault LP, writable", async () => {
    const { sentIx } = await drive({ env: ON, backoff: true });
    const sent = backoffCranks(sentIx);
    assert.equal(sent.length, 1, "the backoff accrue is the only tx");
    const ks = sent[0];
    assert.ok([key(2), key(3)].map(b58).includes(ks[2].pubkey), "accrues through a counterparty");
    assert.deepEqual(ks[ks.length - 1], { pubkey: b58(VLP), isWritable: true, isSigner: false });
    assert.equal(ks.filter((k) => k.pubkey === b58(VLP)).length, 1);
  });

  it("M6: anchorBadRounds > 0 (an anchor exists but is not used) -> the counterparty backoff accrue carries the LP last, writable", async () => {
    const { sentIx } = await drive({ env: ON, backoff: true, anchor: true, anchorBad: true });
    assert.equal(sentIx.length, 1);
    const ks = sentIx[0];
    assert.notEqual(ks[2].pubkey, b58(key(77)), "not the anchor");
    assert.deepEqual(ks[ks.length - 1], { pubkey: b58(VLP), isWritable: true, isSigner: false });
  });

  it("M6 control: a usable flat anchor -> the anchor accrue carries no LP", async () => {
    const { sentIx } = await drive({ env: ON, backoff: true, anchor: true });
    assert.equal(sentIx.length, 1);
    assert.equal(sentIx[0][2].pubkey, b58(key(77)), "accrues through the anchor");
    assert.ok(!sentIx[0].some((k) => k.pubkey === b58(VLP)));
  });

  it("M6 control: lpTailAll OFF (match + liquidate on, no anchor) -> the backoff accrue has no LP account", async () => {
    const { sentIx } = await drive({ env: MATCH_ON, backoff: true });
    assert.equal(sentIx.length, 1);
    assert.ok([key(2), key(3)].map(b58).includes(sentIx[0][2].pubkey));
    assert.ok(!sentIx[0].some((k) => k.pubkey === b58(VLP)), "no LP account");
    // the pre-J12 backoff crank = the lpTailAll-on one minus its LAST (LP) account: 3 base + the market's one oracle leg feed
    const on = (await drive({ env: ON, backoff: true })).sentIx[0];
    assert.equal(sentIx[0].length, 4);
    assert.deepEqual(sentIx[0].slice(1).map((k) => k.pubkey), on.slice(1, -1).map((k) => k.pubkey), "same accounts after the (random) keeper signer");
  });

  it("M6 control: registry NOT bound (lpTailAll on) -> no LP account", async () => {
    const { sentIx } = await drive({ env: ON, backoff: true, bound: false });
    assert.equal(sentIx.length, 1);
    assert.ok(!sentIx[0].some((k) => k.pubkey === b58(VLP)));
  });
});
