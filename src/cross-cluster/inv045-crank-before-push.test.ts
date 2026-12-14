/**
 * INV-045 (wrapper integ/u13-rc23, port of upstream f6d0bc57): pushAuthMarkBatch cranks BEFORE a changed push on an exposed
 * asset more than one window behind, so the wrapper never refuses it Custom(19). Fake RPC only; nothing touches a network.
 *
 * The fake RPC runs a small model of the program (v16_program.rs handle_push_auth_mark, the tag-5 decode and
 * handle_permissionless_crank's observation pass), per (market, asset), the asset read from the instruction bytes:
 *   - PLAIN observation crank (tag 5, no trailing byte): Custom(22) when every hinted asset is at the clock and its staged target
 *     equals the pushed mark (nothing to do); else each hinted asset accrues min(window, clock - slot_last), and its staged target
 *     takes the pushed mark unless the asset is exposed and was more than one window behind (held back);
 *   - CATCH-UP crank (tag 5 + trailing flag byte 1, round 2): the observation pass only: each hinted asset accrues
 *     min(window, clock - slot_last); never stages, never Custom(22) (a no-op at the clock); a flag other than 1 or no hint ->
 *     InvalidInstructionData;
 *   - PushAuthMark (tag 63; asset u16 @1, mark u64 @19): Custom(19) when mark != staged target && exposed && clock - slot_last > window.
 *   - a "pre-INV-045 wrapper" (inv045Rule false): no push rule, and the flag byte is InvalidInstructionData (the flag ships
 *     with INV-045).
 * So every "sent" assertion below is also an "accepted by the rule at the landing slot" assertion. Sends with
 * skipPreflight false (the catch-up-only tx) are preflighted by the fake at the bank slot and throw like web3.js when refused.
 *
 * Round-2-only exports are read through a namespace import, so this file loads on round 1 (418e5513) and fails there by
 * assertion, test by test (see ~/audit2/inv045r2/logs/keeper-tw-r1.log).
 */
import { describe, it, beforeEach, afterEach, mock } from "node:test";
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
import * as pusher from "./auth-mark-pusher.ts";
import { buildCommitCrankIx, resetCommitCrankState, setClockKeeperWakeForTests, setCommitCrankConfig } from "./commit-crank.ts";
import type { CommitCrankConfig } from "./commit-crank.ts";
import { detectLayout, engineSlotBase } from "./market-layout.ts";
import { bindObservationRegistry } from "./multi-asset.ts";
import type { MarketEntry } from "./registry.ts";
import { simInstructions } from "./sim-tx-test-helper.ts";

const here = dirname(fileURLToPath(import.meta.url));
const BLOCKHASH = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 };
/** Offsets in the real sol-4107.b64 (4107-B / variant D): maxDt/target/slotLast as SOL_OFF in commit-crank.test.ts, OI read as 555540 per side. */
const OFF = { maxDt: 742, target: 2423, slotLast: 2447, oiLong: 2695, oiShort: 2711 } as const;
const TARGET = 55_920_558n;
const NEW_MARK = 56_000_000n; // the price pushed (lotExp 0 on this market: the mark is the price)
const S0 = 600_000_000n; // slot_last
const WINDOW = 500n;
const SLACK = 24n; // KEEPER_INV045_SLACK_SLOTS default (round 2)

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
/** Model state of every asset of every market, keyed `${market}#${asset}`. */
type States = Map<string, AssetModel>;
const keyOf = (m: string | PublicKey, asset: number) => `${typeof m === "string" ? m : m.toBase58()}#${asset}`;

/** Byte offsets of one asset (the keeper's layout table, cross-checked against real bytes in market-layout / inv045-catchup tests). */
function assetOffsets(d: Uint8Array): { window: number; slots: Array<{ slotLast: number; target: number; oiLong: number; oiShort: number }> } | null {
  const det = detectLayout(d);
  if (!det.known) return null;
  const L = det.layout;
  const slots = [];
  for (let i = 0; i < det.slots; i++) {
    const e = engineSlotBase(L, i);
    slots.push({ slotLast: e + L.asset.slotLast, target: e + L.asset.rawOracleTargetPrice, oiLong: e + L.asset.oiEffLong, oiShort: e + L.asset.oiEffShort });
  }
  return { window: L.groupOff + L.header.maxAccrualDtSlots, slots };
}

/** Decode every asset of `addr`'s bytes into `into` (markEwma = staged target: no pending push). */
function statesOf(addr: string, d: Uint8Array, into: States = new Map()): States {
  const o = assetOffsets(d);
  if (!o) return into;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const u64 = (x: number) => dv.getBigUint64(x, true);
  o.slots.forEach((a, i) => {
    const t = u64(a.target);
    into.set(keyOf(addr, i), {
      slotLast: u64(a.slotLast),
      maxDt: u64(o.window),
      target: t,
      markEwma: t,
      exposed: u64(a.oiLong) !== 0n || u64(a.oiLong + 8) !== 0n || u64(a.oiShort) !== 0n || u64(a.oiShort + 8) !== 0n,
    });
  });
  return into;
}

/** Tag-5 decode: the hinted assets and the trailing bytes after them (round 2: one flag byte = the catch-up crank). */
function crankOf(data: Uint8Array): { hints: number[]; trailing: number[] } {
  const n = data[9];
  const hints: number[] = [];
  for (let i = 0; i < n; i++) hints.push(data[10 + 3 * i] | (data[11 + 3 * i] << 8));
  return { hints, trailing: [...data.subarray(10 + 3 * n)] };
}

/** The program rule over one tx's instructions at `clock` (on a copy of `states`; `out` receives the copy). */
function runModel(ixs: TransactionInstruction[], states: States, clock: bigint, inv045Rule = true, out?: States): unknown {
  const st: States = new Map([...states].map(([k, v]) => [k, { ...v }]));
  if (out) for (const [k, v] of st) out.set(k, v);
  const accrue = (a: AssetModel) => {
    if (clock > a.slotLast) a.slotLast = clock - a.slotLast > a.maxDt ? a.slotLast + a.maxDt : clock;
  };
  for (let i = 0; i < ixs.length; i++) {
    const ix = ixs[i];
    if (!ix.programId.equals(WRAPPER_PROGRAM_ID)) continue;
    const m = ix.keys[1].pubkey.toBase58();
    const data = Buffer.from(ix.data);
    if (data[0] === 63) {
      const a = st.get(keyOf(m, data.readUInt16LE(1)));
      if (!a) continue;
      const mark = data.readBigUInt64LE(19);
      if (inv045Rule && mark !== a.target && a.exposed && clock - a.slotLast > a.maxDt) return { InstructionError: [i, { Custom: 19 }] };
      a.markEwma = mark;
      continue;
    }
    if (data[0] !== 5) continue;
    const c = crankOf(data);
    const assets = c.hints.map((h) => st.get(keyOf(m, h))).filter((a): a is AssetModel => a !== undefined);
    if (c.trailing.length > 0) {
      // the catch-up crank: only a wrapper with INV-045 decodes the flag
      if (!inv045Rule || c.trailing.length !== 1 || c.trailing[0] !== 1 || c.hints.length === 0) return { InstructionError: [i, "InvalidInstructionData"] };
      for (const a of assets) accrue(a);
      continue;
    }
    if (assets.every((a) => a.slotLast >= clock && a.target === a.markEwma)) return { InstructionError: [i, { Custom: 22 }] };
    for (const a of assets) {
      const held = a.target !== a.markEwma && a.exposed && clock - a.slotLast > a.maxDt;
      accrue(a);
      if (!held) a.target = a.markEwma;
    }
  }
  return null;
}

