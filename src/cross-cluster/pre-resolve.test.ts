/** F4: crank 78/87 before ResolveMarket, and refuse while a Live-only leg is owed. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { drainFeeLegsBeforeResolve } from "./pre-resolve.ts";
import type { PreResolveConnection, PreResolveDeps } from "./pre-resolve.ts";
import { readFeeLegs } from "./fee-legs.ts";
import { assetSlotOffset, selectMarketGroupOffset } from "../wrapper-market-group-offset.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (n: string) => Buffer.from(readFileSync(join(here, "__fixtures__", `${n}.b64`), "utf8").trim(), "base64");
const SOL = "AzagguvrWmRgcBpsKuqomW7Yb1YUUd6UzcrkiRsqdhr";
const CFG = {
  wrapperProgramId: new PublicKey("GnwdeQrAh4qzChJeVLrM21CXXWC1akjLH3DiijwzEEYZ"),
  stakeProgramId: new PublicKey("GCHhcgwPyrai8SWHEVWw3odedguFXEtJobNnWSfWBCU3"),
  minRealShares: 0n,
  maxDeadShareBps: 100n,
  minPushAtoms: 1n,
};

/** Rewrite the four fee counters so a "drained" after-state can be served. */
function drained(src: Buffer, legs: { lp: boolean; stake: boolean }): Buffer {
  // Accrued/withdrawn are u128 pairs in the wrapper config (SDK parseWrapperConfigV17:
  // lp @ b+496/512, insurance @ b+528/544, b = V17_HEADER_LEN 16). Copy accrued -> withdrawn.
  const b = Buffer.from(src);
  const B = 16;
  if (legs.lp) b.copy(b, B + 512, B + 496, B + 512);
  if (legs.stake) b.copy(b, B + 544, B + 528, B + 544);
  return b;
}

function conn(first: Buffer, after: Buffer): { c: PreResolveConnection; reads: () => number } {
  let reads = 0;
  const c = {
    async getAccountInfo() {
      reads++;
      return { data: reads === 1 ? first : after, owner: CFG.wrapperProgramId, lamports: 1, executable: false };
    },
  };
  return { c: c as unknown as PreResolveConnection, reads: () => reads };
}

describe("drainFeeLegsBeforeResolve (SOL real bytes: lp 13,690,922 / stake 4,563,668 owed)", () => {
  const sol = fx("sol-market-v18-fees");
  const legs = readFeeLegs(new Uint8Array(sol));

  it("fixture sanity: the drained() helper really zeroes the owed legs", () => {
    assert.equal(legs.lpOwed, 13_690_922n);
    assert.equal(legs.stakeOwed, 4_563_668n);
    const d = readFeeLegs(new Uint8Array(drained(sol, { lp: true, stake: true })));
    assert.equal(d.lpOwed, 0n);
    assert.equal(d.stakeOwed, 0n);
    assert.equal(d.protocolOwed, legs.protocolOwed, "protocol untouched");
  });

  it("cranks BOTH legs, and is safe once both are drained (protocol/creator only warn)", async () => {
    const calls: string[] = [];
    const deps: PreResolveDeps = {
      crankLp: async () => { calls.push("78"); return "cranked"; },
      pushStake: async () => { calls.push("87+12"); return { kind: "done", detail: "ok" }; },
    };
    const k = conn(sol, drained(sol, { lp: true, stake: true }));
    const r = await drainFeeLegsBeforeResolve(k.c, Keypair.generate(), SOL, false, CFG, undefined, deps);
    assert.deepEqual(calls, ["78", "87+12"]);
    assert.equal(r.safeToResolve, true, JSON.stringify(r.blockers));
    assert.equal(r.warnings.length, 2, "protocol + creator must be claimed before CloseSlab");
  });

  it("NOT safe while the staker leg is still owed — e.g. SOL today (Custom(56), unbound)", async () => {
    const deps: PreResolveDeps = {
      crankLp: async () => "cranked",
      pushStake: async () => ({ kind: "blocked", reason: "Custom(56) StakePoolAuthorityMismatch" }),
    };
    const k = conn(sol, drained(sol, { lp: true, stake: false }));
    const r = await drainFeeLegsBeforeResolve(k.c, Keypair.generate(), SOL, false, CFG, undefined, deps);
    assert.equal(r.safeToResolve, false);
    assert.equal(r.blockers.length, 1);
    assert.match(r.blockers[0], /staker leg 4563668 atoms.*Custom\(56\)/);
  });

  it("NOT safe while the LP leg is owed (no LP vault on curated markets, F1)", async () => {
    const deps: PreResolveDeps = {
      crankLp: async () => "skipped",
      pushStake: async () => ({ kind: "done", detail: "ok" }),
    };
    const k = conn(sol, drained(sol, { lp: false, stake: true }));
    const r = await drainFeeLegsBeforeResolve(k.c, Keypair.generate(), SOL, false, CFG, undefined, deps);
    assert.equal(r.safeToResolve, false);
    assert.match(r.blockers[0], /LP leg 13690922 atoms.*skipped/);
  });

  it("nothing owed -> no cranks at all, safe", async () => {
    const empty = drained(sol, { lp: true, stake: true });
    const calls: string[] = [];
    const deps: PreResolveDeps = {
      crankLp: async () => { calls.push("78"); return "cranked"; },
      pushStake: async () => { calls.push("87"); return { kind: "done", detail: "" }; },
    };
    const r = await drainFeeLegsBeforeResolve(conn(empty, empty).c, Keypair.generate(), SOL, false, CFG, undefined, deps);
    assert.deepEqual(calls, []);
    assert.equal(r.safeToResolve, true);
  });

  it("dry-run judges on the pre-state (nothing was sent), so owed legs stay blockers", async () => {
    const deps: PreResolveDeps = { crankLp: async () => "skipped", pushStake: async () => ({ kind: "skipped", reason: "DRY-RUN" }) };
    const k = conn(sol, sol);
    const r = await drainFeeLegsBeforeResolve(k.c, Keypair.generate(), SOL, true, CFG, undefined, deps);
    assert.equal(k.reads(), 1, "no after-read in dry-run");
    assert.equal(r.safeToResolve, false);
  });
});

