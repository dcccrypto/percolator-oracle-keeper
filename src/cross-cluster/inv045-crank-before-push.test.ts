/**
 * INV-045 (wrapper integ/u13-rc23, port of upstream f6d0bc57): pushAuthMarkBatch cranks BEFORE a changed push on an exposed
 * asset more than one window behind, so the wrapper never refuses it Custom(19). Fake RPC only; nothing touches a network.
 *
 * The fake RPC runs a small model of the program rule (v16_program.rs handle_push_auth_mark + crank_accrue_asset_view):
 *   - observation crank: Custom(22) when slot_last >= clock and the staged target equals the pushed mark (nothing to do);
 *     the crank holds a changed target back while the asset is exposed and more than one window behind; it accrues
 *     min(window, clock - slot_last);
 *   - PushAuthMark: Custom(19) when mark != staged target && exposed && clock - slot_last > window.
 * So every "sent" assertion below is also an "accepted by the rule at the landing slot" assertion.
 *
 * This file imports only exports that exist on the base (ee5713d), so on the base it runs and FAILS by assertion (the base
 * never cranks before a push): see ~/audit2/inv045/logs/keeper-newtests-on-base.log.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import {
  getQuarantinedMarkets,
  getSoloMarkets,
  pushAuthMarkBatch,
  pushLandingStats,
  reconcilePushOutcomes,
  resetPushLandingState,
  WRAPPER_PROGRAM_ID,
} from "./auth-mark-pusher.ts";
import { buildCommitCrankIx, resetCommitCrankState, setClockKeeperWakeForTests, setCommitCrankConfig } from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";
import { simInstructions } from "./sim-tx-test-helper.ts";

const here = dirname(fileURLToPath(import.meta.url));
const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
/** Offsets in the real sol-4107.b64 (4107-B / variant D): maxDt/target/slotLast as SOL_OFF in commit-crank.test.ts, OI read as 555540 per side. */
const OFF = { maxDt: 742, target: 2423, slotLast: 2447, oiLong: 2695, oiShort: 2711 } as const;
const TARGET = 55_920_558n;
const NEW_MARK = 56_000_000n; // the price pushed (lotExp 0 on this market: the mark is the price)
const S0 = 600_000_000n; // slot_last
const WINDOW = 500n;

function market(p: { slotLast?: bigint; maxDt?: bigint; target?: bigint; exposed?: boolean } = {}): Uint8Array {
  const d = new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "markets-4059-4107", "sol-4107.b64"), "utf8").trim(), "base64"));
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  dv.setBigUint64(OFF.slotLast, p.slotLast ?? S0, true);
  dv.setBigUint64(OFF.maxDt, p.maxDt ?? WINDOW, true);
  dv.setBigUint64(OFF.target, p.target ?? TARGET, true);
  if (p.exposed === false) for (const o of [OFF.oiLong, OFF.oiLong + 8, OFF.oiShort, OFF.oiShort + 8]) dv.setBigUint64(o, 0n, true);
  return d;
}

interface AssetModel {
  slotLast: bigint;
  maxDt: bigint;
  target: bigint;
  markEwma: bigint;
  exposed: boolean;
}

/** The program rule over one tx's instructions at `clock` (a copy of each market's state; the bank is not mutated). */
function runModel(
  ixs: TransactionInstruction[],
  states: Map<string, AssetModel>,
  clock: bigint,
  mark: bigint,
  inv045Rule = true,
  out?: Map<string, AssetModel>,
): unknown {
  const st = new Map([...states].map(([k, v]) => [k, { ...v }]));
  if (out) for (const [k, v] of st) out.set(k, v);
  for (let i = 0; i < ixs.length; i++) {
    const ix = ixs[i];
    if (!ix.programId.equals(WRAPPER_PROGRAM_ID)) continue;
    const a = st.get(ix.keys[1].pubkey.toBase58());
    if (!a) continue;
    if (ix.data[0] === 63) {
      if (inv045Rule && mark !== a.target && a.exposed && clock - a.slotLast > a.maxDt) return { InstructionError: [i, { Custom: 19 }] };
      a.markEwma = mark;
    } else {
      if (a.slotLast >= clock && a.target === a.markEwma) return { InstructionError: [i, { Custom: 22 }] };
      const held = a.target !== a.markEwma && a.exposed && clock - a.slotLast > a.maxDt;
      if (clock > a.slotLast) a.slotLast = clock - a.slotLast > a.maxDt ? a.slotLast + a.maxDt : clock;
      if (!held) a.target = a.markEwma;
    }
  }
  return null;
}