const wrapperIxs = (ixs: TransactionInstruction[]) => ixs.filter((i) => i.programId.equals(WRAPPER_PROGRAM_ID));
/** "P" push, "C" any observation crank (plain or catch-up): the shape the round-1 tests assert. */
const shapeOf = (ixs: TransactionInstruction[]) =>
  wrapperIxs(ixs)
    .map((i) => (i.data[0] === 63 ? "P" : "C"))
    .join("");
/** Round 2: "P" push, "C" plain crank, "K" catch-up crank (trailing flag byte). */
const flagShapeOf = (ixs: TransactionInstruction[]) =>
  wrapperIxs(ixs)
    .map((i) => (i.data[0] === 63 ? "P" : crankOf(i.data).trailing.length > 0 ? "K" : "C"))
    .join("");
const pk = () => Keypair.generate().publicKey;

/** A chain: bytes per market plus the pushed-but-uncommitted marks; a landed tx is applied to it. */
class Chain {
  readonly bytes = new Map<string, Uint8Array>();
  readonly marks = new Map<string, bigint>();
  constructor(readonly inv045Rule = true) {}
  add(addr: string, d: Uint8Array): this {
    this.bytes.set(addr, d);
    return this;
  }
  read = (addr: string): Uint8Array => this.bytes.get(addr)!;
  states = (): States => {
    const st: States = new Map();
    for (const [a, d] of this.bytes) statesOf(a, d, st);
    for (const [k, mk] of this.marks) {
      const a = st.get(k);
      if (a) a.markEwma = mk;
    }
    return st;
  };
  /** Land `raw` at `slot`: the model's error, or null and the state written back. */
  land(raw: Buffer, slot: bigint): unknown {
    const out: States = new Map();
    const err = runModel(Transaction.from(raw).instructions, this.states(), slot, this.inv045Rule, out);
    if (err) return err;
    for (const [addr, d] of this.bytes) {
      const o = assetOffsets(d)!;
      const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
      o.slots.forEach((off, i) => {
        const a = out.get(keyOf(addr, i))!;
        dv.setBigUint64(off.slotLast, a.slotLast, true);
        dv.setBigUint64(off.target, a.target, true);
        if (a.markEwma !== a.target) this.marks.set(keyOf(addr, i), a.markEwma);
        else this.marks.delete(keyOf(addr, i));
      });
    }
    return null;
  }
}

const errText = (e: unknown): string => {
  const ie = (e as { InstructionError: [number, unknown] }).InstructionError;
  const code = ie[1] === "InvalidInstructionData" ? "invalid instruction data" : `custom program error: 0x${((ie[1] as { Custom: number }).Custom).toString(16)}`;
  return `failed to send transaction: Transaction simulation failed: Error processing Instruction ${ie[0]}: ${code}`;
};

/**
 * Fake devnet RPC. `accounts(addr, readNo)` serves the market bytes; `bank(simNo)` is the slot the preflight bank runs at;
 * `override(simNo, ixs)` may force an error. The model state is decoded from what the last read served, or `states()`.
 */
