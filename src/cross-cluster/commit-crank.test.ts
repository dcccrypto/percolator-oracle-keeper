/**
 * J12 (858f582): commit-crank.ts — config, commit-on-push registry, instruction-index mapping, the market decode,
 * the lag maths and alerts, and the ClockKeeper loop. All RPC is a fake; no network.
 *
 * Negative controls (each is a test that would fail if the behaviour it names were broken; described, not left failing):
 *  - "a market without an anchor is never cranked": if ClockKeeper ignored cfg.anchors it would send a tx for it.
 *  - "a simulate error sends nothing": if catchup() sent before / without checking sim.value.err the sent list would be non-empty.
 *  - "onCommittedMove silent on an unchanged tick": if the hook fired on every tick the call count would be > 0 after tick 2.
 *  - the decode offsets are typed here independently of market-layout.ts (SOL_OFF); a wrong layout row fails the equality tests.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  ClockKeeper,
  buildCommitCrankIx,
  catchupCranksFor,
  clockLagSlots,
  commitCrankConfigFromEnv,
  commitPortfolioFor,
  decodeCommitView,
  failingCommitCrank,
  lagAlerts,
  noteCommitCrankRefused,
  pendingCommitSlots,
  resetCommitCrankState,
  setCommitCrankConfig,
} from "./commit-crank.ts";
import type { Alert } from "./alerting.ts";
import type { CommitCrankConfig, CommitView } from "./commit-crank.ts";
import { decodeMarketRefreshState } from "./positioned-refresh.ts";
import { assetSlotsOff, detectLayout, engineSlotBase } from "./market-layout.ts";
import { WRAPPER_PROGRAM_ID } from "../program-ids.ts";

const here = dirname(fileURLToPath(import.meta.url));
const solBytes = (): Uint8Array =>
  new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", "sol-4107.b64"), "utf8").trim(), "base64"));

/** Byte offsets of the real sol-4107.b64 (4107-B / variant D), found by value-scanning the fixture, NOT read from market-layout.ts. */
const SOL_OFF = { maxAccrualDt: 742, mark: 1550, markSlot: 1558, target: 2423, effective: 2431, slotLast: 2447 } as const;
const SOL = { slotLast: 528394757n, maxDt: 500n, target: 55920558n, effective: 55920558n, mark: 55898194n, markSlot: 529838032n };

function mutate(p: Partial<{ slotLast: bigint; maxDt: bigint; target: bigint; effective: bigint; mark: bigint; markSlot: bigint }>): Uint8Array {
  const d = solBytes();
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  if (p.slotLast !== undefined) dv.setBigUint64(SOL_OFF.slotLast, p.slotLast, true);
  if (p.maxDt !== undefined) dv.setBigUint64(SOL_OFF.maxAccrualDt, p.maxDt, true);
  if (p.target !== undefined) dv.setBigUint64(SOL_OFF.target, p.target, true);
  if (p.effective !== undefined) dv.setBigUint64(SOL_OFF.effective, p.effective, true);
  if (p.mark !== undefined) dv.setBigUint64(SOL_OFF.mark, p.mark, true);
  if (p.markSlot !== undefined) dv.setBigUint64(SOL_OFF.markSlot, p.markSlot, true);
  return d;
}

const pk = (): PublicKey => Keypair.generate().publicKey;

function cfgOf(over: Partial<CommitCrankConfig> = {}): CommitCrankConfig {
  return {
    commitOnPush: true,
    clockKeeper: true,
    anchors: new Map(),
    tickMs: 2000,
    catchupSlots: 60n,
    commitLagAlertSlots: 25n,
    clockLagAlertSlots: 150n,
    commitCooldownMs: 300_000,
    dryRun: false,
    ...over,
  };
}

function view(over: Partial<CommitView> = {}): CommitView {
  return { slotLast: 1000n, maxAccrualDtSlots: 100n, lifecycle: 2, target: 5n, effective: 5n, mark: 5n, markSlot: 1000n, terminal: null, ...over };
}