const shapeOf = (ixs: TransactionInstruction[]) =>
  ixs
    .filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID))
    .map((i) => (i.data[0] === 63 ? "P" : "C"))
    .join("");
const pk = () => Keypair.generate().publicKey;

/**
 * Fake devnet RPC. `accounts(addr, readNo)` serves the market bytes; `bank(simNo)` is the slot the preflight bank runs at;
 * `override(simNo, ixs)` may force an error. Each market's model state is decoded from what the last read served.
 */
function rpc(opts: {
  accounts: (addr: string, read: number) => Uint8Array;
  bank?: (sim: number) => bigint;
  override?: (sim: number, ixs: TransactionInstruction[]) => unknown;
  mark?: bigint;
  /** false = a wrapper WITHOUT INV-045 (the push rule off; the cranks behave the same). */
  inv045Rule?: boolean;
  /** the simulate call throws (RPC down): the preflight cannot validate. */
  simThrows?: boolean;
}) {
  const sims: string[] = [];
  const sent: Buffer[] = [];
  const reads: number[] = [];
  let read = 0;
  const lastServed = new Map<string, Uint8Array>();
  const modelOf = (d: Uint8Array): AssetModel => {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const t = dv.getBigUint64(OFF.target, true);
    return {
      slotLast: dv.getBigUint64(OFF.slotLast, true),
      maxDt: dv.getBigUint64(OFF.maxDt, true),
      target: t,
      markEwma: t,
      exposed: dv.getBigUint64(OFF.oiLong, true) !== 0n || dv.getBigUint64(OFF.oiShort, true) !== 0n,
    };
  };
  return {
    sims,
    sent,
    reads,
    conn: {
      async getMultipleAccountsInfo(keys: PublicKey[]) {
        read++;
        reads.push(keys.length);
        return keys.map((k) => {
          const d = opts.accounts(k.toBase58(), read);
          lastServed.set(k.toBase58(), d);
          return { data: Buffer.from(d) };
        });
      },
      async simulateTransaction(tx: unknown) {
        const ixs = simInstructions(tx);
        sims.push(shapeOf(ixs));
        if (opts.simThrows) throw new Error("fetch failed");
        const n = sims.length;
        const slot = opts.bank ? opts.bank(n) : S0;
        const forced = opts.override?.(n, ixs);
        const states = new Map([...lastServed].map(([k, d]) => [k, modelOf(d)]));
        const err = forced !== undefined ? forced : runModel(ixs, states, slot, opts.mark ?? NEW_MARK, opts.inv045Rule ?? true);
        return { context: { slot: Number(slot) }, value: { err, logs: [] } };
      },
      async sendRawTransaction(raw: Buffer | Uint8Array) {
        sent.push(Buffer.from(raw));
        return "sig" + sent.length;
      },
    },
  };
}

const cfgOf = (anchors: Map<string, PublicKey>, over: Partial<CommitCrankConfig> = {}): CommitCrankConfig => ({
  commitOnPush: true,
  clockKeeper: false,
  anchors,
  tickMs: 2000,
  catchupSlots: 60n,
  commitLagAlertSlots: 25n,
  clockLagAlertSlots: 150n,
  commitCooldownMs: 300_000,
  dryRun: false,
  ...over,
});
const input = (m: PublicKey, price: bigint = NEW_MARK, held = false) => ({ marketAddress: m.toBase58(), assetIndex: 0, priceE6: price, ...(held ? { held: true } : {}) });
const sentShape = (raw: Buffer) => shapeOf(Transaction.from(raw).instructions);
const cuLimit = (raw: Buffer) => {
  const cb = Transaction.from(raw).instructions.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2)!;
  return cb.data.readUInt32LE(1);
};
/** The model run on what was SENT, at a landing slot later than the read. */
const acceptedAt = (raw: Buffer, data: Uint8Array, m: PublicKey, clock: bigint, mark = NEW_MARK, out?: Map<string, AssetModel>) => {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const t = dv.getBigUint64(OFF.target, true);
  const st: AssetModel = {
    slotLast: dv.getBigUint64(OFF.slotLast, true),
    maxDt: dv.getBigUint64(OFF.maxDt, true),
    target: t,
    markEwma: t,
    exposed: dv.getBigUint64(OFF.oiLong, true) !== 0n,
  };
  return runModel(Transaction.from(raw).instructions, new Map([[m.toBase58(), st]]), clock, mark, true, out);
};