function rpc(opts: {
  accounts: (addr: string, read: number) => Uint8Array;
  bank?: (sim: number) => bigint;
  override?: (sim: number, ixs: TransactionInstruction[]) => unknown;
  /** false = a wrapper WITHOUT INV-045 (no push rule, and no catch-up flag: InvalidInstructionData). */
  inv045Rule?: boolean;
  /** the simulate call throws (RPC down): the preflight cannot validate. */
  simThrows?: boolean;
  /** model state source (a Chain); default: decoded from the bytes last served. */
  states?: () => States;
}) {
  const sims: string[] = [];
  const sent: Buffer[] = [];
  /** sends with skipPreflight false that the fake's preflight refused (not sent). */
  const refusedSends: Array<{ raw: Buffer; err: unknown }> = [];
  const sendOpts: Array<{ skipPreflight?: boolean } | undefined> = [];
  const reads: number[] = [];
  let read = 0;
  const lastServed = new Map<string, Uint8Array>();
  const states = (): States => {
    if (opts.states) return opts.states();
    const st: States = new Map();
    for (const [k, d] of lastServed) statesOf(k, d, st);
    return st;
  };
  return {
    sims,
    sent,
    refusedSends,
    sendOpts,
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
        const err = forced !== undefined ? forced : runModel(ixs, states(), slot, opts.inv045Rule ?? true);
        return { context: { slot: Number(slot) }, value: { err, logs: [] } };
      },
      async sendRawTransaction(raw: Buffer | Uint8Array, o?: { skipPreflight?: boolean }) {
        sendOpts.push(o);
        if (o && o.skipPreflight === false) {
          const err = runModel(Transaction.from(Buffer.from(raw)).instructions, states(), opts.bank ? opts.bank(sims.length + 1) : S0, opts.inv045Rule ?? true);
          if (err) {
            refusedSends.push({ raw: Buffer.from(raw), err });
            throw new Error(errText(err));
          }
        }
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
const sentFlagShape = (raw: Buffer) => flagShapeOf(Transaction.from(raw).instructions);
const cuLimit = (raw: Buffer) => {
  const cb = Transaction.from(raw).instructions.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2)!;
  return cb.data.readUInt32LE(1);
};
/** The model run on what was SENT, at a landing slot later than the read. */
const acceptedAt = (raw: Buffer, data: Uint8Array, m: PublicKey, clock: bigint, out?: States, inv045Rule = true) =>
  runModel(Transaction.from(raw).instructions, statesOf(m.toBase58(), data), clock, inv045Rule, out);
/** Catch-up cranks in a push tx (the "K"s before its push). */
const catchupsOf = (raw: Buffer) => sentFlagShape(raw).split("P")[0].length;
/** Round-2 export, read optionally: clears a "catch-up unsupported" flag left by another test (it expires 10 min after epoch). */
const clearCatchupUnsupported = () => (pusher as { noteCatchupUnsupported?: (n: number) => void }).noteCatchupUnsupported?.(0);
/** Round-2b export, read optionally: clears catch-up-only timestamps (inv045RequiredCover) and the unsupported flag. */
const resetInv045Pusher = () => (pusher as { resetInv045PusherState?: () => void }).resetInv045PusherState?.();
/** Round 2b: CU reserved per single-hint catch-up crank (INV045_CATCHUP_CRANK_CU); per extra hint + 12k. */
const KCU = 20_000;

describe("INV-045: crank before a changed push on an exposed asset more than one window behind", () => {
  let savedSlack: string | undefined;
  beforeEach(() => {
    resetCommitCrankState();
    resetPushLandingState();
    clearCatchupUnsupported();
    resetInv045Pusher();
    savedSlack = process.env.KEEPER_INV045_SLACK_SLOTS;
    delete process.env.KEEPER_INV045_SLACK_SLOTS;
  });
  afterEach(() => {
    if (savedSlack === undefined) delete process.env.KEEPER_INV045_SLACK_SLOTS;
    else process.env.KEEPER_INV045_SLACK_SLOTS = savedSlack;
    setClockKeeperWakeForTests(null);
    clearCatchupUnsupported();
  });

  // Round 2 (deliberate change): the cranks before the push carry the catch-up flag byte (tag 5 + 1); the commit crank after
  // the push stays the plain crank. Count k = ceil((1234 + 24 - 500) / 500) = 2 (round 1: ceil((1234 - 484) / 500) = 2, the same
  // here). Kept, same or stricter: shape, ix 0 ComputeBudget, the anchor's accounts, the CU, acceptance up to +266, the
  // commit crank staging the mark in the push slot, refusal at +267 (ix 3), the plain-layout control, no strike.
  it("(a) lag > window: [ComputeBudget, k catch-up cranks (flag 1), push, plain commit crank]; covers the slack; the mark takes effect in the push slot", async () => {
    const m = pk();
    const anchor = pk();
    const keeper = Keypair.generate();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    const data = market();
    const nowSlot = S0 + 1234n; // 1234 behind, window 500, slack 24: ceil((1234 + 24 - 500) / 500) = 2 catch-up cranks
    const f = rpc({ accounts: () => data, bank: () => nowSlot });
    const res = await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], nowSlot, BLOCKHASH, false);
    assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
    assert.equal(f.sent.length, 1);
    const raw = f.sent[0];
    assert.equal(sentShape(raw), "CCPC", "2 catch-up cranks, the push, then its commit crank");
    assert.equal(sentFlagShape(raw), "KKPC", "the cranks before the push are catch-up cranks; the commit crank is plain");
    const tx = Transaction.from(raw);
    assert.ok(tx.instructions[0].programId.equals(ComputeBudgetProgram.programId), "ix 0 is still ComputeBudget");
    const plainCrank = buildCommitCrankIx(keeper.publicKey, m, anchor);
    const wrapper = wrapperIxs(tx.instructions);
    const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
    for (const c of [wrapper[0], wrapper[1]]) {
      assert.equal(hex(c.data), hex(plainCrank.data) + "01", "catch-up crank = the observation crank on the anchor + flag byte 1");
      assert.deepEqual(c.keys.map((k) => k.pubkey.toBase58()), plainCrank.keys.map((k) => k.pubkey.toBase58()));
    }
    assert.equal(hex(wrapper[3].data), hex(plainCrank.data), "the commit crank after the push: plain observation crank (no flag)");
    assert.deepEqual(wrapper[3].keys.map((k) => k.pubkey.toBase58()), plainCrank.keys.map((k) => k.pubkey.toBase58()));
    // round 2b: 20k per catch-up crank (was 45k)
    assert.equal(cuLimit(raw), 200_000 + 60_000 + 2 * KCU, "CU: push + commit + 2 catch-up cranks");
    // accepted at EVERY landing delay 0..slack (stricter than round 1's three probes) and up to +266; the commit crank then
    // applies the pushed mark IN THE PUSH SLOT (staged target = mark, slot_last = landing).
    const landings = [...Array.from({ length: Number(SLACK) + 1 }, (_, d) => nowSlot + BigInt(d)), nowSlot + 266n];
    for (const landing of landings) {
      const out: States = new Map();
      assert.equal(acceptedAt(raw, data, m, landing, out), null, `accepted landing at +${landing - nowSlot}`);
      assert.equal(out.get(keyOf(m, 0))!.target, NEW_MARK, "the commit crank staged the pushed mark");
      assert.equal(out.get(keyOf(m, 0))!.slotLast, landing, "and accrued the residual toward it in the push slot");
    }
    assert.deepEqual(acceptedAt(raw, data, m, nowSlot + 267n), { InstructionError: [3, { Custom: 19 }] }, "not later: the push is ix 3");
    // control: the base layout [push, commit] is refused by the same rule
    const plain = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), wrapper[2], wrapper[3]);
    assert.deepEqual(runModel(plain.instructions, statesOf(m.toBase58(), data), nowSlot), { InstructionError: [1, { Custom: 19 }] });
    // control (round 2 model): a surplus PLAIN crank at the clock answers 22, the catch-up crank there is a no-op
    const atClock = statesOf(m.toBase58(), market({ slotLast: nowSlot }));
    assert.deepEqual(runModel(new Transaction().add(plainCrank).instructions, atClock, nowSlot), { InstructionError: [0, { Custom: 22 }] });
    assert.equal(runModel(new Transaction().add(wrapper[0]).instructions, atClock, nowSlot), null);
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
    assert.equal(cuLimit(f.sent[0]), 200_000 + 60_000 + 2 * KCU, "round 2b: 20k per catch-up crank (was 45k)");
    // control: the same market, flag off, within the window: no crank at all (flag-off bytes unchanged)
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]]), { commitOnPush: false }));
    const g = rpc({ accounts: () => data, bank: () => S0 + 10n });
    await pushAuthMarkBatch(g.conn as never, Keypair.generate(), [input(m, NEW_MARK, true)], S0 + 10n, BLOCKHASH, false);
    assert.deepEqual(g.sent.map(sentShape), ["P"]);
    assert.equal(acceptedAt(f.sent[0], data, m, nowSlot + 10n), null);
  });

  // Round 2 (deliberate change): the landing slack is 24 (was 16), so "within" is lag + 24 <= window. Same property otherwise.
  it("(b) no extra crank when within one window, not exposed, or the same mark — each against a control that does crank", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const run = async (data: Uint8Array, nowSlot: bigint, price = NEW_MARK) => {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      const f = rpc({ accounts: () => data, bank: () => nowSlot });
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, price)], nowSlot, BLOCKHASH, false);
      assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
      for (const raw of f.sent) for (let d = 0n; d <= SLACK; d++) assert.equal(acceptedAt(raw, data, m, nowSlot + d), null, `accepted at +${d}`);
      return f.sent.map(sentFlagShape);
    };
    assert.deepEqual(await run(market(), S0 + 1234n), ["KKPC"], "control: exposed, changed, 1234 behind");
    assert.deepEqual(await run(market(), S0 + WINDOW - SLACK), ["PC"], "within the window minus the 24-slot landing slack");
    assert.deepEqual(await run(market(), S0 + WINDOW - SLACK + 1n), ["KPC"], "control: one slot more needs a catch-up crank");
    assert.deepEqual(await run(market(), S0 + 10n), ["PC"], "a few slots behind");
    assert.deepEqual(await run(market({ exposed: false }), S0 + 1234n), ["PC"], "no effective OI: never refused");
    assert.deepEqual(await run(market(), S0 + 1234n, TARGET), ["P"], "same mark as the staged target: never refused (and nothing to commit)");
  });

  // Round 2 (deliberate change): k = ceil(max(0, lag + slack - window) / window) with slack 24, so the boundaries move by 8
  // (476 / 477, 976 / 977). Slack 0 is still the exact rule. Round 1's "window <= slack cranks to the clock" is now "covers the
  // slack" (600 + lag - 500): for these two lags the counts happen to be the same (1 and 3).
  it("(b) crank-count boundary: lag + 24 > window cranks once; each window more adds one; slack 0 is the exact rule; a slack above the window covers it", async () => {
    const m = pk();
    const once = async (nowSlot: bigint) => {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      const f = rpc({ accounts: () => market(), bank: () => nowSlot });
      await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
      return sentFlagShape(f.sent[0]);
    };
    assert.equal(await once(S0 + WINDOW - 24n), "PC");
    assert.equal(await once(S0 + WINDOW - 23n), "KPC");
    assert.equal(await once(S0 + WINDOW - 24n + WINDOW), "KPC", "976 behind: one crank covers 976 + 24 - 500 = 500 exactly");
    assert.equal(await once(S0 + WINDOW - 23n + WINDOW), "KKPC", "977 behind: one crank would leave 501 at +24");
    process.env.KEEPER_INV045_SLACK_SLOTS = "0";
    assert.equal(await once(S0 + WINDOW), "PC", "lag == window is within one window");
    assert.equal(await once(S0 + WINDOW + 1n), "KPC", "501 behind: one crank leaves 1");
    process.env.KEEPER_INV045_SLACK_SLOTS = "600";
    assert.equal(await once(S0 + 10n), "KPC", "10 behind: at risk under a 600-slot slack, ceil((10 + 600 - 500) / 500) = 1");
    assert.equal(await once(S0 + 1234n), "KKKPC", "1234 behind: ceil((1234 + 600 - 500) / 500) = 3");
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

  // Round 2 / 2b (deliberate changes): one push tx carries 40 catch-up cranks (20k CU each, MAX_CATCHUP_CRANKS); a push that
  // wants more goes with 40 only if they cover the FULL slack (inv045RequiredCover; the 8-slot relaxation right after a
  // catch-up-only tx: (v)); else it is a backlog: a preflighted catch-up-only tx goes now and the push is not sent blind. On a
  // wrapper without INV-045 the catch-up flag is refused and the push goes alone with its plain commit crank.
  // Kept: the max cranks + push + commit fit (CU and bytes), flag on or off; the commit crank is always in a catch-up tx; the
  // backlog push is only preflighted alone and not sent when refused; the clock keeper is woken; never a strike.
  it("(d) CU / crank budget: 40 catch-up cranks + push + commit fit (<= 1.4M CU, <= 1232 B), flag on or off; wanting more than 40 without full-slack cover is a backlog", async () => {
    const wakes: number[] = [];
    const m = pk();
    /** lag at which the planner wants exactly `n` cranks (slack 24, window 500): n x 500 - 23. */
    const lagFor = (n: bigint) => n * WINDOW - 23n;
    const go = async (lag: bigint, commitOnPush: boolean, inv045Rule = true) => {
      resetCommitCrankState();
      resetInv045Pusher();
      setClockKeeperWakeForTests((ms) => wakes.push(ms));
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]]), { commitOnPush }));
      const nowSlot = S0 + lag;
      const f = rpc({ accounts: () => market(), bank: () => nowSlot, inv045Rule });
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
      return { f, res, nowSlot };
    };
    const a = await go(lagFor(40n), true);
    assert.equal(a.f.sent.length, 1, "40 cranks: sent");
    assert.equal(sentFlagShape(a.f.sent[0]), "K".repeat(40) + "PC");
    assert.equal(cuLimit(a.f.sent[0]), 200_000 + 60_000 + 40 * KCU);
    assert.ok(cuLimit(a.f.sent[0]) <= 1_400_000);
    assert.ok(a.f.sent[0].length <= 1232, `tx size ${a.f.sent[0].length}`);
    for (let d = 0n; d <= SLACK; d++) assert.equal(acceptedAt(a.f.sent[0], market(), m, a.nowSlot + d), null, `want 40: accepted at +${d}`);
    // wants 41: 40 cover 20500 - 20477 = 23 < 24: backlog (round 2 sent 25 while they covered >= 8)
    const b = await go(lagFor(41n), true);
    assert.deepEqual(b.f.sims, ["PC"], "the push is only preflighted, alone, without cranks");
    assert.equal(b.f.sent.filter((r) => sentShape(r).includes("P")).length, 0, "refused in preflight: deferred, not sent blind");
    assert.equal(b.f.sent.length, 1, "a catch-up-only tx is sent instead");
    assert.equal(sentFlagShape(b.f.sent[0]), "K".repeat(40), "only catch-up cranks, 40 of them");
    assert.equal(b.f.sendOpts[0]?.skipPreflight, false, "the catch-up-only tx is preflighted");
    assert.ok(b.res.skippedMarkets.includes(m.toBase58()));
    assert.deepEqual((b.res as { inv045DeferredMarkets?: string[] }).inv045DeferredMarkets, [m.toBase58()]);
    assert.ok(wakes.includes(0), "the clock keeper is woken to catch the backlog up");
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()));
    const c = await go(lagFor(40n), false);
    assert.equal(sentFlagShape(c.f.sent[0]), "K".repeat(40) + "PC", "flag off: the same tx, commit crank included");
    assert.equal(cuLimit(c.f.sent[0]), 200_000 + 60_000 + 40 * KCU);
    const d = await go(lagFor(41n), false);
    assert.equal(d.f.sent.filter((r) => sentShape(r).includes("P")).length, 0, "flag off: backlog too, push not sent");
    // a wrapper WITHOUT INV-045 refuses the catch-up flag (InvalidInstructionData at ix 1): the push goes alone with its plain
    // commit crank (round 2: "P", the commit was dropped; round 2b keeps commitPortfolioFor's crank)
    const old = await go(lagFor(40n), true, false);
    assert.equal(old.f.sims[0], "C".repeat(40) + "PC", "planned with catch-up cranks");
    assert.deepEqual(old.f.sent.map(sentFlagShape), ["PC"]);
    assert.equal(acceptedAt(old.f.sent[0], market(), m, old.nowSlot + 10n, undefined, false), null);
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

