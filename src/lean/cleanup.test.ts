/**
 * cleanup.ts: the keeper's two permissionless clean-up ops.
 *   Core Op 13 ClearDeadLeg  — a leg whose side has no open interest, or whose close cap is 0 (a653dcf Kernels.closeSingleLegSide: `oi == 0 || legCloseCap == 0`)
 *   Vault Op 9 SettleMaturedWithdrawVault (Toly #194, percolator-lean#44) — a matured queued withdrawal, paid to the receipt owner
 * Fixtures: the smallest #236/#237 state (percolator-lean#45, boring_97): long oi 4 / raw 4, short oi 4 / raw 6, a short leg of raw 1 has cap floor(1*4/6) = 0.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { DEX_SIZE, MAGIC, K_SCALE, POS_SCALE, SIDE, STATUS, TOKEN_PROGRAM_ID, type LegState, type MktState, type PflState, type PvReceipt, type PvVault } from "./vendor/percolator-cli/lean/index.js";
import { CleanupKeeper, clearIxs, isClearableLeg, legCloseCap, parseCleanupEnv, planClears, planVaultSettles, settleIx, type CleanupCfg, type CleanupSnapshot, type VaultView } from "./cleanup.ts";
import { TxInFlightError } from "./tx.ts";

const K_DEN = POS_SCALE * K_SCALE;
const key = () => Keypair.generate().publicKey;
const PERC = key(), DEX = key();
const mkt = (k: PublicKey, o: Partial<MktState> = {}): MktState => ({
  key: k.toBase58(), marketId: 1n, status: STATUS.ACTIVE, markPrice: 100n * POS_SCALE, lastOracleSlot: 100n, maxStaleness: 9000n,
  imBps: 1000n, mmBps: 500n, liqFeeBps: 100n, maxMoveBps: 500n, minMm: 10n, maxFrontBps: 0n,
  realizedPool: 0n, insurance: 0n, insFronted: 0n, totalPosPnl: 0n,
  oiLong: 4n, oiShort: 4n, rawBasisLong: 4n, rawBasisShort: 6n, adlLong: 1_000_000n, adlShort: 666_666n, kLong: 0n, kShort: 0n,
  activeLegs: 4n, buffer: 1_000_000n, cumFronted: 0n, cumRepaid: 0n, cumBadDebtPaid: 0n, ...o });
const leg = (index: number, k: PublicKey, side: number, rawBasis: bigint, o: Partial<LegState> = {}): LegState => ({
  index, side, market: k.toBase58(), marketId: 1n, rawBasis, entryK: 0n, posPnl: 0n, cachedMm: 10n, cachedIm: 10n, lastRefreshSlot: 100n, lockedMm: 10n, bankruptMark: 0, ...o });
const pfl = (legs: LegState[], o: Partial<PflState> = {}): PflState => ({
  key: key().toBase58(), owner: key().toBase58(), dex: DEX.toBase58(), capital: 1_000n,
  totalLockedMm: legs.reduce((a, l) => a + l.lockedMm, 0n), totalMm: legs.reduce((a, l) => a + l.cachedMm, 0n), totalIm: legs.reduce((a, l) => a + l.cachedIm, 0n), legs, ...o });
const mm = (...ms: MktState[]) => new Map(ms.map((m) => [m.key, m]));

// ---------------------------------------------------------------- the arithmetic of the program
test("legCloseCap is the program's formula (Kernels.legCloseCap)", () => {
  assert.equal(legCloseCap(1n, 3n, 4n), 0n, "#237 witness: rem 1, oi' 3, raw' 4");
  assert.equal(legCloseCap(3n, 4n, 6n), 2n);
  assert.equal(legCloseCap(5n, 6n, 6n), 5n, "oi >= raw: the whole leg");
  assert.equal(legCloseCap(5n, 9n, 6n), 5n);
  assert.equal(legCloseCap(5n, 4n, 0n), 0n, "raw == 0");
  assert.equal(legCloseCap(5n, 0n, 6n), 0n, "oi == 0");
});

test("isClearableLeg: oi == 0 or cap == 0 on an ACTIVE market, nothing else", () => {
  const m = mkt(key());
  assert.equal(isClearableLeg(m, { side: SIDE.SHORT, rawBasis: 1n }), "cap0");
  assert.equal(isClearableLeg(m, { side: SIDE.SHORT, rawBasis: 3n }), null, "cap 2: closable by a trade");
  assert.equal(isClearableLeg(m, { side: SIDE.LONG, rawBasis: 4n }), null);
  assert.equal(isClearableLeg({ ...m, oiShort: 0n }, { side: SIDE.SHORT, rawBasis: 3n }), "oi0");
  assert.equal(isClearableLeg(m, { side: SIDE.FLAT, rawBasis: 1n }), null);
  assert.equal(isClearableLeg(m, { side: SIDE.SHORT, rawBasis: 0n }), null);
  assert.equal(isClearableLeg({ ...m, status: STATUS.WINDDOWN }, { side: SIDE.SHORT, rawBasis: 1n }), null, "wind-down closes are not this loop's");
});

// ---------------------------------------------------------------- the plan
test("planClears: the #236/#237 witness — the cap-0 short leg is cleared, its same-side sibling with cap 2 is not", () => {
  const k = key();
  const m = mkt(k);
  const dust = pfl([leg(0, k, SIDE.SHORT, 1n)]), healthy = pfl([leg(0, k, SIDE.SHORT, 3n)]), long = pfl([leg(0, k, SIDE.LONG, 3n)]);
  const plans = planClears([dust, healthy, long], mm(m), 101n);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].portfolio, dust.key);
  assert.equal(plans[0].kind, "cap0");
  assert.equal(plans[0].action, "clear");
  assert.equal(plans[0].legIndex, 0);
});

test("planClears: a leg on a side with no open interest is cleared (kind oi0)", () => {
  const k = key();
  const m = mkt(k, { oiShort: 0n, rawBasisShort: 3n });
  const p = pfl([leg(0, k, SIDE.SHORT, 3n)]);
  const plans = planClears([p], mm(m), 101n);
  assert.deepEqual(plans.map((x) => [x.kind, x.action]), [["oi0", "clear"]]);
});

test("planClears: a clear that would empty the market's buffer (wind the market down) is held, never planned", () => {
  const k = key();
  // loss 500 on a leg with 10 locked and no capital: bad debt 490, the buffer is empty -> the program would put the market into WINDDOWN
  const m = mkt(k, { buffer: 0n });
  const p = pfl([leg(0, k, SIDE.SHORT, 1n, { entryK: 500n * K_DEN })], { capital: 0n });
  const plans = planClears([p], mm(m), 101n);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].action, "hold");
  assert.equal(plans[0].reason, "would-wind-down");
  // same leg, the buffer covers the bad debt: planned as a bankrupt clear
  const ok = planClears([p], mm(mkt(k, { buffer: 1_000_000n })), 101n);
  assert.deepEqual(ok.map((x) => [x.action, x.reason]), [["clear", "bankrupt"]]);
});

test("planClears: a leg of a portfolio whose market is not loaded is ignored", () => {
  const k = key();
  assert.deepEqual(planClears([pfl([leg(0, k, SIDE.SHORT, 1n)])], new Map(), 101n), []);
});

// ---------------------------------------------------------------- instruction bytes
test("clearIxs: Op 13 is [13], dex W, market W, portfolio W, no signer, siblings refreshed first with their markets trailing", () => {
  const k = key(), k2 = key();
  const m = mkt(k), m2 = mkt(k2, { marketId: 2n });
  // a bankrupt leg with a second, winning leg on another market: the program checks the siblings, so they are refreshed in the same transaction
  const p = pfl([leg(0, k, SIDE.SHORT, 1n, { entryK: 500n * K_DEN }), leg(1, k2, SIDE.LONG, 4n)], { capital: 0n });
  const [plan] = planClears([p], mm(m, m2), 101n);
  assert.equal(plan.action, "clear");
  const ixs = clearIxs(plan, PERC, DEX);
  const last = ixs[ixs.length - 1];
  assert.equal(last.programId.toBase58(), PERC.toBase58());
  assert.deepEqual([...last.data], [13]);
  assert.deepEqual(last.keys.slice(0, 3).map((x) => [x.pubkey.toBase58(), x.isWritable, x.isSigner]), [[DEX.toBase58(), true, false], [k.toBase58(), true, false], [p.key, true, false]]);
  assert.ok(last.keys.every((x) => !x.isSigner), "permissionless: nothing signs but the fee payer");
  if (plan.siblings.length) {
    assert.equal(ixs.length, plan.siblings.length + 1);
    assert.deepEqual(last.keys.slice(3).map((x) => x.pubkey.toBase58()), [k2.toBase58()], "sibling market trails Op 13");
    assert.deepEqual([...ixs[0].data].slice(0, 1), [10], "RefreshLeg first");
  }
});

// ---------------------------------------------------------------- vault Op 9
const pvVault = (o: Partial<PvVault> = {}): PvVault => ({
  pdaBump: 255, percolatorProgram: PERC, dex: DEX, vaultPortfolio: key(), vaultFeeTok: key(), lockupSlots: 100n, depositCap: 0n, totalShares: 1_000_000n, minDeposit: 1_000_000n,
  matcherProgram: key(), allowedMarketIds: [1n], withdrawDelaySlots: 40n, totalDeposited: 0n, totalTakeoverFees: 0n, totalTakeoverCount: 0n, totalPendingShares: 1n, ...o });
const rcpt = (o: Partial<PvReceipt> = {}): PvReceipt => ({
  vault: key(), owner: key(), shares: 1_000n, lastDepositSlot: 10n, pendingWithdrawShares: 1n, withdrawRequestSlot: 50n, withdrawUnlockSlot: 90n, exitCapPayout: 1n,
  startSlot: 10n, minShares: 0n, cumShareSlots: 0n, lastAccrualSlot: 0n, ...o });
function vaultView(receipts: PvReceipt[], o: { flat?: boolean; vault?: Partial<PvVault>; noDest?: boolean } = {}): VaultView {
  const program = key(), vk = key();
  const vault = pvVault(o.vault);
  return {
    cfg: { program, vault: vk }, vault, accts: { dex: DEX, mint: key(), vault: key(), tokenProgram: TOKEN_PROGRAM_ID },
    flat: o.flat ?? true,
    receipts: receipts.map((data) => ({ address: key(), data: { ...data, vault: vk } })),
    payout: new Map(receipts.map((r) => [r.owner.toBase58(), o.noDest ? null : key()])),
  };
}

test("planVaultSettles: a matured request is settled; before the unlock slot, inside the lockup, or with nothing queued it is not (the program's own order: 514 / 501 / 512)", () => {
  const matured = rcpt(), early = rcpt({ withdrawUnlockSlot: 500n }), locked = rcpt({ lastDepositSlot: 450n, withdrawUnlockSlot: 90n }), none = rcpt({ pendingWithdrawShares: 0n });
  const v = vaultView([matured, early, locked, none]);
  const t = planVaultSettles(v, 200n);
  assert.deepEqual(t.map((x) => [x.owner.toBase58(), x.skip]), [[matured.owner.toBase58(), null]], "only the matured one is a target");
  assert.equal(t[0].shares, 1n);
  assert.deepEqual(planVaultSettles(v, 89n), [], "slot 89 < unlock 90");
  assert.deepEqual(planVaultSettles(v, 109n), [], "unlock 90 passed but the lockup (10 + 100) runs to 110");
  assert.equal(planVaultSettles(v, 110n).length, 1, "both gates passed");
});

test("planVaultSettles: a vault that holds open legs is not settled by this loop (the live-mark form needs oracle + refresh steps); the owner without a payout account is reported, not created", () => {
  const r = rcpt();
  const open = planVaultSettles(vaultView([r], { flat: false }), 200n);
  assert.deepEqual(open.map((x) => x.skip), ["vault-has-open-legs"]);
  const nodest = planVaultSettles(vaultView([r], { noDest: true }), 200n);
  assert.deepEqual(nodest.map((x) => [x.dest, x.skip]), [[null, "no-payout-account"]]);
});

test("planVaultSettles: a vault with withdrawDelaySlots == 0 is not served (Op 9 always pays min(live, request-time cap), Op 3 pays live there: council r1 on percolator-lean#44, finding 1)", () => {
  const r = rcpt();
  const d0 = planVaultSettles(vaultView([r], { vault: { withdrawDelaySlots: 0n } }), 200n);
  assert.deepEqual(d0.map((x) => x.skip), ["vault-delay-0"]);
  assert.deepEqual(planVaultSettles(vaultView([r], { vault: { withdrawDelaySlots: 1n } }), 200n).map((x) => x.skip), [null], "delay 1 is served");
});

test("settleIx: Op 9 account list = Op 3 with the owner NOT signing, data [9] (boring_96: `ix.accounts[2].is_signer = false; ix.data = [9]`)", () => {
  const r = rcpt();
  const v = vaultView([r]);
  const [t] = planVaultSettles(v, 200n);
  const ix = settleIx({ ...t, dest: t.dest! }, v);
  assert.equal(ix.programId.toBase58(), v.cfg.program.toBase58());
  assert.deepEqual([...ix.data], [9]);
  assert.ok(ix.keys.every((k) => !k.isSigner), "nobody signs for the owner");
  const want = [v.cfg.vault, v.receipts[0].address, r.owner, t.dest!, DEX, v.vault.vaultPortfolio];
  assert.deepEqual(ix.keys.slice(0, 6).map((k) => k.pubkey.toBase58()), want.map((k) => k.toBase58()));
  assert.deepEqual(ix.keys.slice(0, 6).map((k) => k.isWritable), [true, true, true, true, true, true], "vault, receipt, owner (rent refund), dest, dex, vault portfolio are writable");
  assert.equal(ix.keys[7].pubkey.toBase58(), v.accts.mint.toBase58());
  assert.equal(ix.keys[8].pubkey.toBase58(), v.accts.vault.toBase58());
  assert.equal(ix.keys[8].isWritable, true, "dex vault token account");
  assert.equal(ix.keys[9].pubkey.toBase58(), TOKEN_PROGRAM_ID.toBase58());
  assert.equal(ix.keys[10].pubkey.toBase58(), PERC.toBase58());
  assert.equal(ix.keys.length, 11, "flat vault: no trailing markets");
});

// ---------------------------------------------------------------- config
const CFG = (o: Partial<CleanupCfg> = {}): CleanupCfg => ({ ops: new Set(["deadleg"]), vaults: [], pollMs: 30_000, maxPerTick: 2, maxPerHour: 20, cooldownMs: 60_000, ...o });

test("config: off unless named; unknown ops and a vault op without vaults are refused at boot", () => {
  assert.equal(parseCleanupEnv({}), null, "default: off");
  assert.equal(parseCleanupEnv({ LEAN_CLEANUP: "off" }), null);
  assert.equal(parseCleanupEnv({ LEAN_CLEANUP: "" }), null);
  const c = parseCleanupEnv({ LEAN_CLEANUP: "deadleg" })!;
  assert.deepEqual([...c.ops], ["deadleg"]);
  assert.deepEqual([c.maxPerTick, c.maxPerHour, c.pollMs >= 10_000], [2, 12, true]);
  assert.throws(() => parseCleanupEnv({ LEAN_CLEANUP: "deadleg,sweep" }), /LEAN_CLEANUP/);
  assert.throws(() => parseCleanupEnv({ LEAN_CLEANUP: "vault9" }), /LEAN_CLEANUP_VAULTS/);
  const prog = key().toBase58(), vault = key().toBase58(), ctx = key().toBase58();
  const file = JSON.stringify([{ program: prog, vault, matcherCtx: ctx }]);
  const v = parseCleanupEnv({ LEAN_CLEANUP: "deadleg, vault9", LEAN_CLEANUP_VAULTS: "/x/vaults.json", LEAN_CLEANUP_MAX_PER_TICK: "1" }, () => file)!;
  assert.deepEqual([...v.ops].sort(), ["deadleg", "vault9"]);
  assert.equal(v.vaults[0].program.toBase58(), prog);
  assert.equal(v.vaults[0].matcherCtx!.toBase58(), ctx);
  assert.equal(v.maxPerTick, 1);
  assert.throws(() => parseCleanupEnv({ LEAN_CLEANUP: "deadleg", LEAN_CLEANUP_MAX_PER_TICK: "0" }), /LEAN_CLEANUP_MAX_PER_TICK/);
  assert.throws(() => parseCleanupEnv({ LEAN_CLEANUP: "vault9", LEAN_CLEANUP_VAULTS: "/x" }, () => "[{\"program\":\"nope\"}]"), /program/);
});

// ---------------------------------------------------------------- the loop
interface Harness { keeper: CleanupKeeper; sims: unknown[][]; sends: unknown[][]; logs: string[]; clock: { t: number }; snap: { v: CleanupSnapshot } }
function harness(snap: CleanupSnapshot, o: { cfg?: CleanupCfg; live?: boolean; simErr?: (ixs: any[]) => string | null; sendErr?: (ixs: any[]) => Error | null } = {}): Harness {
  const sims: unknown[][] = [], sends: unknown[][] = [], logs: string[] = [], clock = { t: 1_000_000 }, ref = { v: snap };
  const keeper = new CleanupKeeper({
    conn: {} as any, payer: Keypair.generate(), percolator: PERC, dex: DEX, targets: [], cfg: o.cfg ?? CFG(), live: o.live ?? true,
    log: (l) => logs.push(l), now: () => clock.t, load: async () => ref.v,
    simulate: async (ixs) => { sims.push(ixs); const e = o.simErr?.(ixs) ?? null; return { err: e, logs: [] }; },
    send: async (ixs) => { sends.push(ixs); const e = o.sendErr?.(ixs); if (e) throw e; return `sig${sends.length}`; },
  });
  return { keeper, sims, sends, logs, clock, snap: ref };
}
const snapOf = (pfls: PflState[], ms: MktState[], vaults: VaultView[] = []): CleanupSnapshot => ({ slot: 200n, pfls, markets: mm(...ms), vaults });

test("loop: a cap-0 leg is simulated, then ONE Op 13 is sent (live)", async () => {
  const k = key(), p = pfl([leg(0, k, SIDE.SHORT, 1n)]);
  const h = harness(snapOf([p, pfl([leg(0, k, SIDE.SHORT, 3n)])], [mkt(k)]));
  await h.keeper.tick();
  assert.equal(h.sims.length, 1, "simulated exactly what is sent");
  assert.equal(h.sends.length, 1);
  assert.deepEqual([...(h.sends[0] as any[]).at(-1).data], [13]);
  assert.equal(h.keeper.stats.clears, 1);
  assert.deepEqual(h.sims[0], h.sends[0], "the sent instructions are the simulated ones");
});

test("loop: dry sends nothing and says what it would do", async () => {
  const k = key();
  const h = harness(snapOf([pfl([leg(0, k, SIDE.SHORT, 1n)])], [mkt(k)]), { live: false });
  await h.keeper.tick();
  assert.equal(h.sends.length, 0);
  assert.ok(h.logs.some((l) => /DRY would .*ClearDeadLeg/i.test(l)), h.logs.join("\n"));
});

test("loop: a clear that fails in simulation is never sent, is raised, and is not retried inside the cooldown", async () => {
  const k = key();
  const h = harness(snapOf([pfl([leg(0, k, SIDE.SHORT, 1n)])], [mkt(k)]), { simErr: () => "custom program error: 0x76 (118)" });
  await h.keeper.tick();
  assert.equal(h.sends.length, 0);
  assert.equal(h.keeper.stats.failed, 1);
  assert.ok(h.keeper.alarms.size >= 1);
  h.clock.t += 30_000;
  await h.keeper.tick();
  assert.equal(h.sims.length, 1, "inside the cooldown: not simulated again");
  h.clock.t += 31_000;
  await h.keeper.tick();
  assert.equal(h.sims.length, 2, "after the cooldown: tried again");
  assert.ok(h.keeper.health(30_000).code >= 1);
});

test("loop: at most maxPerTick sends per tick and maxPerHour per rolling hour; at most one per portfolio per tick", async () => {
  const k = key();
  const many = Array.from({ length: 5 }, () => pfl([leg(0, k, SIDE.SHORT, 1n)]));
  const h = harness(snapOf(many, [mkt(k)]), { cfg: CFG({ maxPerTick: 2, maxPerHour: 3, cooldownMs: 1_000 }) });
  await h.keeper.tick();
  assert.equal(h.sends.length, 2, "maxPerTick");
  h.clock.t += 5_000;
  await h.keeper.tick();
  assert.equal(h.sends.length, 3, "maxPerHour 3: one more, then the hour budget is spent");
  h.clock.t += 5_000;
  await h.keeper.tick();
  assert.equal(h.sends.length, 3);
  h.clock.t += 3_600_000;
  await h.keeper.tick();
  assert.ok(h.sends.length > 3, "a new hour");
  // two dead legs of ONE portfolio: one send per tick (the second plan was made on the state before the first)
  const k2 = key(), two = pfl([leg(0, k, SIDE.SHORT, 1n), leg(1, k2, SIDE.SHORT, 1n)]);
  const h2 = harness(snapOf([two], [mkt(k), mkt(k2, { marketId: 2n })]));
  await h2.keeper.tick();
  assert.equal(h2.sends.length, 1);
});

test("loop: a held clear (would wind the market down) sends nothing and raises an alarm", async () => {
  const k = key();
  const p = pfl([leg(0, k, SIDE.SHORT, 1n, { entryK: 500n * K_DEN })], { capital: 0n });
  const h = harness(snapOf([p], [mkt(k, { buffer: 0n })]));
  await h.keeper.tick();
  assert.equal(h.sends.length, 0);
  assert.equal(h.sims.length, 0, "a hold is decided before any simulation");
  assert.equal(h.keeper.stats.holds, 1);
  assert.match([...h.keeper.alarms.values()].join("\n"), /wind/i);
});

test("loop: a transaction left in flight is not signed again inside the cooldown", async () => {
  const k = key();
  const h = harness(snapOf([pfl([leg(0, k, SIDE.SHORT, 1n)])], [mkt(k)]), { sendErr: () => new TxInFlightError({ sig: "s", raw: Buffer.alloc(0), blockhash: "b", lastValid: 1, signedAtMs: 0, sends: 1, sendErrors: 0, lastSendError: null, stopResend: false }, "test") });
  await h.keeper.tick();
  assert.equal(h.sends.length, 1);
  h.clock.t += 20_000;
  await h.keeper.tick();
  assert.equal(h.sends.length, 1, "the same leg is not sent again while the first may still land");
});

test("loop: ops not named do nothing (dead legs off, vault op on: no Op 13)", async () => {
  const k = key(), v = vaultView([rcpt()]);
  const h = harness(snapOf([pfl([leg(0, k, SIDE.SHORT, 1n)])], [mkt(k)], [v]), { cfg: CFG({ ops: new Set(["vault9"]), vaults: [v.cfg] }) });
  await h.keeper.tick();
  assert.equal(h.sends.length, 1);
  assert.deepEqual([...(h.sends[0] as any[]).at(-1).data], [9], "only the vault op");
  const h2 = harness(snapOf([pfl([leg(0, k, SIDE.SHORT, 1n)])], [mkt(k)], [v]), { cfg: CFG({ ops: new Set(["deadleg"]) }) });
  await h2.keeper.tick();
  assert.equal(h2.sends.length, 1);
  assert.deepEqual([...(h2.sends[0] as any[]).at(-1).data], [13], "only the core op");
});

test("loop: Op 9 for a matured request; Op 8 follows only when nothing else is queued and the exit can be cancelled (its simulation passes)", async () => {
  const ctx = key();
  const v = vaultView([rcpt()], { vault: { totalPendingShares: 1n } });
  v.cfg.matcherCtx = ctx;
  const h = harness(snapOf([], [], [v]), { cfg: CFG({ ops: new Set(["vault9"]), vaults: [v.cfg] }) });
  await h.keeper.tick();
  assert.equal(h.sends.length, 2, "Op 9, then Op 8");
  assert.deepEqual([...(h.sends[0] as any[]).at(-1).data], [9]);
  assert.deepEqual([...(h.sends[1] as any[]).at(-1).data], [8]);
  // more queued shares than this keeper settled (a request that has not matured): Op 8 would fail 515, it is not even attempted
  const v2 = vaultView([rcpt()], { vault: { totalPendingShares: 7n } });
  v2.cfg.matcherCtx = ctx;
  const h2 = harness(snapOf([], [], [v2]), { cfg: CFG({ ops: new Set(["vault9"]), vaults: [v2.cfg] }) });
  await h2.keeper.tick();
  assert.equal(h2.sends.length, 1, "only Op 9");
  // Op 8 refused in simulation (no exit armed): nothing sent, no alarm
  const v3 = vaultView([rcpt()]);
  v3.cfg.matcherCtx = ctx;
  const h3 = harness(snapOf([], [], [v3]), { cfg: CFG({ ops: new Set(["vault9"]), vaults: [v3.cfg] }), simErr: (ixs) => ((ixs.at(-1).data as Buffer)[0] === 8 ? "custom program error: 0x260 (608)" : null) });
  await h3.keeper.tick();
  assert.equal(h3.sends.length, 1);
  assert.equal(h3.keeper.alarms.size, 0);
});

test("loop: nothing at all to do is a healthy tick that sends nothing", async () => {
  const k = key();
  const h = harness(snapOf([pfl([leg(0, k, SIDE.SHORT, 3n)])], [mkt(k)]));
  await h.keeper.tick();
  assert.equal(h.sends.length + h.sims.length, 0);
  assert.equal(h.keeper.health(30_000).code, 0, "a tick that planned nothing must still count as a successful tick");
  assert.equal(h.keeper.stats.lastOkMs, h.clock.t);
});

// ---------------------------------------------------------------- wiring
import { LeanKeeper } from "./keeper.ts";
import { loadLeanConfig } from "./config.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
const FIX = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__/local-opened.json"), "utf8"));
const mkKeeper = (role: string, env: Record<string, string>) => new LeanKeeper({
  cfg: loadLeanConfig(FIX, { LEAN_CLUSTER: "local", LEAN_ROLE: role, ...env }), conn: { getBalance: async () => 1 } as any, payer: Keypair.generate(), live: false, env: { LEAN_CLUSTER: "local", ...env }, log: () => {} });

test("wiring: the keeper has no clean-up loop unless LEAN_CLEANUP names one, and only in roles that crank", () => {
  assert.equal(mkKeeper("all", {}).cleanup, null, "default off");
  assert.equal(mkKeeper("all", { LEAN_CLEANUP: "off" }).cleanup, null);
  assert.ok(mkKeeper("all", { LEAN_CLEANUP: "deadleg" }).cleanup instanceof CleanupKeeper);
  assert.ok(mkKeeper("crank", { LEAN_CLEANUP: "deadleg" }).cleanup);
  assert.equal(mkKeeper("price", { LEAN_CLEANUP: "deadleg" }).cleanup, null, "a price-only process never sends clean-up ops");
  assert.throws(() => mkKeeper("all", { LEAN_CLEANUP: "sweep" }), /LEAN_CLEANUP/);
  const k = mkKeeper("all", { LEAN_CLEANUP: "deadleg" });
  const h = k.health() as any;
  assert.ok("cleanup" in h && h.cleanup && h.cleanup.health, "the clean-up loop is part of the health view");
  assert.equal((mkKeeper("all", {}).health() as any).cleanup, null);
});

// ---------------------------------------------------------------- council r1 on keeper#573 (F1, F2, F3, F5)
const broke = (k: PublicKey) => pfl([leg(0, k, SIDE.SHORT, 1n, { entryK: 500n * K_DEN })], { capital: 0n }); // loss 500, locked 10: bad debt 490

test("F1 planClears: clears are judged on the buffer the earlier clears of the same tick leave: two legs of 490 on a buffer of 900, the second is held", () => {
  const k = key();
  const a = broke(k), b = broke(k);
  const plans = planClears([a, b], mm(mkt(k, { buffer: 900n })), 101n);
  assert.deepEqual(plans.map((x) => x.action).sort(), ["clear", "hold"], "the buffer covers one, not both");
  assert.equal(plans.find((x) => x.action === "hold")!.reason, "would-wind-down");
  const both = planClears([broke(k), broke(k)], mm(mkt(k, { buffer: 1_000_000n })), 101n);
  assert.deepEqual(both.map((x) => x.action), ["clear", "clear"], "a buffer that covers both plans both");
  const exact = planClears([broke(k), broke(k)], mm(mkt(k, { buffer: 980n })), 101n);
  assert.deepEqual(exact.map((x) => x.action).sort(), ["clear", "hold"], "exact cover (bad debt == remaining buffer) empties the buffer: held");
});

test("F1 loop: two bankrupt dead legs on one market with a buffer for one: ONE Op 13 is sent, the other is held (never both in one tick)", async () => {
  const k = key();
  const h = harness(snapOf([broke(k), broke(k)], [mkt(k, { buffer: 900n })]));
  await h.keeper.tick();
  assert.equal(h.sends.length, 1);
  assert.equal(h.keeper.stats.holds, 1);
});

test("F1 loop: even when the buffer covers both, a second buffer-charging clear on the same market waits for the next tick (the chain is re-read between them)", async () => {
  const k = key();
  const h = harness(snapOf([broke(k), broke(k)], [mkt(k, { buffer: 1_000_000n })]));
  await h.keeper.tick();
  assert.equal(h.sends.length, 1, "one buffer-charging clear per market per tick");
  h.clock.t += 61_000;
  await h.keeper.tick();
  assert.equal(h.sends.length, 2, "the next tick sends the other");
});

test("F2 health: the stall limit follows the cleanup loop's own poll, not the caller's: poll 600 s, 181 s after a good tick is code 0 (caller passes 30 s)", async () => {
  const k = key();
  const h = harness(snapOf([], [mkt(k)]), { cfg: CFG({ pollMs: 600_000 }) });
  await h.keeper.tick();
  h.clock.t += 181_000;
  assert.equal(h.keeper.health(30_000).code, 0, "caller passes the crank poll (30 s); the loop polls every 600 s");
  h.clock.t += 3_000_000;
  assert.equal(h.keeper.health(30_000).code, 2, "but 5 polls without a tick is down");
});

test("F3 alarms: a configured vault that cannot be served (load-time alarm) stays raised after the tick", async () => {
  const k = key();
  const snap = { ...snapOf([], [mkt(k)]), alarms: { "vault:Abc": "not an account of the configured vault program" } };
  const h = harness(snap);
  await h.keeper.tick();
  const hl = h.keeper.health(30_000);
  assert.equal(hl.code, 1);
  assert.ok(hl.reasons.some((r) => /vault:Abc/.test(r)), hl.reasons.join("|"));
  h.snap.v = snapOf([], [mkt(k)]);
  h.clock.t += 1_000;
  await h.keeper.tick();
  assert.equal(h.keeper.health(30_000).code, 0, "gone when the next read no longer reports it");
});

test("F5 fairness: with more matured receipts than the budget, every receipt is served in turn (least recently tried first); the same first ones are not retried forever", async () => {
  const recs = Array.from({ length: 13 }, () => rcpt());
  const v = vaultView(recs);
  const h = harness({ slot: 200n, pfls: [], markets: new Map(), vaults: [v] }, { cfg: CFG({ ops: new Set(["vault9"]), maxPerTick: 2, maxPerHour: 120, cooldownMs: 1_000 }) });
  for (let i = 0; i < 7; i++) { await h.keeper.tick(); h.clock.t += 5_000; }
  const served = new Set(h.sends.map((s) => (s[0] as any).keys[1].pubkey.toBase58()));
  assert.equal(served.size, 13, `every one of the 13 receipts was sent within 7 ticks (got ${served.size})`);
});

test("F3 real loadChain: a configured vault owned by another program is raised and the alarm survives the tick (convener repro of council r1)", async () => {
  const PERC2 = key(), DEX2 = key(), vault = key();
  const dex = Buffer.alloc(DEX_SIZE); dex.writeUInt32LE(MAGIC.DEX, 0);
  const conn: any = { getAccountInfo: async (a: PublicKey) => a.equals(DEX2) ? { data: dex, owner: PERC2 } : { data: Buffer.alloc(300), owner: key() }, getSlot: async () => 200 };
  const logs: string[] = [];
  const c = new CleanupKeeper({ conn, payer: Keypair.generate(), percolator: PERC2, dex: DEX2, targets: [], live: true, log: (l) => logs.push(l), cfg: CFG({ ops: new Set(["vault9"]), vaults: [{ program: key(), vault }] }) });
  assert.equal(await c.safeTick(), true);
  const h = c.health(60_000);
  assert.equal(h.code, 1, logs.join("|"));
  assert.ok(h.reasons.some((r) => /not an account of the configured vault program/.test(r)), h.reasons.join("|"));
});