describe("commitCrankConfigFromEnv", () => {
  it("defaults: both flags off, tick 2000, catchup 60, commit alert 25, clock alert 150, no anchors", () => {
    const c = commitCrankConfigFromEnv({}, false);
    assert.equal(c.commitOnPush, false);
    assert.equal(c.clockKeeper, false);
    assert.equal(c.tickMs, 2000);
    assert.equal(c.catchupSlots, 60n);
    assert.equal(c.commitLagAlertSlots, 25n);
    assert.equal(c.clockLagAlertSlots, 150n);
    assert.equal(c.anchors.size, 0);
    assert.equal(c.dryRun, false);
    assert.equal(commitCrankConfigFromEnv({}, true).dryRun, true);
  });
  it("flags on (on/true/1/yes, case-insensitive) and numeric overrides", () => {
    for (const v of ["on", "TRUE", "1", "Yes"]) {
      const c = commitCrankConfigFromEnv({ KEEPER_COMMIT_ON_PUSH: v, KEEPER_CLOCK_KEEPER: v }, false);
      assert.equal(c.commitOnPush, true, v);
      assert.equal(c.clockKeeper, true, v);
    }
    for (const v of ["off", "0", "", "no"]) assert.equal(commitCrankConfigFromEnv({ KEEPER_COMMIT_ON_PUSH: v }, false).commitOnPush, false, v);
    const c = commitCrankConfigFromEnv(
      { KEEPER_CLOCK_KEEPER_MS: "500", KEEPER_CLOCK_CATCHUP_SLOTS: "90", KEEPER_COMMIT_LAG_ALERT_SLOTS: "10", KEEPER_CLOCK_LAG_ALERT_SLOTS: "300" },
      false,
    );
    assert.deepEqual([c.tickMs, c.catchupSlots, c.commitLagAlertSlots, c.clockLagAlertSlots], [500, 90n, 10n, 300n]);
    // junk / non-positive falls back to the default
    const bad = commitCrankConfigFromEnv({ KEEPER_CLOCK_KEEPER_MS: "abc", KEEPER_CLOCK_CATCHUP_SLOTS: "-5" }, false);
    assert.equal(bad.tickMs, 2000);
    assert.equal(bad.catchupSlots, 60n);
  });
  it("parses KEEPER_V22_ACCRUE_ANCHORS 'market:anchor,...' and skips junk entries", () => {
    const [m1, a1, m2, a2] = [pk(), pk(), pk(), pk()];
    const c = commitCrankConfigFromEnv({ KEEPER_V22_ACCRUE_ANCHORS: ` ${m1.toBase58()}:${a1.toBase58()}, ${m2.toBase58()}:${a2.toBase58()},junk,nocolon:,:x ` }, false);
    assert.equal(c.anchors.size, 2);
    assert.equal(c.anchors.get(m1.toBase58())!.toBase58(), a1.toBase58());
    assert.equal(c.anchors.get(m2.toBase58())!.toBase58(), a2.toBase58());
  });
});

describe("commitPortfolioFor / noteCommitCrankRefused", () => {
  const m = pk().toBase58();
  const anchor = pk();
  beforeEach(() => resetCommitCrankState());

  it("null when no config is installed", () => {
    assert.equal(commitPortfolioFor(m, 0), null);
  });
  it("null when the flag is off, even with an anchor", () => {
    setCommitCrankConfig(cfgOf({ commitOnPush: false, anchors: new Map([[m, anchor]]) }));
    assert.equal(commitPortfolioFor(m, 0), null);
  });
  it("null with no anchor for that market", () => {
    setCommitCrankConfig(cfgOf({ anchors: new Map([[pk().toBase58(), anchor]]) }));
    assert.equal(commitPortfolioFor(m, 0), null);
  });
  it("null for assetIndex != 0, the anchor for asset 0", () => {
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, anchor]]) }));
    assert.equal(commitPortfolioFor(m, 1), null);
    assert.equal(commitPortfolioFor(m, 0)!.toBase58(), anchor.toBase58());
  });
  it("after a refusal it is null until the cooldown ends, then the anchor again; other markets unaffected", () => {
    const other = pk().toBase58();
    setCommitCrankConfig(cfgOf({ commitCooldownMs: 10_000, anchors: new Map([[m, anchor], [other, anchor]]) }));
    noteCommitCrankRefused(m, { InstructionError: [2, { Custom: 5 }] }, 1_000_000);
    assert.equal(commitPortfolioFor(m, 0, 1_000_001), null);
    assert.equal(commitPortfolioFor(m, 0, 1_009_999), null);
    assert.equal(commitPortfolioFor(m, 0, 1_010_000)!.toBase58(), anchor.toBase58(), "cooldown is over at exactly until");
    assert.equal(commitPortfolioFor(m, 0, 1_000_001)!.toBase58(), anchor.toBase58(), "cooldown entry was cleared once expired");
    assert.equal(commitPortfolioFor(other, 0, 1_000_001)!.toBase58(), anchor.toBase58());
  });
  it("setCommitCrankConfig clears cooldowns", () => {
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, anchor]]) }));
    noteCommitCrankRefused(m, "x", Date.now());
    assert.equal(commitPortfolioFor(m, 0), null);
    setCommitCrankConfig(cfgOf({ anchors: new Map([[m, anchor]]) }));
    assert.ok(commitPortfolioFor(m, 0));
  });
});