// ---- fail-closed on unknown stake-bound budget / unreadable state ----
import { windDownAfterResolve } from "./pre-resolve.ts";
import type { TerminalInsuranceConfig } from "./terminal-insurance.ts";

describe("pre-resolve fails closed when the terminal view is unknown", () => {
  const sol = fx("sol-market-v18-fees");
  const empty = drained(drained(sol, { lp: true, stake: true }), { lp: true, stake: true });
  const noCranks: PreResolveDeps = { crankLp: async () => "skipped", pushStake: async () => ({ kind: "skipped", reason: "x" }) };
  const tcfg = {} as TerminalInsuranceConfig;
  const base = { state: null, stakeBound: false, budget: null, support: null };

  // Zero the owed legs so only the terminal view can block.
  const zero = Buffer.from(sol);
  zero.fill(0, 16 + 496, 16 + 560);

  it("stake-bound with budget null is a blocker, not safe", async () => {
    const deps: PreResolveDeps = { ...noCranks, inspectTerminal: async () => ({ ...base, state: { kind: "live", budget: 0n, materializedPortfolios: 0n }, stakeBound: true, support: "supported" }) };
    const r = await drainFeeLegsBeforeResolve(conn(zero, zero).c, Keypair.generate(), SOL, false, CFG, undefined, deps, tcfg);
    assert.equal(r.safeToResolve, false);
    assert.match(r.blockers.join("\n"), /budget unknown/);
  });

  it("terminal state unreadable (inspect swallowed an error) is a blocker, not safe", async () => {
    const deps: PreResolveDeps = { ...noCranks, inspectTerminal: async () => base };
    const r = await drainFeeLegsBeforeResolve(conn(zero, zero).c, Keypair.generate(), SOL, false, CFG, undefined, deps, tcfg);
    assert.equal(r.safeToResolve, false);
  });

  it("known not-stake-bound live market stays safe", async () => {
    const deps: PreResolveDeps = { ...noCranks, inspectTerminal: async () => ({ ...base, state: { kind: "live", budget: 0n, materializedPortfolios: 0n } }) };
    const r = await drainFeeLegsBeforeResolve(conn(zero, zero).c, Keypair.generate(), SOL, false, CFG, undefined, deps, tcfg);
    assert.equal(r.safeToResolve, true);
  });

  const wd = (o: Record<string, unknown>) => async () => ({ outcome: { kind: "skipped", reason: "x" }, steps: [], state: null, budget: null, stakeBound: false, support: null, ...o }) as never;
  it("wind-down with unreadable state is NOT complete", async () => {
    const w = await windDownAfterResolve({} as never, Keypair.generate(), SOL, false, tcfg, wd({}));
    assert.equal(w.complete, false);
  });
  it("wind-down stake-bound with null budget is NOT complete", async () => {
    const w = await windDownAfterResolve({} as never, Keypair.generate(), SOL, false, tcfg, wd({ state: { kind: "resolved" }, stakeBound: true }));
    assert.equal(w.complete, false);
  });
  it("wind-down of a closed tombstone is complete", async () => {
    const w = await windDownAfterResolve({} as never, Keypair.generate(), SOL, false, tcfg, wd({ state: { kind: "closed" }, stakeBound: true, outcome: { kind: "nothing", detail: "" } }));
    assert.equal(w.complete, true);
  });
});