// ── Round 2: new behavioural tests (each FAILS on round 1, 418e5513: ~/audit2/inv045r2/logs/keeper-tw-r1.log) ──────────────────

const M2XHS = "2xhsLP9NLkUMMsCsyzkHM9R1zsVU2V2vDo6v9WuPBzVw";
const fx2xhs = (): Uint8Array => new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "k6-2xhs-market-v22.b64"), "utf8").trim(), "base64"));
const row2xhs = (): MarketEntry =>
  structuredClone((JSON.parse(readFileSync(join(here, "..", "..", "registry-additions-v22-multiasset.json"), "utf8")) as { markets: MarketEntry[] }).markets.find((x) => x.marketAddress === M2XHS)!);
/** The push instruction of a sent tx (asset u16 @1, mark u64 @19). */
const pushOf = (raw: Buffer) => {
  const ix = wrapperIxs(Transaction.from(raw).instructions).find((i) => i.data[0] === 63)!;
  const d = Buffer.from(ix.data);
  return { asset: d.readUInt16LE(1), mark: d.readBigUInt64LE(19) };
};

describe("INV-045 round 2: catch-up crank flag, landing delays, multi-asset, pre-INV-045 wrapper, backlog", () => {
  let savedSlack: string | undefined;
  beforeEach(() => {
    resetCommitCrankState();
    resetPushLandingState();
    clearCatchupUnsupported();
    resetInv045Pusher();
    savedSlack = process.env.KEEPER_INV045_SLACK_SLOTS;
    delete process.env.KEEPER_INV045_SLACK_SLOTS;
  });
  afterEach(() => {
    if (savedSlack === undefined) delete process.env.KEEPER_INV045_SLACK_SLOTS;
    else process.env.KEEPER_INV045_SLACK_SLOTS = savedSlack;
    setClockKeeperWakeForTests(null);
    bindObservationRegistry(null);
    mock.timers.reset();
    clearCatchupUnsupported();
  });

  const WINDOWS = [1n, 2n, 4n, 16n];
  const LAGS = [1n, 2n, 3n, 5n, 6n, 7n, 8n, 13n, 17n, 18n, 19n, 21n, 30n, 34n, 55n, 100n, 400n];
  /** Every landing delay 0..20 of `raw` on `states` at `read`: the delays the model refuses, with the error. */
  const refusedDelays = (raw: Buffer, states: States, read: bigint): string[] => {
    const bad: string[] = [];
    for (let d = 0n; d <= 20n; d++) {
      const err = runModel(Transaction.from(raw).instructions, states, read + d);
      if (err !== null) bad.push(`+${d} ${JSON.stringify(err)}`);
    }
    return bad;
  };

  // Round 2b (deliberate change, stricter): no "within the CU-capped cover" carve-out. Every push tx the keeper sends on the first
  // cycle lands at EVERY landing delay 0..20; where it sends none, it sends a catch-up-only tx (which lands at every delay too).
  it("(i) first cycle, windows 1, 2, 4, 16 x lags 1..400 x landing delays 0..20: every push tx sent lands at every delay; else a catch-up-only tx is sent", async () => {
    let pushTxs = 0;
    let catchupOnlyTxs = 0;
    for (const w of WINDOWS) {
      for (const lag of LAGS) {
        resetCommitCrankState();
        resetPushLandingState();
        resetInv045Pusher();
        const m = pk();
        setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
        const data = market({ maxDt: w });
        const nowSlot = S0 + lag;
        const f = rpc({ accounts: () => data, bank: () => nowSlot });
        const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m)], nowSlot, BLOCKHASH, false);
        const at = `window ${w}, lag ${lag}`;
        const pushes = f.sent.filter((r) => sentShape(r).includes("P"));
        const others = f.sent.filter((r) => !sentShape(r).includes("P"));
        for (const raw of pushes) {
          pushTxs++;
          assert.deepEqual(refusedDelays(raw, statesOf(m.toBase58(), data), nowSlot), [], `${at}: push tx ${sentFlagShape(raw)} lands at every delay 0..20`);
          assert.match(sentFlagShape(raw), /^K+PC$/, `${at}: [catch-up cranks, push, plain commit crank]`);
        }
        for (const raw of others) {
          catchupOnlyTxs++;
          assert.match(sentFlagShape(raw), /^K+$/, `${at}: catch-up cranks only`);
          assert.deepEqual(refusedDelays(raw, statesOf(m.toBase58(), data), nowSlot), [], `${at}: catch-up-only tx lands at every delay (never 22)`);
        }
        if (pushes.length === 0) {
          assert.equal(others.length, 1, `${at}: no push sent -> a catch-up-only tx is sent`);
          assert.deepEqual((res as { inv045DeferredMarkets?: string[] }).inv045DeferredMarkets, [m.toBase58()], `${at}: the push is deferred`);
        } else {
          assert.equal(pushes.length, 1, at);
          assert.deepEqual(res.pushedMarkets, [m.toBase58()], at);
        }
      }
    }
    assert.ok(pushTxs > 0 && catchupOnlyTxs > 0, `both kinds exercised (push ${pushTxs}, catch-up-only ${catchupOnlyTxs})`);
  });

  // Round 2b (new, strict): after a catch-up-only tx lands (landing delay 0, 1 or 3), the next cycle reads 0..5 slots after that
  // landing (3 s later: past the 2.5 s in-flight window). Cycles repeat until a push is sent; that push must land at every delay
  // 0..20 too. A lag one catch-up-only tx cannot clear (window 1, lag > ~37) needs more than one.
  it("(i) follow-up, same grid x catch-up-only landing delay 0/1/3 x next read 0..5 slots after it lands: the push that follows lands at every delay 0..20", async () => {
    const violations: string[] = [];
    let followUps = 0;
    for (const w of WINDOWS) {
      for (const lag of LAGS) {
        for (const dl of [0n, 1n, 3n]) {
          for (const r of [0n, 1n, 2n, 3n, 4n, 5n]) {
            resetCommitCrankState();
            resetPushLandingState();
            resetInv045Pusher();
            mock.timers.reset();
            mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
            const m = pk();
            setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
            const chain = new Chain().add(m.toBase58(), market({ maxDt: w }));
            let read = S0 + lag;
            const trail: string[] = [];
            let pushed = false;
            for (let c = 0; c < 40 && !pushed; c++) {
              const f = rpc({ accounts: chain.read, states: chain.states, bank: () => read });
              await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, NEW_MARK + BigInt(c))], read, BLOCKHASH, false);
              const lagNow = read - chain.states().get(keyOf(m, 0))!.slotLast;
              trail.push(`lag ${lagNow}: ${f.sent.map((x) => sentFlagShape(x).replace(/K+/, (k) => `K x${k.length} `)).join(" + ") || "nothing"}`);
              const push = f.sent.find((x) => sentShape(x).includes("P"));
              if (push) {
                pushed = true;
                if (c === 0) break; // the first-cycle push: the test above
                followUps++;
                const bad = refusedDelays(push, chain.states(), read);
                if (bad.length > 0) violations.push(`w ${w}, lag ${lag}, catch-up-only lands +${dl}, next read +${r}: [${trail.join(" | ")}] refused at ${bad[0]} .. ${bad[bad.length - 1]}`);
                break;
              }
              const only = f.sent[0];
              if (!only) {
                violations.push(`w ${w}, lag ${lag}, +${dl}, +${r}: nothing sent [${trail.join(" | ")}]`);
                break;
              }
              assert.equal(chain.land(only, read + dl), null, "a catch-up-only tx always lands");
              read = read + dl + r;
              mock.timers.tick(3_000);
            }
            if (!pushed && !violations.some((v) => v.startsWith(`w ${w}, lag ${lag}, +${dl}, +${r}:`))) violations.push(`w ${w}, lag ${lag}, +${dl}, +${r}: no push after 40 cycles`);
          }
        }
      }
    }
    assert.ok(followUps > 0, "follow-up pushes exercised");
    assert.deepEqual(violations, [], `${violations.length} follow-up push(es) of ${followUps} refused inside 0..20; first: ${violations[0]}`);
  });

  // Round 3 (deliberate change, council inv045-r2c finding 3): asset 1's catch-up cranks hint only asset 1 (was every hint [0..4]),
  // 20k each (was 68k); the plain commit crank after the push still carries every hint. Kept: shape, anchor, flag, push, landing.
  it("(ii) multi-asset row (2xhs, 5 assets): asset 1's catch-up cranks hint only asset 1 and the push lands; assets 0 and 1 in one cycle both land", async () => {
    bindObservationRegistry(() => [row2xhs()]);
    const M = new PublicKey(M2XHS);
    const anchor = pk();
    const keeper = Keypair.generate();
    setCommitCrankConfig(cfgOf(new Map([[M2XHS, anchor]])));
    const chain = new Chain().add(M2XHS, fx2xhs());
    const base = chain.states().get(keyOf(M, 1))!;
    assert.ok(base.exposed && base.maxDt === 500n, "fixture: asset 1 exposed, window 500");
    const read = base.slotLast + 1500n; // every asset 1500 behind
    const mark1 = base.target + 100_000n;
    const f = rpc({ accounts: chain.read, states: chain.states, bank: () => read });
    const res = await pushAuthMarkBatch(f.conn as never, keeper, [{ marketAddress: M2XHS, assetIndex: 1, priceE6: mark1, multi: true }], read, BLOCKHASH, false);
    assert.deepEqual(res.pushedMarkets, [M2XHS]);
    assert.equal(f.sent.length, 1);
    const raw = f.sent[0];
    assert.equal(sentFlagShape(raw), "KKKPC", "ceil((1500 + 24 - 500) / 500) = 3 catch-up cranks, push, commit crank");
    const ws = wrapperIxs(Transaction.from(raw).instructions);
    for (const c of [ws[0], ws[1], ws[2]]) assert.deepEqual(crankOf(c.data).hints, [1], "a catch-up crank hints only the pushed asset (round 3)");
    assert.deepEqual(crankOf(ws[4].data).hints, [0, 1, 2, 3, 4], "the commit crank carries every hint of the row");
    for (const c of [ws[0], ws[1], ws[2]]) assert.deepEqual(crankOf(c.data).trailing, [1]);
    assert.deepEqual(crankOf(ws[4].data).trailing, [], "the commit crank is plain");
    for (const c of ws.filter((i) => i.data[0] === 5)) assert.ok(c.keys[2].pubkey.equals(anchor), "on the anchor");
    assert.deepEqual(pushOf(raw), { asset: 1, mark: mark1 });
    assert.equal(cuLimit(raw), 200_000 + 60_000 + 3 * KCU, "CU: 3 single-hint cranks at 20k (round 3; round 2b: 68k with 5 hints)");
    for (let d = 0n; d <= SLACK; d++) {
      const out: States = new Map();
      assert.equal(runModel(Transaction.from(raw).instructions, chain.states(), read + d, true, out), null, `accepted at +${d}`);
      assert.equal(out.get(keyOf(M, 1))!.target, mark1, "asset 1 staged the pushed mark");
    }
    assert.equal(chain.land(raw, read + 5n), null);
    assert.equal(chain.states().get(keyOf(M, 1))!.target, mark1);
    // assets 0 and 1 in one cycle, 1500 behind again: two txs, each with its catch-up cranks; landing one after the other (the
    // second's catch-up cranks are then no-ops), or in the same slot, both are accepted.
    resetCommitCrankState();
    setCommitCrankConfig(cfgOf(new Map([[M2XHS, anchor]])));
    const chain2 = new Chain().add(M2XHS, fx2xhs());
    const s0 = chain2.states();
    const g = rpc({ accounts: chain2.read, states: chain2.states, bank: () => read });
    const mark0 = s0.get(keyOf(M, 0))!.target + 100_000n;
    const r2 = await pushAuthMarkBatch(
      g.conn as never,
      keeper,
      [
        { marketAddress: M2XHS, assetIndex: 0, priceE6: mark0, multi: true },
        { marketAddress: M2XHS, assetIndex: 1, priceE6: mark1 + 1n, multi: true },
      ],
      read,
      BLOCKHASH,
      false,
    );
    assert.deepEqual(new Set(r2.pushedMarkets), new Set([M2XHS]));
    assert.equal(g.sent.length, 2);
    assert.deepEqual(g.sent.map(sentFlagShape), ["KKKPC", "KKKPC"]);
    assert.deepEqual(new Set(g.sent.map((r) => pushOf(r).asset)), new Set([0, 1]));
    for (const order of [[0, 1], [1, 0]]) {
      for (const [l0, l1] of [[read + 2n, read + 7n], [read + 4n, read + 4n]]) {
        const c = new Chain().add(M2XHS, fx2xhs());
        assert.equal(c.land(g.sent[order[0]], l0), null, `first lands at +${l0 - read}`);
        assert.equal(c.land(g.sent[order[1]], l1), null, `second lands at +${l1 - read}`);
        assert.equal(c.states().get(keyOf(M, 0))!.target, mark0);
        assert.equal(c.states().get(keyOf(M, 1))!.target, mark1 + 1n);
      }
    }
  });

  // Round 2b (deliberate change): the push that goes alone keeps its plain commit crank (KEEPER_COMMIT_ON_PUSH on): "PC", was "P".
  it("(iii) pre-INV-045 wrapper: InvalidInstructionData at the catch-up crank -> the push goes alone; later pushes skip the catch-up while catchupUnsupported; rechecked after 10 min", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const data = market();
    const nowSlot = S0 + 1234n;
    const cycle = async (price: bigint) => {
      const f = rpc({ accounts: () => data, bank: () => nowSlot, inv045Rule: false });
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, price)], nowSlot, BLOCKHASH, false);
      return { f, res };
    };
    const one = await cycle(NEW_MARK);
    assert.equal(one.f.sims[0], "CCPC", "planned with 2 catch-up cranks");
    assert.deepEqual(one.res.pushedMarkets, [m.toBase58()], "the push lands on the old wrapper");
    assert.deepEqual(one.f.sent.map(sentFlagShape), ["PC"], "sent alone: no catch-up crank (its flag is what the old wrapper refuses), its plain commit crank kept");
    assert.equal(acceptedAt(one.f.sent[0], data, m, nowSlot + 10n, undefined, false), null);
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()), "never a strike");
    // a minute later: the catch-up is skipped (no refused first preflight), the push goes on its validated preflight
    mock.timers.tick(60_000);
    const two = await cycle(NEW_MARK + 1n);
    assert.ok(two.f.sims.every((sh) => !sh.startsWith("C")), `no catch-up crank preflighted: ${JSON.stringify(two.f.sims)}`);
    assert.equal(two.f.sent.length, 1);
    assert.equal(sentFlagShape(two.f.sent[0]).includes("K"), false);
    assert.deepEqual(two.res.pushedMarkets, [m.toBase58()]);
    // after the 10-min recheck the catch-up is tried again (a redeploy to the INV-045 wrapper needs it), and refused again here
    mock.timers.tick(10 * 60_000);
    const three = await cycle(NEW_MARK + 2n);
    assert.equal(three.f.sims[0], "CCPC", "rechecked: catch-up planned again");
    assert.deepEqual(three.f.sent.map(sentFlagShape), ["PC"]);
    // a backlog on the old wrapper: the catch-up-only tx is refused at its preflight (never lands), the push goes on its own
    // validated preflight; later pushes skip the catch-up
    resetCommitCrankState();
    clearCatchupUnsupported();
    resetInv045Pusher();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const far = S0 + 30_000n; // round 2b: wants 60 > 40 (20000 now fits one push tx)
    const b = rpc({ accounts: () => data, bank: () => far, inv045Rule: false });
    const rb = await pushAuthMarkBatch(b.conn as never, Keypair.generate(), [input(m, NEW_MARK + 3n)], far, BLOCKHASH, false);
    assert.equal(b.refusedSends.length, 1, "the catch-up-only tx was preflighted and refused");
    assert.deepEqual((b.refusedSends[0].err as { InstructionError: unknown[] }).InstructionError[1], "InvalidInstructionData");
    assert.deepEqual(b.sent.map(sentFlagShape), ["PC"], "the push alone (validated clean preflight) with its commit crank");
    assert.deepEqual(rb.pushedMarkets, [m.toBase58()]);
    mock.timers.tick(5_000);
    const b2 = rpc({ accounts: () => data, bank: () => far, inv045Rule: false });
    await pushAuthMarkBatch(b2.conn as never, Keypair.generate(), [input(m, NEW_MARK + 4n)], far, BLOCKHASH, false);
    assert.equal(b2.sendOpts.filter((o) => o?.skipPreflight === false).length, 0, "no second catch-up-only tx while unsupported");
    assert.deepEqual(b2.sent.map(sentFlagShape), ["PC"]);
  });

  it("(iv) backlog: a preflighted catch-up-only tx goes now, the push is deferred (not sent blind), and the cycle after it lands pushes", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const m = pk();
    const anchor = pk();
    const keeper = Keypair.generate();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    const chain = new Chain().add(m.toBase58(), market());
    const R = S0 + 30_000n; // wants ceil((30000 + 24 - 500) / 500) = 60 > 40; 40 cover 20500 - 30000 < 0: backlog (round 2b: was 20000 vs 25)
    let bank = R;
    const f = rpc({ accounts: chain.read, states: chain.states, bank: () => bank });
    const r1 = await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], R, BLOCKHASH, false);
    assert.deepEqual(r1.pushedMarkets, [], "cycle 1: the push is not sent");
    assert.deepEqual((r1 as { inv045DeferredMarkets?: string[] }).inv045DeferredMarkets, [m.toBase58()]);
    assert.ok(f.sims.every((sh) => sh === "PC"), `the push was only preflighted alone: ${JSON.stringify(f.sims)}`);
    assert.equal(f.sent.length, 1, "one catch-up-only tx");
    const cu = f.sent[0];
    assert.equal(f.sendOpts[0]?.skipPreflight, false, "preflighted");
    const n = catchupsOf(cu);
    assert.match(sentFlagShape(cu), /^K+$/, "only catch-up cranks, no push");
    assert.equal(n, 40, "as many as fit: MAX_CATCHUP_CRANKS 40 (floor(1.4M / 20k) = 70; round 2: 31 at 45k)");
    assert.equal(cuLimit(cu), n * KCU, `CU ${cuLimit(cu)} for ${n} cranks`);
    assert.ok(cu.length <= 1232, `size ${cu.length}`);
    for (const c of wrapperIxs(Transaction.from(cu).instructions)) assert.ok(c.keys[2].pubkey.equals(anchor), "on the anchor");
    for (let d = 0n; d <= SLACK; d++) assert.equal(acceptedAt(cu, chain.read(m.toBase58()), m, R + d), null, `catch-up-only tx accepted at +${d}`);
    assert.equal(chain.land(cu, R + 3n), null);
    assert.equal(chain.states().get(keyOf(m, 0))!.slotLast, S0 + BigInt(n) * WINDOW);
    // cycle 2, 1 s later (the catch-up is in flight for 2.5 s): nothing sent, still not blind
    mock.timers.tick(1_000);
    bank = R + 4n;
    const g = rpc({ accounts: chain.read, states: chain.states, bank: () => bank });
    const r2 = await pushAuthMarkBatch(g.conn as never, keeper, [input(m)], R + 4n, BLOCKHASH, false);
    assert.deepEqual(r2.pushedMarkets, []);
    assert.equal(g.sent.length, 0, "no push and no second catch-up-only tx while the first is in flight");
    // cycle 3, after the in-flight window: re-planned from the fresh read, the push goes with its catch-up cranks and lands
    mock.timers.tick(2_000);
    const R3 = R + 8n;
    bank = R3;
    const h = rpc({ accounts: chain.read, states: chain.states, bank: () => bank });
    const r3 = await pushAuthMarkBatch(h.conn as never, keeper, [input(m)], R3, BLOCKHASH, false);
    assert.deepEqual(r3.pushedMarkets, [m.toBase58()], "cycle 3 pushes");
    assert.equal(h.sent.length, 1);
    const lag3 = R3 - (S0 + BigInt(n) * WINDOW);
    const k3 = Number((lag3 + SLACK - WINDOW + WINDOW - 1n) / WINDOW);
    assert.equal(sentFlagShape(h.sent[0]), "K".repeat(k3) + "PC", `lag ${lag3}: ${k3} catch-up cranks`);
    for (let d = 0n; d <= SLACK; d++) assert.equal(runModel(Transaction.from(h.sent[0]).instructions, chain.states(), R3 + d), null, `push tx accepted at +${d}`);
    assert.equal(chain.land(h.sent[0], R3 + 6n), null);
    assert.equal(chain.states().get(keyOf(m, 0))!.target, NEW_MARK, "the pushed mark is staged");
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()));
  });
  // Round 2b (new): the anti-livelock relaxation. Right after a catch-up-only tx (30 s, INV045_CATCHUP_ONLY_RECENT_MS) a push whose
  // 40 capped cranks cover >= 8 (not the full 24-slot slack) is sent; after 30 s the full slack is required again. Set up as the
  // case the relaxation is for: the catch-up-only tx reached the clock and the next read still lags by 20 (> 41 - 24).
  it("(v) relaxed cover: a push covering >= 8 (< slack) is sent only within 30 s after a catch-up-only tx that reached the clock; after 30 s, a backlog again", async () => {
    mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    const m = pk();
    const keeper = Keypair.generate();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const chain = new Chain().add(m.toBase58(), market({ maxDt: 1n }));
    const R = S0 + 30n; // window 1: wants 53 > 40, 40 cover 11 < 24: backlog
    const f = rpc({ accounts: chain.read, states: chain.states, bank: () => R });
    await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], R, BLOCKHASH, false);
    assert.deepEqual(f.sent.map(sentFlagShape), ["K".repeat(40)], "cycle 1: catch-up-only tx");
    assert.equal(chain.land(f.sent[0], R + 1n), null);
    assert.equal(chain.states().get(keyOf(m, 0))!.slotLast, R + 1n, "it reached the clock");
    // 3 s later the read lags 20 slots (wants 43 > 40; 40 cover 21): within 30 s, required cover 8 -> sent
    mock.timers.tick(3_000);
    const R2 = R + 1n + 20n;
    assert.equal(pusher.inv045RequiredCover(m.toBase58(), SLACK), 8n, "within 30 s: 8");
    const g = rpc({ accounts: chain.read, states: chain.states, bank: () => R2 });
    const r2 = await pushAuthMarkBatch(g.conn as never, keeper, [input(m, NEW_MARK + 1n)], R2, BLOCKHASH, false);
    assert.deepEqual(r2.pushedMarkets, [m.toBase58()]);
    assert.deepEqual(g.sent.map(sentFlagShape), ["K".repeat(40) + "PC"]);
    const cover = 41n - 20n;
    for (let d = 0n; d <= cover; d++) assert.equal(runModel(Transaction.from(g.sent[0]).instructions, chain.states(), R2 + d), null, `accepted at +${d} <= cover ${cover}`);
    assert.deepEqual(runModel(Transaction.from(g.sent[0]).instructions, chain.states(), R2 + cover + 1n), { InstructionError: [41, { Custom: 19 }] }, "the cover is exact");
    // 30 s after the catch-up-only tx (push not landed, same read lag): the full slack again -> backlog, a catch-up-only tx
    mock.timers.tick(28_000);
    assert.equal(pusher.inv045RequiredCover(m.toBase58(), SLACK), SLACK, "after 30 s: the full slack");
    const h = rpc({ accounts: chain.read, states: chain.states, bank: () => R2 });
    const r3 = await pushAuthMarkBatch(h.conn as never, keeper, [input(m, NEW_MARK + 2n)], R2, BLOCKHASH, false);
    assert.deepEqual(r3.pushedMarkets, []);
    assert.deepEqual(h.sent.map(sentFlagShape), ["K".repeat(40)], "a catch-up-only tx, no push");
    assert.equal(pusher.inv045RequiredCover(m.toBase58(), SLACK), 8n, "and the window restarts from it");
  });

  // Round 2b (new): the old-wrapper fallback keeps the plain commit crank commitPortfolioFor gives (KEEPER_COMMIT_ON_PUSH on,
  // anchor, no cooldown); with the flag off there is none (the catch-up tx's forced commit crank goes with the catch-up).
  it("(vi) pre-INV-045 fallback: the push that goes alone keeps its plain commit crank on the anchor when KEEPER_COMMIT_ON_PUSH applies, none when off", async () => {
    const m = pk();
    const anchor = pk();
    const keeper = Keypair.generate();
    const data = market();
    const nowSlot = S0 + 1234n;
    const run = async (commitOnPush: boolean) => {
      resetCommitCrankState();
      resetInv045Pusher();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]]), { commitOnPush }));
      const f = rpc({ accounts: () => data, bank: () => nowSlot, inv045Rule: false });
      const res = await pushAuthMarkBatch(f.conn as never, keeper, [input(m)], nowSlot, BLOCKHASH, false);
      assert.equal(f.sims[0], "CCPC", "planned with catch-up cranks, refused InvalidInstructionData");
      assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
      return f.sent;
    };
    const on = await run(true);
    assert.deepEqual(on.map(sentFlagShape), ["PC"], "flag on: push + plain commit crank");
    const crank = wrapperIxs(Transaction.from(on[0]).instructions)[1];
    const want = buildCommitCrankIx(keeper.publicKey, m, anchor);
    assert.equal(Buffer.from(crank.data).toString("hex"), Buffer.from(want.data).toString("hex"), "the plain observation crank (no flag)");
    assert.deepEqual(crank.keys.map((k) => k.pubkey.toBase58()), want.keys.map((k) => k.pubkey.toBase58()), "on the anchor");
    assert.equal(acceptedAt(on[0], data, m, nowSlot + 10n, undefined, false), null, "accepted by the old wrapper");
    const off = await run(false);
    assert.deepEqual(off.map(sentFlagShape), ["P"], "flag off: the push alone");
  });
});