describe("failingCommitCrank (ix 0 = ComputeBudget, 1..n pushes, n+1.. cranks)", () => {
  const cm = ["mktA", "mktB", "mktC"];
  const ie = (i: number) => ({ InstructionError: [i, { Custom: 5 }] });
  it("maps crank indices to their market", () => {
    // 2 pushes: ix 3,4,5 are cranks 0,1,2
    assert.equal(failingCommitCrank(ie(3), 2, cm), "mktA");
    assert.equal(failingCommitCrank(ie(4), 2, cm), "mktB");
    assert.equal(failingCommitCrank(ie(5), 2, cm), "mktC");
  });
  it("null for ComputeBudget (0) and push indices (1..n)", () => {
    assert.equal(failingCommitCrank(ie(0), 2, cm), null);
    assert.equal(failingCommitCrank(ie(1), 2, cm), null);
    assert.equal(failingCommitCrank(ie(2), 2, cm), null);
  });
  it("null out of range (past the last crank, e.g. the priority-fee ix)", () => {
    assert.equal(failingCommitCrank(ie(6), 2, cm), null);
    assert.equal(failingCommitCrank(ie(99), 2, cm), null);
    assert.equal(failingCommitCrank(ie(3), 2, []), null);
  });
  it("null for non-InstructionError shapes", () => {
    for (const e of [null, undefined, "boom", 7, {}, { BlockhashNotFound: null }, { InstructionError: "x" }, { InstructionError: [] }, { InstructionError: ["3", {}] }]) {
      assert.equal(failingCommitCrank(e, 2, cm), null, JSON.stringify(e));
    }
  });
});

describe("decodeCommitView on the real sol-4107 fixture", () => {
  it("is consistent with decodeMarketRefreshState and the layout offsets (typed independently)", () => {
    const d = solBytes();
    const v = decodeCommitView(d)!;
    assert.ok(v);
    const r = decodeMarketRefreshState(d);
    assert.equal(v.slotLast, r.slotLast);
    assert.equal(v.maxAccrualDtSlots, r.maxAccrualDtSlots);
    assert.equal(v.lifecycle, r.lifecycle);
    assert.equal(v.slotLast, SOL.slotLast);
    assert.equal(v.maxAccrualDtSlots, SOL.maxDt);
    assert.equal(v.target, SOL.target);
    assert.equal(v.effective, SOL.effective);
    assert.equal(v.mark, SOL.mark);
    assert.equal(v.markSlot, SOL.markSlot);
    assert.equal(v.lifecycle, 2);
    assert.equal(v.terminal, null);
    // and the independently typed offsets agree with the layout table
    const det = detectLayout(d);
    assert.ok(det.known);
    if (!det.known) return;
    const e = engineSlotBase(det.layout, 0);
    assert.equal(e + det.layout.asset.rawOracleTargetPrice, SOL_OFF.target);
    assert.equal(e + det.layout.asset.effectivePrice, SOL_OFF.effective);
    assert.equal(e + det.layout.asset.slotLast, SOL_OFF.slotLast);
    assert.equal(assetSlotsOff(det.layout) + 168, SOL_OFF.mark);
  });
  it("follows mutated fields (decode is not returning constants)", () => {
    const v = decodeCommitView(mutate({ slotLast: 123n, target: 777n, effective: 778n, mark: 779n, markSlot: 780n, maxDt: 33n }))!;
    assert.deepEqual([v.slotLast, v.target, v.effective, v.mark, v.markSlot, v.maxAccrualDtSlots], [123n, 777n, 778n, 779n, 780n, 33n]);
  });
  it("null on garbage / empty / truncated bytes", () => {
    assert.equal(decodeCommitView(new Uint8Array(0)), null);
    assert.equal(decodeCommitView(new Uint8Array(4107).fill(0xab)), null);
    assert.equal(decodeCommitView(new Uint8Array(100)), null);
    assert.equal(decodeCommitView(solBytes().slice(0, 3000)), null);
  });
});