describe("INV-045: crank before a changed push on an exposed asset more than one window behind", () => {
  let savedSlack: string | undefined;
  beforeEach(() => {
    resetCommitCrankState();
    resetPushLandingState();
    savedSlack = process.env.KEEPER_INV045_SLACK_SLOTS;
    delete process.env.KEEPER_INV045_SLACK_SLOTS;
  });
  afterEach(() => {
    if (savedSlack === undefined) delete process.env.KEEPER_INV045_SLACK_SLOTS;
    else process.env.KEEPER_INV045_SLACK_SLOTS = savedSlack;
    setClockKeeperWakeForTests(null);
  });

  it("(a) lag > window: [ComputeBudget, k catch-up cranks (residual <= window - slack), push, commit crank]; the mark takes effect in the push slot", async () => {
    const m = pk();
    const anchor = pk();
    const keeper = Keypair.generate();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    const data = market();
    const nowSlot = S0 + 1234n; // 1234 behind, window 500, slack 16: ceil((1234 - 484) / 500) = 2 cranks leave 234
    const f = rpc({ accounts: () => data, bank: () => nowSlot });
    const res = await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], nowSlot, BLOCKHASH, false);
    assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
    assert.equal(f.sent.length, 1);
    const raw = f.sent[0];
    assert.equal(sentShape(raw), "CCPC", "2 catch-up cranks, the push, then its commit crank");
    const tx = Transaction.from(raw);
    assert.ok(tx.instructions[0].programId.equals(ComputeBudgetProgram.programId), "ix 0 is still ComputeBudget");
    const want = buildCommitCrankIx(keeper.publicKey, m, anchor);
    const wrapper = tx.instructions.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID));
    for (const c of [wrapper[0], wrapper[1], wrapper[3]]) {
      assert.equal(Buffer.from(c.data).toString("hex"), Buffer.from(want.data).toString("hex"), "observation crank on the anchor");
      assert.deepEqual(c.keys.map((k) => k.pubkey.toBase58()), want.keys.map((k) => k.pubkey.toBase58()));
    }
    assert.equal(cuLimit(raw), 200_000 + 60_000 + 2 * 45_000, "CU: push + commit + 2 catch-up cranks");
    // accepted landing up to 266 slots after the read (>= the 16-slot slack); the commit crank then applies the pushed mark
    // to the residual lag IN THE PUSH SLOT (staged target = mark, slot_last = landing), which crank-to-clock would not.
    for (const landing of [nowSlot, nowSlot + 16n, nowSlot + 266n]) {
      const out = new Map<string, AssetModel>();
      assert.equal(acceptedAt(raw, data, m, landing, NEW_MARK, out), null, `accepted landing at +${landing - nowSlot}`);
      assert.equal(out.get(m.toBase58())!.target, NEW_MARK, "the commit crank staged the pushed mark");
      assert.equal(out.get(m.toBase58())!.slotLast, landing, "and accrued the residual toward it in the push slot");
    }
    assert.deepEqual(acceptedAt(raw, data, m, nowSlot + 267n), { InstructionError: [3, { Custom: 19 }] }, "not later: the push is ix 3");
    // control: the base layout [push, commit] is refused by the same rule
    const plain = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), wrapper[2], wrapper[3]);
    assert.deepEqual(runModel(plain.instructions, new Map([[m.toBase58(), { slotLast: S0, maxDt: WINDOW, target: TARGET, markEwma: TARGET, exposed: true }]]), nowSlot, NEW_MARK), {
      InstructionError: [1, { Custom: 19 }],
    });
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()));
  });

  it("(a) HELD push with KEEPER_COMMIT_ON_PUSH off (anchor configured): cranks first, the HELD push, and the commit crank anyway", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]]), { commitOnPush: false }));
    const data = market();
    const nowSlot = S0 + 1001n; // ceil((1001 - 484) / 500) = 2 cranks
    const f = rpc({ accounts: () => data, bank: () => nowSlot });
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, NEW_MARK, true)], nowSlot, BLOCKHASH, false);
    assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
    assert.equal(sentShape(f.sent[0]), "CCPC", "a catch-up tx always ends with the commit crank");
    const push = Transaction.from(f.sent[0]).instructions.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID))[2];
    assert.equal(push.data[0], 63);
    assert.equal(push.data.length, 36, "the HELD form (35 B + HELD byte)");
    assert.equal(cuLimit(f.sent[0]), 200_000 + 60_000 + 2 * 45_000);
    // control: the same market, flag off, within the window: no crank at all (flag-off bytes unchanged)
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]]), { commitOnPush: false }));
    const g = rpc({ accounts: () => data, bank: () => S0 + 10n });
    await pushAuthMarkBatch(g.conn as never, Keypair.generate(), [input(m, NEW_MARK, true)], S0 + 10n, BLOCKHASH, false);
    assert.deepEqual(g.sent.map(sentShape), ["P"]);
    assert.equal(acceptedAt(f.sent[0], data, m, nowSlot + 10n), null);
  });

  it("(b) no extra crank when within one window, not exposed, or the same mark — each against a control that does crank", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const run = async (data: Uint8Array, nowSlot: bigint, price = NEW_MARK) => {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      const f = rpc({ accounts: () => data, bank: () => nowSlot, mark: price });
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, price)], nowSlot, BLOCKHASH, false);
      assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
      return f.sent.map(sentShape);
    };
    assert.deepEqual(await run(market(), S0 + 1234n), ["CCPC"], "control: exposed, changed, 1234 behind");
    assert.deepEqual(await run(market(), S0 + WINDOW - 16n), ["PC"], "within the window minus the 16-slot landing slack");
    assert.deepEqual(await run(market(), S0 + 10n), ["PC"], "a few slots behind");
    assert.deepEqual(await run(market({ exposed: false }), S0 + 1234n), ["PC"], "no effective OI: never refused");
    assert.deepEqual(await run(market(), S0 + 1234n, TARGET), ["P"], "same mark as the staged target: never refused (and nothing to commit)");
  });

  it("(b) crank-count boundary: lag + 16 > window cranks once; each window more adds one; slack 0 is the exact rule; window <= slack cranks to the clock", async () => {
    const m = pk();
    const once = async (nowSlot: bigint) => {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      const f = rpc({ accounts: () => market(), bank: () => nowSlot });
      await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
      return sentShape(f.sent[0]);
    };
    assert.equal(await once(S0 + WINDOW - 16n), "PC");
    assert.equal(await once(S0 + WINDOW - 15n), "CPC");
    assert.equal(await once(S0 + WINDOW - 16n + WINDOW), "CPC", "984 behind: one crank leaves exactly 484");
    assert.equal(await once(S0 + WINDOW - 15n + WINDOW), "CCPC", "985 behind: one crank would leave 485");
    process.env.KEEPER_INV045_SLACK_SLOTS = "0";
    assert.equal(await once(S0 + WINDOW), "PC", "lag == window is within one window");
    assert.equal(await once(S0 + WINDOW + 1n), "CPC", "501 behind: one crank leaves 1");
    process.env.KEEPER_INV045_SLACK_SLOTS = "600"; // window 500 <= slack: no residual to leave, crank to the clock
    assert.equal(await once(S0 + 10n), "CPC", "10 behind: at risk under a 600-slot slack, ceil(10 / 500) = 1");
    assert.equal(await once(S0 + 1234n), "CCCPC", "1234 behind: ceil(1234 / 500) = 3, to the clock");
  });

  it("(c) Custom(19) in preflight: INV-045 (lag at the bank slot > window) is retried with catch-up first; within the window it is the sequence race (nonce bump, no crank)", async () => {
    // INV-045 half: the read (nowSlot) is within the window, the preflight bank is 650 slots past slot_last.
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const data = market();
    const nowSlot = S0 + 400n;
    const bank = S0 + 650n;
    const f = rpc({ accounts: () => data, bank: () => bank });
    for (let cycle = 0; cycle < 4; cycle++) {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      const before = f.sent.length;
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
      assert.deepEqual(res.pushedMarkets, [m.toBase58()], `cycle ${cycle}: pushed`);
      assert.equal(f.sent.length, before + 1);
      assert.equal(sentShape(f.sent[f.sent.length - 1]), "CPC", "planned at the bank slot: ceil((650 - 484) / 500) = 1 crank before the push, commit after");
    }
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()), "never a strike");
    // Sequence-race half: within the window at the bank; the first preflight answers 19 (our own nonce raced), the retry passes.
    const r = pk();
    setCommitCrankConfig(cfgOf(new Map([[r.toBase58(), pk()]])));
    const g = rpc({ accounts: () => market(), bank: () => S0 + 10n, override: (n) => (n === 1 ? { InstructionError: [1, { Custom: 19 }] } : undefined) });
    const res = await pushAuthMarkBatch(g.conn as never, Keypair.generate(), [input(r)], S0 + 10n, BLOCKHASH, false);
    assert.deepEqual(res.pushedMarkets, [r.toBase58()]);
    assert.deepEqual(g.sims, ["PC", "PC"], "same layout retried, no catch-up crank");
    const seqOf = (raw: Buffer) => Transaction.from(raw).instructions.find((i) => i.programId.equals(WRAPPER_PROGRAM_ID) && i.data[0] === 63)!.data.readBigUInt64LE(27);
    assert.equal(seqOf(g.sent[0]), 627_473n, "the retry proposes one above the refused nonce 627472 (the race path)");
  });

  it("(c) a batch: the INV-045-refused market is split off and sent alone with its cranks; the healthy one goes in the batch", async () => {
    const [m1, m2] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[m1.toBase58(), pk()], [m2.toBase58(), pk()]]), { commitOnPush: false }));
    const behind = market(); // slot_last S0
    const fresh = market({ slotLast: S0 + 600n });
    const nowSlot = S0 + 450n; // m1 within window at the read
    const bank = S0 + 700n; // m1 200 past the window at the bank, m2 100 behind
    const f = rpc({ accounts: (a) => (a === m1.toBase58() ? behind : fresh), bank: () => bank });
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m1), input(m2)], nowSlot, BLOCKHASH, false);
    assert.deepEqual(new Set(res.pushedMarkets), new Set([m1.toBase58(), m2.toBase58()]));
    const byMarket = new Map(f.sent.map((raw) => [Transaction.from(raw).instructions.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID) && i.data[0] === 63)[0].keys[1].pubkey.toBase58(), sentShape(raw)]));
    assert.equal(byMarket.get(m2.toBase58()), "P", "healthy market: plain push, batch of one after the split");
    assert.equal(byMarket.get(m1.toBase58()), "CPC", "ceil((700 - 484) / 500) = 1 crank, alone, commit crank even with the flag off");
    assert.ok(!getQuarantinedMarkets().includes(m1.toBase58()));
  });

  it("(c) a catch-up crank refused in preflight (another crank landed first) is re-planned from a fresh read, never struck", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const nowSlot = S0 + 1234n;
    // read 1: 1234 behind; every later read: caught up to the read slot by someone else
    const f = rpc({
      accounts: (_a, read) => (read === 1 ? market() : market({ slotLast: nowSlot })),
      bank: () => nowSlot,
      override: (n) => (n === 1 ? { InstructionError: [2, { Custom: 22 }] } : undefined),
    });
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
    assert.equal(f.sims[0], "CCPC", "the catch-up was planned from the first read");
    assert.equal(f.sims[f.sims.length - 1], "PC", "re-planned: nothing left to catch up");
    assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
    assert.equal(sentShape(f.sent[0]), "PC");
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()));
  });

  it("(c) landed reverts: Custom(19) at the push past one window and a revert at a catch-up crank are INV-045, never SOLO; a plain landed 19 still is", async () => {
    const m = pk();
    const nowSlot = S0 + 1234n;
    const f = rpc({ accounts: () => market(), bank: () => nowSlot });
    const keeper = Keypair.generate();
    for (let i = 0; i < 2; i++) {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], nowSlot, BLOCKHASH, false);
    }
    assert.deepEqual(f.sent.map(sentShape), ["CCPC", "CCPC"]);
    // tx 1 landed far past the window (slot_last after 2 cranks is S0 + 1000): refused at the push (ix 3); tx 2 at a catch-up crank (ix 2)
    const landedTooLate = { err: { InstructionError: [3, { Custom: 19 }] }, slot: Number(S0 + 1000n + WINDOW + 1n) };
    const raced = { err: { InstructionError: [2, { Custom: 22 }] }, slot: Number(nowSlot + 3n) };
    const statuses: Record<string, unknown> = { sig1: landedTooLate, sig2: raced };
    await reconcilePushOutcomes({ getSignatureStatuses: async (s: string[]) => ({ value: s.map((x) => statuses[x] ?? null) }) } as never, Date.now() + 10_000);
    assert.equal((pushLandingStats as Record<string, number>).inv045Reverts, 1);
    assert.equal((pushLandingStats as Record<string, number>).catchupCrankReverts, 1);
    assert.equal(pushLandingStats.otherReverts, 0);
    assert.ok(!getSoloMarkets().includes(m.toBase58()), "INV-045 landed reverts are not SOLO strikes");
    // control: a plain push (within the window) whose landed Custom(19) nothing explains is still a real revert, SOLO after 2
    resetPushLandingState();
    const r = pk();
    const g = rpc({ accounts: () => market(), bank: () => S0 + 10n });
    for (let i = 0; i < 2; i++) {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[r.toBase58(), pk()]])));
      await pushAuthMarkBatch(g.conn as never, keeper, [input(r, NEW_MARK + BigInt(i))], S0 + 10n, BLOCKHASH, false);
    }
    assert.deepEqual(g.sent.map(sentShape), ["PC", "PC"]);
    const plain = { err: { InstructionError: [1, { Custom: 19 }] }, slot: Number(S0 + 14n) };
    await reconcilePushOutcomes({ getSignatureStatuses: async (s: string[]) => ({ value: s.map(() => plain) }) } as never, Date.now() + 10_000);
    assert.equal(pushLandingStats.otherReverts, 2);
    assert.ok(getSoloMarkets().includes(r.toBase58()));
  });

  it("(d) CU / crank budget: 25 cranks + push + commit fit (<= 1.4M CU, <= 1232 B), flag on or off; 26 wake the clock keeper and are deferred on refusal", async () => {
    const wakes: number[] = [];
    const m = pk();
    const go = async (cranksNeeded: bigint, commitOnPush: boolean, inv045Rule = true) => {
      resetCommitCrankState();
      setClockKeeperWakeForTests((ms) => wakes.push(ms));
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]]), { commitOnPush }));
      const nowSlot = S0 + 484n + (cranksNeeded - 1n) * WINDOW + 1n; // ceil((lag - 484) / 500) = cranksNeeded
      const f = rpc({ accounts: () => market(), bank: () => nowSlot, inv045Rule });
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
      return { f, res, nowSlot };
    };
    const a = await go(25n, true);
    assert.equal(a.f.sent.length, 1, "25 cranks: sent");
    assert.equal(sentShape(a.f.sent[0]), "C".repeat(25) + "PC");
    assert.equal(cuLimit(a.f.sent[0]), 200_000 + 60_000 + 25 * 45_000);
    assert.ok(cuLimit(a.f.sent[0]) <= 1_400_000);
    assert.ok(a.f.sent[0].length <= 1232, `tx size ${a.f.sent[0].length}`);
    assert.equal(acceptedAt(a.f.sent[0], market(), m, a.nowSlot + 10n), null);
    const b = await go(26n, true);
    assert.deepEqual(b.f.sims, ["PC"], "26 do not fit: the push is only preflighted, alone, without cranks");
    assert.equal(b.f.sent.length, 0, "refused in preflight: deferred, not sent blind");
    assert.ok(b.res.skippedMarkets.includes(m.toBase58()));
    assert.deepEqual((b.res as { inv045DeferredMarkets?: string[] }).inv045DeferredMarkets, [m.toBase58()]);
    assert.ok(wakes.includes(0), "the clock keeper is woken to catch the backlog up");
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()));
    const c = await go(25n, false);
    assert.equal(sentShape(c.f.sent[0]), "C".repeat(25) + "PC", "flag off: the same tx, commit crank included");
    assert.equal(cuLimit(c.f.sent[0]), 200_000 + 60_000 + 25 * 45_000);
    const d = await go(26n, false);
    assert.equal(d.f.sent.length, 0, "flag off: the commit crank is reserved too, so 26 do not fit");
    // a wrapper WITHOUT INV-045 accepts the same 26-window push: it is sent (alone), exactly as the base would
    const old = await go(26n, true, false);
    assert.deepEqual(old.f.sent.map(sentShape), ["PC"]);
  });

  it("(d) no anchor: a push the read says would be refused goes alone and only on a validated clean preflight; refused -> deferred, never struck", async () => {
    const [m, h] = [pk(), pk()];
    setCommitCrankConfig(cfgOf(new Map([[pk().toBase58(), pk()]]))); // another market's anchor only
    const behind = market();
    const near = market({ slotLast: S0 + 1200n });
    const nowSlot = S0 + 1234n;
    for (let cycle = 0; cycle < 4; cycle++) {
      const f = rpc({ accounts: (a) => (a === m.toBase58() ? behind : near), bank: () => nowSlot });
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m), input(h)], nowSlot, BLOCKHASH, false);
      assert.deepEqual(res.pushedMarkets, [h.toBase58()], "the healthy market is pushed");
      assert.deepEqual(res.skippedMarkets, [m.toBase58()]);
      assert.deepEqual((res as { inv045DeferredMarkets?: string[] }).inv045DeferredMarkets, [m.toBase58()]);
      assert.deepEqual(f.sent.map(sentShape), ["P"]);
      const pushed = Transaction.from(f.sent[0]).instructions.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID)).map((i) => i.keys[1].pubkey.toBase58());
      assert.deepEqual(pushed, [h.toBase58()], "the at-risk push never shares a tx with another market");
    }
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()), "a refused at-risk push is never a strike");
    // preflight cannot run (RPC down): not sent blind; the healthy one still goes (unvalidated, as before)
    const down = rpc({ accounts: (a) => (a === m.toBase58() ? behind : near), bank: () => nowSlot, simThrows: true });
    const r = await pushAuthMarkBatch(down.conn as never, Keypair.generate(), [input(m), input(h)], nowSlot, BLOCKHASH, false);
    assert.deepEqual(r.pushedMarkets, [h.toBase58()]);
    assert.equal(down.sent.length, 1);
    // a wrapper without INV-045 accepts it: sent alone
    const old = rpc({ accounts: () => behind, bank: () => nowSlot, inv045Rule: false });
    const o = await pushAuthMarkBatch(old.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
    assert.deepEqual(o.pushedMarkets, [m.toBase58()]);
    assert.deepEqual(old.sent.map(sentShape), ["P"]);
    // within the window it is pushed as before
    const g = rpc({ accounts: () => market(), bank: () => S0 + 10n });
    const ok = await pushAuthMarkBatch(g.conn as never, Keypair.generate(), [input(m)], S0 + 10n, BLOCKHASH, false);
    assert.deepEqual(ok.pushedMarkets, [m.toBase58()]);
    assert.deepEqual(g.sent.map(sentShape), ["P"]);
  });
});