/** prog #587 (#644): asset 0's creator pot under a burned admin with a recorded payee is paid (tag 90) in the drain. */
describe("drainFeeLegsBeforeResolve: creator-fee payee (prog #587)", () => {
  const sol = fx("sol-market-v18-fees");
  /** asset 0: admin / p4 byte / pot; the legacy pot is zeroed so `owed` is exactly `pot`. */
  function creator(src: Buffer, admin: Uint8Array, p4: number, pot: bigint): Buffer {
    const b = drained(src, { lp: true, stake: true });
    const g = selectMarketGroupOffset(new Uint8Array(b));
    assert.ok(g.ok);
    const slot = assetSlotOffset(g, 0);
    b.set(admin, slot + 368);
    b[slot + 20] = p4;
    b.writeBigUInt64LE(pot, slot + 400);
    b.writeBigUInt64LE(0n, 16 + 568);
    return b;
  }
  const BURNED = new Uint8Array(32);
  const LIVE = new Uint8Array(32).fill(4);
  const deps = (calls: string[], paid: "paid" | { error: string } = "paid"): PreResolveDeps => ({
    crankLp: async () => "cranked",
    pushStake: async () => ({ kind: "done", detail: "ok" }),
    payCreator: async () => { calls.push("90"); return paid; },
  });

  it("fixture sanity: the patched bytes read as the intended route and pot", () => {
    assert.equal(readFeeLegs(new Uint8Array(creator(sol, BURNED, 8, 33n))).creatorRoute, "Payee");
    assert.equal(readFeeLegs(new Uint8Array(creator(sol, BURNED, 8, 33n))).creatorClaimable, 33n);
    assert.equal(readFeeLegs(new Uint8Array(creator(sol, BURNED, 0, 33n))).creatorRoute, "Refused");
    assert.equal(readFeeLegs(new Uint8Array(creator(sol, LIVE, 8, 33n))).creatorRoute, "AdminSigned");
  });

  it("burned admin + payee: the drain sends tag 90 to the payee; once paid, no creator warning", async () => {
    const calls: string[] = [];
    const before = creator(sol, BURNED, 8, 33n);
    const after = creator(sol, BURNED, 8, 0n);
    const r = await drainFeeLegsBeforeResolve(conn(before, after).c, Keypair.generate(), SOL, false, CFG, undefined, deps(calls));
    assert.deepEqual(calls, ["90"]);
    assert.equal(r.creator, "paid");
    assert.equal(r.warnings.filter((w) => /creator/.test(w)).length, 0, JSON.stringify(r.warnings));
    assert.equal(r.safeToResolve, true);
  });

  it("burned admin + payee, send failed: the warning says the payee is owed and CloseSlab refuses 71 (not 'burned')", async () => {
    const calls: string[] = [];
    const before = creator(sol, BURNED, 8, 33n);
    const r = await drainFeeLegsBeforeResolve(conn(before, before).c, Keypair.generate(), SOL, false, CFG, undefined, deps(calls, { error: "Custom(102)" }));
    assert.deepEqual(calls, ["90"]);
    const w = r.warnings.find((x) => /creator/.test(x)) ?? "";
    assert.match(w, /owed to the recorded payee.*Custom\(102\).*refuses \(71\)/);
    assert.doesNotMatch(w, /burned there/);
  });

  it("live admin: nothing is sent; the admin must claim, CloseSlab refuses 71", async () => {
    const calls: string[] = [];
    const before = creator(sol, LIVE, 8, 33n);
    const r = await drainFeeLegsBeforeResolve(conn(before, before).c, Keypair.generate(), SOL, false, CFG, undefined, deps(calls));
    assert.deepEqual(calls, []);
    assert.equal(r.creator, "not-needed");
    assert.match(r.warnings.find((x) => /creator/.test(x)) ?? "", /live asset_admin must claim it with tag 90.*refuses 71/);
  });

  it("burned admin, no payee: nothing is sent; CloseSlab re-books it to the protocol leg", async () => {
    const calls: string[] = [];
    const before = creator(sol, BURNED, 0, 33n);
    const r = await drainFeeLegsBeforeResolve(conn(before, before).c, Keypair.generate(), SOL, false, CFG, undefined, deps(calls));
    assert.deepEqual(calls, []);
    assert.match(r.warnings.find((x) => /creator/.test(x)) ?? "", /no claimant.*re-books it to the protocol leg/);
  });

  it("burned admin + payee but a zero pot: nothing is sent", async () => {
    const calls: string[] = [];
    const before = creator(sol, BURNED, 8, 0n);
    const r = await drainFeeLegsBeforeResolve(conn(before, before).c, Keypair.generate(), SOL, false, CFG, undefined, deps(calls));
    assert.deepEqual(calls, []);
    assert.equal(r.creator, "not-needed");
  });
});