describe("pendingCommitSlots / clockLagSlots / catchupCranksFor", () => {
  it("pending: 0 when the mark equals the target, when mark is 0, when readSlot <= markSlot; else readSlot - markSlot", () => {
    assert.equal(pendingCommitSlots(view({ mark: 5n, target: 5n }), 5000n), 0n);
    assert.equal(pendingCommitSlots(view({ mark: 0n, target: 5n }), 5000n), 0n);
    assert.equal(pendingCommitSlots(view({ mark: 6n, target: 5n, markSlot: 2000n }), 1500n), 0n);
    assert.equal(pendingCommitSlots(view({ mark: 6n, target: 5n, markSlot: 2000n }), 2030n), 30n);
  });
  it("clock lag: 0 when current or ahead, else the difference", () => {
    assert.equal(clockLagSlots(view({ slotLast: 1000n }), 1000n), 0n);
    assert.equal(clockLagSlots(view({ slotLast: 1000n }), 900n), 0n);
    assert.equal(clockLagSlots(view({ slotLast: 1000n }), 1070n), 70n);
  });
  it("0 cranks when current and committed", () => {
    assert.equal(catchupCranksFor(view(), 1000n, 60n, 29), 0);
    assert.equal(catchupCranksFor(view(), 1040n, 60n, 29), 0);
  });
  it(">= 1 when the mark is uncommitted even with zero clock lag", () => {
    const v = view({ mark: 6n, target: 5n, markSlot: 990n });
    assert.equal(catchupCranksFor(v, 1000n, 60n, 29), 1);
  });
  it("boundary at exactly catchupSlots: lag 60 -> 0, lag 61 -> ceil(61/maxDt)", () => {
    const v = view({ slotLast: 1000n, maxAccrualDtSlots: 10n });
    assert.equal(catchupCranksFor(v, 1060n, 60n, 29), 0);
    assert.equal(catchupCranksFor(v, 1061n, 60n, 29), 7);
    assert.equal(catchupCranksFor(view({ maxAccrualDtSlots: 100n }), 1061n, 60n, 29), 1);
  });
  it("ceil(lag/maxDt), capped by cap", () => {
    const v = view({ slotLast: 1000n, maxAccrualDtSlots: 100n });
    assert.equal(catchupCranksFor(v, 1350n, 60n, 29), 4);
    assert.equal(catchupCranksFor(v, 1400n, 60n, 29), 4);
    assert.equal(catchupCranksFor(v, 1401n, 60n, 29), 5);
    assert.equal(catchupCranksFor(v, 1350n, 60n, 3), 3);
    assert.equal(catchupCranksFor(v, 1_000_000n, 60n, 29), 29);
  });
  it("maxAccrualDt of 0 is treated as 1 (no divide by zero)", () => {
    assert.equal(catchupCranksFor(view({ maxAccrualDtSlots: 0n }), 1100n, 60n, 29), 29);
    assert.equal(catchupCranksFor(view({ maxAccrualDtSlots: 0n }), 1100n, 60n, 500), 100);
  });
});