// ── Round 3 (council inv045-r2c findings 1, 2): carry-path assets ──────────────────────────────────────────────────────────────
// LiteSVM market bytes (prog#848 world carry-w100-lag150): AuthMark at 99, 1 bps per slot, window 100, exposed, target 59 staged at
// slot 5 (the mark walking down to it). On the wrapper each crank of it accrues at most 32 slots (carry path) at ~3k CU a step
// (prog#848 inv045r3_carry_path_catchup_crank_advance_and_cu); the fake RPC here does not model that, the replay on the .so does
// (prog#848 inv045r2_replay_keeper_tx_bytes, worlds carry-*). These tests check what the keeper builds and how it classifies.
describe("INV-045 round 3: carry-path asset (32 slots and ~3k CU a step per crank), no strike on an INV-045 Custom(19)", () => {
  const carry = (): Uint8Array =>
    new Uint8Array(Buffer.from(readFileSync(join(here, "__fixtures__", "inv045r3-carry-99x1bps-w100.b64"), "utf8").trim(), "base64"));
  const READ = 155n; // slot_last 5 + lag 150
  const MARK = 49n;
  const pushIndex = (ixs: TransactionInstruction[]) => ixs.findIndex((i) => i.programId.equals(WRAPPER_PROGRAM_ID) && i.data[0] === 63);
  beforeEach(() => {
    resetCommitCrankState();
    resetPushLandingState();
    clearCatchupUnsupported();
    resetInv045Pusher();
    delete process.env.KEEPER_INV045_SLACK_SLOTS;
  });

  it("F1/F2: window 100, lag 150: ceil((150 + 24 - 32) / 32) = 5 single-hint catch-up cranks, CU covering 5 x 104,607 + push + 125,274 commit", async () => {
    const m = pk();
    const anchor = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), anchor]])));
    const f = rpc({ accounts: () => carry(), bank: () => READ });
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, MARK)], READ, BLOCKHASH, false);
    assert.deepEqual(res.pushedMarkets, [m.toBase58()]);
    assert.equal(f.sent.length, 1);
    const raw = f.sent[0];
    assert.equal(sentFlagShape(raw), "KKKKKPC", "5 catch-up cranks (10f20cd3: 1, refused 19 on the .so), push, commit");
    for (const c of wrapperIxs(Transaction.from(raw).instructions).filter((i) => i.data[0] === 5)) assert.ok(c.keys[2].pubkey.equals(anchor));
    assert.deepEqual(pushOf(raw), { asset: 0, mark: MARK });
    assert.ok(cuLimit(raw) >= 5 * 104_607 + 4_910 + 125_274, `CU limit ${cuLimit(raw)} covers the measured carry-path cost`);
    assert.ok(cuLimit(raw) <= 1_400_000);
    assert.ok(raw.length <= 1232);
  });

  it("F2: a carry-path backlog (lag 600) sends a catch-up-only tx sized at >= 104,607 CU per crank (10f20cd3: 20k), the push deferred", async () => {
    const m = pk();
    setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
    const f = rpc({ accounts: () => carry(), bank: () => 605n });
    const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, MARK)], 605n, BLOCKHASH, false);
    assert.deepEqual(res.pushedMarkets, []);
    assert.deepEqual((res as { inv045DeferredMarkets?: string[] }).inv045DeferredMarkets, [m.toBase58()]);
    assert.equal(f.sent.length, 1, "one catch-up-only tx");
    const tx = f.sent[0];
    assert.match(sentFlagShape(tx), /^K+$/);
    const n = catchupsOf(tx);
    assert.equal(n, 11, "floor(1.4M / 122.4k)");
    assert.ok(cuLimit(tx) >= n * 104_607, `CU ${cuLimit(tx)} for ${n} carry-path cranks`);
    for (const c of wrapperIxs(Transaction.from(tx).instructions)) assert.deepEqual(crankOf(c.data).hints, [0]);
  });

  it("F1: a Custom(19) at an INV-045-eligible push is never a strike, even when the cranks were planned to cover it (3 cycles: no quarantine); a 19 within the window still is", async () => {
    const m = pk();
    for (let cycle = 0; cycle < 3; cycle++) {
      resetCommitCrankState();
      resetInv045Pusher();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      const f = rpc({ accounts: () => carry(), bank: () => READ, override: (_n, ixs) => ({ InstructionError: [pushIndex(ixs), { Custom: 19 }] }) });
      const res = await pushAuthMarkBatch(f.conn as never, Keypair.generate(), [input(m, MARK)], READ, BLOCKHASH, false);
      assert.deepEqual(res.pushedMarkets, [], `cycle ${cycle}: not sent`);
      assert.ok(((res as { inv045DeferredMarkets?: string[] }).inv045DeferredMarkets ?? []).includes(m.toBase58()), `cycle ${cycle}: deferred`);
      assert.equal(f.sent.length, 0);
    }
    assert.ok(!getQuarantinedMarkets().includes(m.toBase58()), "never quarantined");
    // control: within the window (read at slot_last + 50 < 100) a persistent 19 is not INV-045: it is struck, quarantined after 3
    const r = pk();
    for (let cycle = 0; cycle < 3; cycle++) {
      resetCommitCrankState();
      setCommitCrankConfig(cfgOf(new Map([[r.toBase58(), pk()]])));
      const g = rpc({ accounts: () => carry(), bank: () => 55n, override: (_n, ixs) => ({ InstructionError: [pushIndex(ixs), { Custom: 19 }] }) });
      await pushAuthMarkBatch(g.conn as never, Keypair.generate(), [input(r, MARK)], 55n, BLOCKHASH, false);
    }
    assert.ok(getQuarantinedMarkets().includes(r.toBase58()), "control: struck");
  });

  it("F1: a LANDED Custom(19) at a carry-path push past one window of the slot_last it read is INV-045, never SOLO (10f20cd3 counted 5 + 1 x 100)", async () => {
    const m = pk();
    const keeper = Keypair.generate();
    const f = rpc({ accounts: () => carry(), bank: () => READ });
    for (let i = 0; i < 2; i++) {
      resetCommitCrankState();
      resetInv045Pusher();
      setCommitCrankConfig(cfgOf(new Map([[m.toBase58(), pk()]])));
      await pushAuthMarkBatch(f.conn as never, keeper, [input(m, MARK + BigInt(i))], READ, BLOCKHASH, false);
    }
    assert.equal(f.sent.length, 2);
    const at = pushIndex(Transaction.from(f.sent[0]).instructions);
    const landed = { err: { InstructionError: [at, { Custom: 19 }] }, slot: Number(READ + 3n) };
    await reconcilePushOutcomes({ getSignatureStatuses: async (s: string[]) => ({ value: s.map(() => landed) }) } as never, Date.now() + 10_000);
    assert.equal((pushLandingStats as Record<string, number>).inv045Reverts, 2);
    assert.equal(pushLandingStats.otherReverts, 0);
    assert.ok(!getSoloMarkets().includes(m.toBase58()));
  });
});
