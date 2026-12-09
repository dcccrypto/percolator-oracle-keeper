/**
 * J12 regression (devnet 9 Dec): with F2 on (a bound vault LP) and NO Stage-A liquidation candidate, the plain counterparty
 * refresh crank must still carry the bound vault LP as its LAST, writable account. The wrapper's F1 follow-on can liquidate an
 * account that went underwater since its last settle inside the plain refresh; without the LP tail that liquidation is
 * unmatched (ADL + reduce-only latch). The LP's own crank and the observation/accrue crank never carry it.
 *
 * Real v2.2 devnet account bytes (fixtures/f1-live-2026-10-14.json), healthy twins only. No network.
 * Run with: node --import tsx/esm --test src/cross-cluster/v22/liq-lp-tail-round.test.ts
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { parsePortfolioV17 } from "@percolatorct/sdk";
import { riskSnapOf, buildRefreshCrankIx } from "../positioned-refresh.ts";
import type { PositionedPortfolio } from "../positioned-refresh.ts";
import { layoutById } from "../market-layout.ts";
import { markLiquidationCandidates, readMarginParams, resetLiquidationGuard } from "./liquidation.ts";
import { DEFAULT_SWEEP_ROUND_CONFIG, buildSweepTxIxs, resetPairingStats, runSettleRound } from "./sweep.ts";
import type { RoundInput } from "./sweep.ts";
import { resetJobCounters } from "./exec.ts";
import { execCtx, fakeExecConn, key } from "./test-helpers.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(join(here, "fixtures", "f1-live-2026-10-14.json"), "utf8")) as { accounts: Record<string, { pubkey: string; data: string }> };
const bytes = (n: string): Uint8Array => new Uint8Array(Buffer.from(fx.accounts[n].data, "base64"));

const L = layoutById("v2.2-b");
const PARAMS = readMarginParams(bytes("penguMarket"), L, 1)!;
const CAPITAL_OFF = 148; // u128 capital (same patch as liquidation.test.ts)
function withCapital(b: Uint8Array, capital: bigint): Uint8Array {
  const c = new Uint8Array(b);
  const v = new DataView(c.buffer);
  v.setBigUint64(CAPITAL_OFF, capital & 0xffff_ffff_ffff_ffffn, true);
  v.setBigUint64(CAPITAL_OFF + 8, capital >> 64n, true);
  return c;
}
/** A healthy twin of the real underwater account: same legs, capital raised to $2,000. */
const HEALTHY = withCapital(bytes("penguUnderwater"), 2_000_000_000n);

const LP = key(500);
const MARKET = key(900);
const OBS_TAG = 5;

const entry = (n: number): PositionedPortfolio => ({ pubkey: key(n), longLegs: 1, shortLegs: 0, isLp: false, activeLegs: 1, lossWeight: BigInt(n), risk: riskSnapOf(parsePortfolioV17(HEALTHY)) });
const book = () => [entry(1), entry(3), entry(4)];
const LIQ = { layout: L, slots: 1, params: PARAMS };

const deps = (conn: ReturnType<typeof fakeExecConn>["conn"]) => ({ exec: execCtx(conn), getSlot: async () => 1010, hold: () => {}, release: () => {} });
const run = (f: ReturnType<typeof fakeExecConn>, input: Partial<RoundInput>) =>
  runSettleRound(deps(f.conn), { market: MARKET, label: "PENGU" }, { lp: LP, counterparties: book(), ...input }, DEFAULT_SWEEP_ROUND_CONFIG);

const lpB58 = LP.toBase58();
const cpKeys = new Set(book().map((c) => c.pubkey.toBase58()));
/** every sent crank keyed by the portfolio it targets (account index 2 of the 3 base accounts) */
const cranks = (f: ReturnType<typeof fakeExecConn>) => f.sent.flatMap((s) => s.keys.map((ks, i) => ({ ks, tag: s.tags[i], portfolio: ks[2] })));

beforeEach(() => {
  resetLiquidationGuard();
  resetPairingStats();
  resetJobCounters();
});

describe("J12: bound vault LP tail on plain counterparty refreshes (no Stage-A candidate)", () => {
  it("premise: every counterparty is healthy, Stage A flags nobody", () => {
    const r = markLiquidationCandidates(book(), { params: PARAMS, padBps: 0 });
    assert.equal(r.candidates.size, 0);
  });

  it("with KEEPER_V22_LP_TAIL_ALL on, vault LP bound + no candidate: every non-observing counterparty refresh has 4 accounts, the LP LAST; the LP/observation crank has 3", async () => {
    const f = fakeExecConn();
    const r = await run(f, { lpTailAll: true, liq: { ...LIQ, vaultLpCounterparty: LP } });
    assert.equal(r.liq.length, 0, "no liquidation attempt: nobody was a candidate");
    const all = cranks(f);
    assert.ok(all.length >= 2);
    // each crank: 3 base accounts + the LP last on a counterparty refresh; the observing crank (here the LP's) has no tail
    const cpCranks = all.filter((c) => cpKeys.has(c.portfolio));
    assert.equal(new Set(cpCranks.map((c) => c.portfolio)).size, cpKeys.size, "every counterparty was cranked");
    for (const c of cpCranks) {
      assert.equal(c.tag, OBS_TAG);
      assert.equal(c.ks.length, 4, `refresh of ${c.portfolio} carries exactly one extra account`);
      assert.equal(c.ks[3], lpB58, "the vault LP is the LAST account");
    }
    const lpCranks = all.filter((c) => c.portfolio === lpB58);
    assert.ok(lpCranks.length >= 1, "the LP was cranked");
    for (const c of lpCranks) assert.equal(c.ks.length, 3, "LP's own / observation crank has the 3 base accounts only");
    for (const c of all) if (c.ks.length === 4) assert.ok(cpKeys.has(c.portfolio), "only counterparty refreshes carry the tail");
  });

  it("with KEEPER_V22_LP_TAIL_ALL on: the accrue/observation crank has no tail; every refresh behind it does", async () => {
    const ixs = buildSweepTxIxs(key(1), MARKET, { accrue: "lp", accrueTarget: LP, refresh: [entry(3), entry(4)], vaultLpCounterparty: LP, lpTailAll: true });
    assert.deepEqual(ixs.map((i) => i.keys.length), [3, 4, 4]);
    for (const i of ixs.slice(1)) assert.ok(i.keys[3].pubkey.equals(LP));
  });

  it("the tail account is writable and non-signer (the same builder the sweep uses)", () => {
    const ix = buildRefreshCrankIx(key(1), MARKET, key(3), LP);
    const last = ix.keys[ix.keys.length - 1];
    assert.equal(ix.keys.length, 4);
    assert.ok(last.pubkey.equals(LP));
    assert.equal(last.isWritable, true);
    assert.equal(last.isSigner, false);
  });

  it("negative control (a): vaultLpCounterparty null -> no crank carries the LP, all 3 base accounts", async () => {
    const f = fakeExecConn();
    await run(f, { liq: { ...LIQ, vaultLpCounterparty: null } });
    for (const c of cranks(f)) {
      assert.equal(c.ks.length, 3);
      if (c.portfolio !== lpB58) assert.ok(!c.ks.includes(lpB58));
    }
    assert.ok(cranks(f).some((c) => cpKeys.has(c.portfolio)));
  });

  it("negative control (b): input.liq absent -> no tail", async () => {
    const f = fakeExecConn();
    await run(f, {});
    for (const c of cranks(f)) assert.equal(c.ks.length, 3);
    assert.ok(cranks(f).some((c) => cpKeys.has(c.portfolio)));
  });
});