describe("lagAlerts", () => {
  const thr = { commitLagAlertSlots: 25n, clockLagAlertSlots: 150n };
  it("none under (and at) the thresholds", () => {
    assert.deepEqual(lagAlerts("SOL", view(), 1000n, thr), []);
    const v = view({ mark: 6n, target: 5n, markSlot: 975n, slotLast: 850n });
    // pending = 25 (not > 25), clock lag = 150 (not > 150)
    assert.deepEqual(lagAlerts("SOL", v, 1000n, thr), []);
  });
  it("commit-lag warn just above 25 slots", () => {
    const v = view({ mark: 6n, target: 5n, markSlot: 974n, slotLast: 1000n });
    const a = lagAlerts("SOL", v, 1000n, thr);
    assert.equal(a.length, 1);
    assert.equal(a[0].kind, "commit-lag");
    assert.equal(a[0].severity, "warn");
    assert.equal(a[0].subject, "SOL");
  });
  it("commit-lag is not raised for a committed mark however old", () => {
    const v = view({ mark: 5n, target: 5n, markSlot: 1n });
    assert.deepEqual(lagAlerts("SOL", v, 1000n, thr), []);
  });
  it("engine-clock-lag critical just above 150 slots", () => {
    const v = view({ slotLast: 849n });
    const a = lagAlerts("SOL", v, 1000n, thr);
    assert.equal(a.length, 1);
    assert.equal(a[0].kind, "engine-clock-lag");
    assert.equal(a[0].severity, "critical");
  });
  it("both can fire together", () => {
    const v = view({ mark: 6n, target: 5n, markSlot: 100n, slotLast: 100n });
    assert.deepEqual(lagAlerts("X", v, 1000n, thr).map((a) => a.kind).sort(), ["commit-lag", "engine-clock-lag"]);
  });
});

// ── ClockKeeper ──────────────────────────────────────────────────────────────────────────────────────────────────

type Sim = { value: { err: unknown } };
function fakeKeeperConn(program: PublicKey) {
  const st = {
    events: [] as string[],
    sent: [] as Buffer[],
    simulated: 0,
    reads: 0,
    slot: 1_000_000,
    accounts: new Map<string, Uint8Array>(),
    simErr: null as unknown,
    readErr: null as unknown,
  };
  const conn = {
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      st.reads++;
      if (st.readErr) throw st.readErr;
      return {
        context: { slot: st.slot },
        value: keys.map((k) => {
          const d = st.accounts.get(k.toBase58());
          return d ? { owner: program, data: Buffer.from(d), lamports: 1, executable: false } : null;
        }),
      };
    },
    async getLatestBlockhash() {
      return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
    },
    async simulateTransaction(): Promise<Sim> {
      st.simulated++;
      st.events.push("simulate");
      return { value: { err: st.simErr } };
    },
    async sendRawTransaction(raw: Buffer | Uint8Array) {
      st.events.push("send");
      st.sent.push(Buffer.from(raw));
      return "sig" + st.sent.length;
    },
  };
  return { st, conn };
}

function setup(over: Partial<CommitCrankConfig> = {}, extra: { onTick?: () => void; onCommittedMove?: (m: string) => void; sink?: { reconcile(s: string, a: Alert[]): Promise<unknown> }; sleep?: (ms: number) => Promise<void> } = {}) {
  const program = pk();
  const { st, conn } = fakeKeeperConn(program);
  const market = pk();
  const anchor = pk();
  const unanchored = pk();
  const cfg = cfgOf({ anchors: new Map([[market.toBase58(), anchor]]), ...over });
  const clock = { t: 1_700_000_000_000 };
  const logs: string[] = [];
  const keeper = Keypair.generate();
  const ck = new ClockKeeper(
    {
      conn: conn as never,
      keeper,
      programId: program,
      markets: () => [
        { marketAddress: market.toBase58(), label: "SOL" },
        { marketAddress: unanchored.toBase58(), label: "NOANCHOR" },
      ],
      now: () => clock.t,
      sleep: extra.sleep ?? (async () => {}),
      log: (s) => logs.push(s),
      onCommittedMove: extra.onCommittedMove,
      onTick: extra.onTick,
      sink: extra.sink ?? null,
    },
    cfg,
  );
  st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 350), maxDt: 100n, target: 50n, effective: 50n, mark: 50n, markSlot: BigInt(st.slot - 400) }));
  st.accounts.set(unanchored.toBase58(), mutate({ slotLast: BigInt(st.slot - 5000), maxDt: 100n }));
  return { st, ck, market, anchor, unanchored, keeper, clock, logs, cfg, program };
}

const wrapperIxs = (raw: Buffer) => Transaction.from(raw).instructions.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID));

describe("ClockKeeper.tick", () => {
  beforeEach(() => resetCommitCrankState());

  it("(a) a lagging market gets ONE tx with ceil(lag/maxDt) cranks on the anchor, simulated before sent", async () => {
    const { st, ck, market, anchor, keeper } = setup();
    await ck.tick();
    assert.deepEqual(st.events, ["simulate", "send"]);
    assert.equal(st.sent.length, 1, "one tx for the one anchored lagging market");
    const ixs = wrapperIxs(st.sent[0]);
    assert.equal(ixs.length, 4, "lag 350 / maxDt 100 -> 4 cranks");
    const expected = buildCommitCrankIx(keeper.publicKey, market, anchor);
    for (const ix of ixs) {
      assert.equal(Buffer.from(ix.data).toString("hex"), Buffer.from(expected.data).toString("hex"));
      const keys = ix.keys.map((k) => k.pubkey.toBase58());
      assert.ok(keys.includes(anchor.toBase58()), "targets the anchor portfolio");
      assert.ok(keys.includes(market.toBase58()), "targets the market");
    }
    const h = ck.health() as { catchupTxs: number; catchupCranks: number };
    assert.equal(h.catchupTxs, 1);
    assert.equal(h.catchupCranks, 4);
  });

  it("control: the unanchored lagging market is never cranked or simulated", async () => {
    const { st, ck, unanchored } = setup();
    await ck.tick();
    for (const raw of st.sent) {
      for (const ix of wrapperIxs(raw)) assert.ok(!ix.keys.some((k) => k.pubkey.equals(unanchored)));
    }
    assert.equal(st.simulated, 1, "only the anchored market was simulated");
  });

  it("a market that is current and committed sends nothing", async () => {
    const { st, ck, market } = setup();
    st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 10), maxDt: 100n, mark: 50n, target: 50n }));
    await ck.tick();
    assert.equal(st.sent.length, 0);
    assert.equal(st.simulated, 0);
  });

  it("(b) a simulate error sends nothing, backs off, and does not retry before the backoff ends", async () => {
    const { st, ck, clock } = setup();
    st.simErr = { InstructionError: [1, { Custom: 5 }] };
    await ck.tick();
    assert.equal(st.simulated, 1);
    assert.equal(st.sent.length, 0, "a refused simulation must never be sent");
    clock.t += 1_000;
    await ck.tick();
    assert.equal(st.simulated, 1, "inside the 5 s backoff: no second attempt");
    clock.t += 3_999; // 4_999 after the failure
    await ck.tick();
    assert.equal(st.simulated, 1);
    clock.t += 1; // exactly 5 s
    await ck.tick();
    assert.equal(st.simulated, 2, "attempts again once the backoff ended");
    assert.equal(st.sent.length, 0);
    // the second failure doubles the backoff (10 s)
    clock.t += 9_999;
    await ck.tick();
    assert.equal(st.simulated, 2);
    clock.t += 1;
    await ck.tick();
    assert.equal(st.simulated, 3);
    // recovery: a clean simulation sends and clears the backoff
    st.simErr = null;
    clock.t += 20_000;
    await ck.tick();
    assert.equal(st.sent.length, 1);
    await ck.tick();
    assert.equal(st.simulated, 5, "no backoff left after a successful send");
  });

  it("(c) dryRun simulates but never sends", async () => {
    const { st, ck } = setup({ dryRun: true });
    await ck.tick();
    assert.equal(st.simulated, 1);
    assert.equal(st.sent.length, 0);
    const h = ck.health() as { catchupTxs: number; markets: Record<string, { lastCatchup: string }> };
    assert.equal(h.catchupTxs, 0);
    assert.match(Object.values(h.markets)[0].lastCatchup, /^dry-run/);
  });

  it("(d) onCommittedMove fires only when target or effective changed between ticks", async () => {
    const calls: string[] = [];
    const { st, ck, market } = setup({ dryRun: true }, { onCommittedMove: (m) => calls.push(m) });
    const set = (target: bigint, effective: bigint) =>
      st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 5), maxDt: 100n, target, effective, mark: target, markSlot: BigInt(st.slot - 5) }));
    set(50n, 50n);
    await ck.tick();
    assert.equal(calls.length, 0, "first sight is not a move");
    await ck.tick();
    assert.equal(calls.length, 0, "unchanged tick is silent");
    set(51n, 50n);
    await ck.tick();
    assert.deepEqual(calls, [market.toBase58()], "target moved");
    await ck.tick();
    assert.equal(calls.length, 1);
    set(51n, 52n);
    await ck.tick();
    assert.equal(calls.length, 2, "effective (P_last) moved");
  });

  it("(d) a throwing onCommittedMove does not break the tick", async () => {
    const { st, ck, market } = setup({ dryRun: true }, { onCommittedMove: () => { throw new Error("boom"); } });
    await ck.tick();
    st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 5), maxDt: 100n, target: 99n, effective: 99n, mark: 99n, markSlot: BigInt(st.slot - 5) }));
    await ck.tick();
    assert.equal(ck.health().ticks, 2);
  });

  it("(g) the sink receives reconcile('commit-crank', alerts), also an empty list when healthy", async () => {
    const seen: Array<{ scope: string; alerts: Alert[] }> = [];
    const sink = { reconcile: async (scope: string, alerts: Alert[]) => void seen.push({ scope, alerts }) };
    const { st, ck, market } = setup({ dryRun: true }, { sink });
    await ck.tick();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].scope, "commit-crank");
    assert.deepEqual(seen[0].alerts.map((a) => a.kind), ["engine-clock-lag"]);
    assert.equal(seen[0].alerts[0].subject, "SOL");
    st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 5), maxDt: 100n, mark: 50n, target: 50n }));
    await ck.tick();
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[1].alerts, [], "alerts clear when the lag is gone");
  });

  it("skips a missing market account and garbage account bytes", async () => {
    const { st, ck, market } = setup({ dryRun: true });
    st.accounts.delete(market.toBase58());
    await ck.tick();
    assert.equal(st.simulated, 0);
    st.accounts.set(market.toBase58(), new Uint8Array(4107).fill(7));
    await ck.tick();
    assert.equal(st.simulated, 0);
  });
});

describe("ClockKeeper.run", () => {
  beforeEach(() => resetCommitCrankState());

  it("(e) a 429 tick does not end the loop; sleeps >= 2000 ms, double on repeats, capped at 8000 (J12 r3 F1, was 60000); recovery resets", async () => {
    const sleeps: number[] = [];
    let ckRef: ClockKeeper | null = null;
    let fail = true;
    const { st, ck } = setup({}, {
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 9) fail = false;
        if (sleeps.length === 11) ckRef!.stop();
      },
    });
    ckRef = ck;
    st.readErr = Object.assign(new Error("429 Too Many Requests api-key=SECRET123"), { code: 429 });
    const origRead = st.readErr;
    // flip the error off when `fail` goes false
    const conn = (ck as unknown as { d: { conn: { getMultipleAccountsInfoAndContext: (k: PublicKey[]) => Promise<unknown> } } }).d.conn;
    const real = conn.getMultipleAccountsInfoAndContext.bind(conn);
    conn.getMultipleAccountsInfoAndContext = async (k) => {
      if (fail) throw origRead;
      st.readErr = null;
      return real(k);
    };
    await ck.run();
    assert.deepEqual(sleeps.slice(0, 9), [2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000, 8000]);
    assert.ok(sleeps.every((s) => s >= 2000));
    assert.equal(sleeps[9], 2000, "a good tick resets the backoff to tickMs");
    const h = ck.health() as { tickErrors: number; lastError: string | null; ticks: number };
    assert.equal(h.tickErrors, 9);
    assert.equal(h.lastError, null, "cleared by the recovered tick");
    assert.ok(h.ticks >= 10);
  });

  it("(e) the error text is redacted (api-key) in lastError", async () => {
    let ckRef: ClockKeeper | null = null;
    const { st, ck } = setup({}, { sleep: async () => ckRef!.stop() });
    ckRef = ck;
    st.readErr = new Error("fetch failed https://x?api-key=SECRET123&a=b");
    await ck.run();
    const h = ck.health() as { lastError: string };
    assert.ok(!h.lastError.includes("SECRET123"));
    assert.ok(h.lastError.includes("api-key=***"));
  });

  it("sleeps tickMs when it is larger than the backoff", async () => {
    const sleeps: number[] = [];
    let ckRef: ClockKeeper | null = null;
    const { st, ck } = setup({ tickMs: 9000 }, { sleep: async (ms) => { sleeps.push(ms); if (sleeps.length === 2) ckRef!.stop(); } });
    ckRef = ck;
    st.readErr = new Error("429");
    await ck.run();
    assert.deepEqual(sleeps, [9000, 9000]);
  });
});

describe("ClockKeeper.health status", () => {
  beforeEach(() => resetCommitCrankState());
  const status = (ck: ClockKeeper) => (ck.health() as { status: string }).status;

  it("starting before any tick", () => {
    assert.equal(status(setup().ck), "starting");
  });
  it("ok when current and committed", async () => {
    const { st, ck, market } = setup({ dryRun: true });
    st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 5), maxDt: 100n, mark: 50n, target: 50n }));
    await ck.tick();
    assert.equal(status(ck), "ok");
  });
  it("catching-up when the clock trails by more than clockLagAlertSlots", async () => {
    const { st, ck, market } = setup({ dryRun: true });
    st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 151), maxDt: 100n, mark: 50n, target: 50n }));
    await ck.tick();
    assert.equal(status(ck), "catching-up");
    st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 150), maxDt: 100n, mark: 50n, target: 50n }));
    await ck.tick();
    assert.equal(status(ck), "ok", "exactly at the threshold is not over it");
  });
  it("commit-lagging when the mark stays uncommitted past commitLagAlertSlots with a small clock lag", async () => {
    const { st, ck, market } = setup({ dryRun: true });
    st.accounts.set(market.toBase58(), mutate({ slotLast: BigInt(st.slot - 10), maxDt: 100n, mark: 51n, target: 50n, markSlot: BigInt(st.slot - 26) }));
    await ck.tick();
    assert.equal(status(ck), "commit-lagging");
  });
  it("degraded after a failed tick in run(), until a tick succeeds", async () => {
    let ckRef: ClockKeeper | null = null;
    const { st, ck } = setup({}, { sleep: async () => ckRef!.stop() });
    ckRef = ck;
    st.readErr = new Error("503 upstream");
    await ck.run();
    assert.equal(status(ck), "degraded");
  });
});

describe("ClockKeeper.onTick (J12): liquidation-target alerts reconcile at the clock keeper's cadence", () => {
  beforeEach(() => resetCommitCrankState());
  it("fires once per tick, including a tick with no anchored market; a throwing hook never breaks the tick", async () => {
    let n = 0;
    const a = setup({}, { onTick: () => void n++ });
    await a.ck.tick();
    await a.ck.tick();
    assert.equal(n, 2, "once per tick");
    const b = setup({ anchors: new Map() }, { onTick: () => void n++ });
    await b.ck.tick(); // no anchored market: the early return must not skip the hook
    assert.equal(n, 3);
    const c = setup({}, { onTick: () => { throw new Error("boom"); } });
    await c.ck.tick(); // must not throw
    assert.ok(c.st.sent.length >= 1, "catch-up still ran after a throwing hook");
  });
  it("negative control: without a hook nothing changes", async () => {
    const a = setup();
    await a.ck.tick();
    assert.ok(a.st.sent.length >= 1);
  });
});
