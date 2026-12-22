/**
 * lean/cleanup.ts — two permissionless clean-up ops that nothing in the stack sent before (percolator-lean#44 / #45 backports of Toly #194 / #236 / #237,
 * APPLY.md of the toly-sync-1222 lane). OFF unless LEAN_CLEANUP names them: the program side (vault Op 9) is not live on every cluster yet.
 *
 *   Core Op 13 ClearDeadLeg   a leg whose side has no open interest, or whose close cap is 0. The program (a653dcf Kernels.closeSingleLegSide, ACTIVE market):
 *                             `oi == 0 || legCloseCap(rawB, oi, raw) == 0`; the vendored planDeadLegs / simWindDownCloseLeg know only `oi == 0` (their text says 118
 *                             otherwise, which was true before 6ad27d5e0), so a cap-0 leg left behind by an ADL is never planned there. Planned here with the exact formula.
 *                             The leg is settled at the market's K as it stands (frozen only while the side's oi is 0; a cap-0 leg is dust-sized but the K can still move) (a loss beyond its capital and locked margin is charged to the market's buffer, no liquidation, no fee).
 *                             A clear whose settlement would empty the buffer (the program then winds the ACTIVE market down) is HELD and raised: this keeper never winds a market down.
 *   Vault Op 9 SettleMaturedWithdrawVault   a queued withdrawal whose unlock slot and lockup have passed is settled by anyone and PAID TO THE RECEIPT OWNER'S token account
 *                             (never the caller). The caller needs no signature from the owner. Only for a vault whose portfolio is flat (the plain 11-account form);
 *                             a vault with open legs needs the live-mark steps and is reported, not served. The owner's payout account is the ATA of the vault's quote mint;
 *                             when it is missing the receipt is reported, the keeper creates nothing for a stranger.
 *   Vault Op 8 CancelVaultAmmExit   after this loop settled the last queued shares of a vault whose `matcherCtx` is configured: simulated, sent only if it passes (no exit armed = a quiet no-op).
 *
 * SAFETY: every send is the simulated instruction list; a failed simulation is never sent; each target has a cooldown (doubling after a failure, capped at 1 h); at most
 * `maxPerTick` sends per tick and `maxPerHour` per rolling hour; at most one Op 13 per portfolio per tick (the second plan was made on the state before the first).
 * A duplicate send is harmless on chain (Op 13 on a flat leg fails invalidSide, Op 9 without a queued request fails 512) but costs a fee, hence the cooldowns.
 *
 *   LEAN_CLEANUP              off (default) | deadleg | vault9 | deadleg,vault9
 *   LEAN_CLEANUP_VAULTS       JSON file [{ "program": <vault program>, "vault": <vault account>, "matcherCtx"?: <OracleAmm ctx for Op 8> }] (vault9)
 *   LEAN_CLEANUP_POLL_MS      tick interval (default 60000)         LEAN_CLEANUP_MAX_PER_TICK  (default 2)
 *   LEAN_CLEANUP_MAX_PER_HOUR (default 12)                          LEAN_CLEANUP_COOLDOWN_MS   per target (default 600000)
 */
import * as fs from "node:fs";
import { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  MAGIC, MARKET_SIZE, PORTFOLIO_SIZE, SIDE, STATUS, clearDeadLeg, deriveDexVault, discoverVaultReceipts, errText, marketState, parseDex, parsePortfolio, parsePvVault,
  planDeadLegs, portfolioDexFilters, portfolioState, pvCancelVaultAmmExit, pvWithdraw, refreshLeg, refreshLegProbe,
  type DeadLegPlan, type LegState, type MktState, type PflState, type PvReceipt, type PvVault, type VaultAccounts,
} from "./vendor/percolator-cli/lean/index.js";
import { errLabel, isTxInFlight, sendIxs, simulateIxs, type SimResult } from "./tx.js";

export type CleanupOp = "deadleg" | "vault9";
export interface CleanupVaultCfg { program: PublicKey; vault: PublicKey; matcherCtx?: PublicKey | null }
export interface CleanupCfg {
  ops: ReadonlySet<CleanupOp>; vaults: CleanupVaultCfg[];
  pollMs: number; maxPerTick: number; maxPerHour: number; cooldownMs: number;
}

// ---------------------------------------------------------------- config
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const pk = (v: unknown, what: string): PublicKey => {
  if (typeof v !== "string" || !B58.test(v)) throw new Error(`LEAN_CLEANUP_VAULTS: ${what} is not a base58 public key`);
  return new PublicKey(v);
};
function envNum(env: Readonly<Record<string, string | undefined>>, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} must be an integer in [${min}, ${max}], got "${raw}"`);
  return v;
}
/** null = off (the default). Every mistake is loud at boot. */
export function parseCleanupEnv(env: Readonly<Record<string, string | undefined>>, readFile: (p: string) => string = (p) => fs.readFileSync(p, "utf8")): CleanupCfg | null {
  const raw = (env.LEAN_CLEANUP ?? "").trim().toLowerCase();
  if (raw === "" || raw === "off") return null;
  const ops = new Set<CleanupOp>();
  for (const n of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (n !== "deadleg" && n !== "vault9") throw new Error(`LEAN_CLEANUP: unknown op "${n}" (off | deadleg | vault9, comma separated)`);
    ops.add(n);
  }
  const vaults: CleanupVaultCfg[] = [];
  if (ops.has("vault9")) {
    const f = env.LEAN_CLEANUP_VAULTS?.trim();
    if (!f) throw new Error("LEAN_CLEANUP=vault9 needs LEAN_CLEANUP_VAULTS (a JSON file: [{\"program\", \"vault\", \"matcherCtx\"?}])");
    const rows = JSON.parse(readFile(f));
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`LEAN_CLEANUP_VAULTS ${f}: expected a non-empty JSON array`);
    if (rows.length > 32) throw new Error(`LEAN_CLEANUP_VAULTS ${f}: at most 32 vaults`);
    for (const [i, x] of rows.entries()) vaults.push({ program: pk(x?.program, `[${i}].program`), vault: pk(x?.vault, `[${i}].vault`), matcherCtx: x?.matcherCtx ? pk(x.matcherCtx, `[${i}].matcherCtx`) : null });
  }
  return {
    ops, vaults,
    pollMs: envNum(env, "LEAN_CLEANUP_POLL_MS", 60_000, 10_000, 3_600_000),
    maxPerTick: envNum(env, "LEAN_CLEANUP_MAX_PER_TICK", 2, 1, 10),
    maxPerHour: envNum(env, "LEAN_CLEANUP_MAX_PER_HOUR", 12, 1, 120),
    cooldownMs: envNum(env, "LEAN_CLEANUP_COOLDOWN_MS", 600_000, 1_000, 86_400_000),
  };
}

// ---------------------------------------------------------------- Core Op 13
/** Kernels.legCloseCap: the part of a leg of `rawB` that a trade can still reduce on a side with open interest `oi` and raw basis `raw`. */
export const legCloseCap = (rawB: bigint, oi: bigint, raw: bigint): bigint => (raw === 0n ? 0n : oi >= raw ? rawB : (rawB * oi) / raw);

/** "oi0": the side has no open interest; "cap0": the leg is open but a trade can close none of it; null: Op 13 does not apply (ACTIVE markets only: a wind-down close is another loop). */
export function isClearableLeg(m: Pick<MktState, "status" | "oiLong" | "oiShort" | "rawBasisLong" | "rawBasisShort">, l: Pick<LegState, "side" | "rawBasis">): "oi0" | "cap0" | null {
  if (m.status !== STATUS.ACTIVE || l.side === SIDE.FLAT || l.rawBasis === 0n) return null;
  const oi = l.side === SIDE.LONG ? m.oiLong : m.oiShort, raw = l.side === SIDE.LONG ? m.rawBasisLong : m.rawBasisShort;
  if (oi === 0n) return "oi0";
  return legCloseCap(l.rawBasis, oi, raw) === 0n ? "cap0" : null;
}

export interface ClearPlan extends DeadLegPlan { kind: "oi0" | "cap0" }
/**
 * Op 13 plans for every clearable leg. The vendored planner models the `oi == 0` form only; a cap-0 leg is the same instruction (on an ACTIVE market it only subtracts the
 * leg's raw basis from the side and keeps oi), so the leg is planned against a COPY of its market whose side has oi 0. The settlement the plan simulates (K, margins, buffer,
 * insurance front) does not read oi, so the simulated result is that of the program. A clear that would put the market into WINDDOWN is a hold ("would-wind-down").
 */
export function planClears(pfls: readonly PflState[], markets: ReadonlyMap<string, MktState>, curSlot: bigint): ClearPlan[] {
  const evalLeg = (p: PflState, l: LegState, kind: "oi0" | "cap0", view: ReadonlyMap<string, MktState>): ClearPlan | null => {
    const m = view.get(l.market)!;
    const v = kind === "oi0" ? view : new Map(view).set(m.key, l.side === SIDE.LONG ? { ...m, oiLong: 0n } : { ...m, oiShort: 0n });
    const item = planDeadLegs([p], v, curSlot).find((x) => x.legIndex === l.index);
    if (!item) return null;
    if (item.action === "clear" && item.close.ok && item.close.settle.windDownTriggered)
      return { ...item, kind, action: "hold", reason: "would-wind-down", detail: `the settlement leaves the market's buffer at 0: the program would wind the market down (bad debt ${item.close.settle.shortfall})` };
    return { ...item, kind };
  };
  // pass 1: every clearable leg judged on the buffer as read; this fixes the ORDER (bankrupt first, the biggest loser first)
  const cand: { p: PflState; l: LegState; kind: "oi0" | "cap0"; first: ClearPlan }[] = [];
  for (const p of pfls) for (const l of p.legs) {
    const m = markets.get(l.market);
    if (!m) continue;
    const kind = isClearableLeg(m, l);
    if (!kind) continue;
    const first = evalLeg(p, l, kind, markets);
    if (first) cand.push({ p, l, kind, first });
  }
  const rank = (d: ClearPlan) => (d.bankrupt ? 0 : d.pnl < 0n ? 1 : 2);
  cand.sort((a, b) => rank(a.first) - rank(b.first) || (a.first.pnl < b.first.pnl ? -1 : a.first.pnl > b.first.pnl ? 1 : 0));
  // pass 2 (council r1 F1): in that order, each clear is judged on the buffer the clears before it leave. A clear that lands takes `bufferPaid` out of its market's buffer, so two
  // bankrupt legs that each fit alone but not together are one clear and one hold, never two clears that empty the buffer and wind the market down.
  const running = new Map(markets);
  const out: ClearPlan[] = [];
  for (const c of cand) {
    const plan = evalLeg(c.p, c.l, c.kind, running);
    if (!plan) continue;
    out.push(plan);
    if (plan.action === "clear" && plan.close.ok && plan.close.settle.bufferPaid > 0n) {
      const m = running.get(plan.market)!;
      running.set(plan.market, { ...m, buffer: m.buffer - plan.close.settle.bufferPaid });
    }
  }
  return out;
}
/** [RefreshLeg / probe of the portfolio's other open legs when the close leaves a shortfall, then Op 13 with their markets trailing]; every one a plain instruction, nobody signs but the fee payer. */
export function clearIxs(plan: ClearPlan, percolator: PublicKey, dex: PublicKey): TransactionInstruction[] {
  const market = new PublicKey(plan.market), portfolio = new PublicKey(plan.portfolio);
  const sib = plan.siblings.map((s) => ({ ...s, key: new PublicKey(s.market) }));
  return [
    ...sib.map((s) => (s.kind === "probe" ? refreshLegProbe : refreshLeg)(percolator, { dex, market: s.key, portfolio })),
    clearDeadLeg(percolator, { dex, market, portfolio, otherMarkets: sib.map((s) => s.key) }),
  ];
}

// ---------------------------------------------------------------- Vault Op 9 / Op 8
export interface VaultView {
  cfg: CleanupVaultCfg; vault: PvVault; accts: VaultAccounts;
  /** the vault portfolio has no open leg and no initial margin: Op 9 is the plain 11-account form */
  flat: boolean;
  receipts: { address: PublicKey; data: PvReceipt }[];
  /** receipt owner (base58) -> the initialized quote-mint token account of that owner, or null when there is none */
  payout: ReadonlyMap<string, PublicKey | null>;
}
export interface SettleTarget { receipt: PublicKey; owner: PublicKey; dest: PublicKey | null; shares: bigint; skip: string | null }
/** Receipts whose request has matured by the program's own gates, in order: unlock slot (514) and lockup (501). */
export function planVaultSettles(v: VaultView, curSlot: bigint): SettleTarget[] {
  const out: SettleTarget[] = [];
  for (const { address, data: r } of v.receipts) {
    if (r.pendingWithdrawShares === 0n) continue;
    if (curSlot < r.withdrawUnlockSlot) continue;
    if (curSlot < r.lastDepositSlot + v.vault.lockupSlots) continue;
    const dest = v.payout.get(r.owner.toBase58()) ?? null;
    out.push({ receipt: address, owner: r.owner, dest, shares: r.pendingWithdrawShares, skip: !v.flat ? "vault-has-open-legs" : v.vault.withdrawDelaySlots === 0n ? "vault-delay-0" : dest === null ? "no-payout-account" : null });
  }
  return out;
}
/** Op 9 = the Op 3 account list with the owner not signing, data [9] (percolator-lean#44 boring_96: `ix.accounts[2].is_signer = false; ix.data = vec![9]`). */
export function settleIx(t: SettleTarget & { dest: PublicKey }, v: VaultView): TransactionInstruction {
  const base = pvWithdraw(v.cfg.program, v.accts, { vault: v.cfg.vault, receipt: t.receipt, owner: t.owner, vaultPortfolio: v.vault.vaultPortfolio, percolatorProgram: v.vault.percolatorProgram, destToken: t.dest, burnShares: 1n });
  return new TransactionInstruction({ programId: base.programId, keys: base.keys.map((k) => ({ ...k, isSigner: false })), data: Buffer.from([9]) });
}

// ---------------------------------------------------------------- the loop
export interface CleanupSnapshot { slot: bigint; pfls: PflState[]; markets: Map<string, MktState>; vaults: VaultView[]; /** raised by the read itself (a configured vault that cannot be served); kept until the next read no longer reports it */ alarms?: Record<string, string> }
export interface CleanupStats { ticks: number; tickErrors: number; consecutiveErrors: number; clears: number; settles: number; cancels: number; holds: number; failed: number; lastOkMs: number | null }
export interface CleanupOptions {
  conn: Connection; payer: Keypair; percolator: PublicKey; dex: PublicKey;
  /** markets the keeper serves (informational: Op 13 is permissionless and is planned for every market a portfolio of this dex holds a leg on) */
  targets: { symbol: string; key: PublicKey }[];
  cfg: CleanupCfg; live: boolean;
  log?: (l: string) => void; now?: () => number; cuLimit?: number;
  /** test seams */
  load?: () => Promise<CleanupSnapshot>;
  simulate?: (ixs: TransactionInstruction[]) => Promise<SimResult>;
  send?: (ixs: TransactionInstruction[]) => Promise<string>;
}
const short = (k: string) => `${k.slice(0, 6)}…`;
const HOUR = 3_600_000, MAX_BACKOFF = HOUR, INFLIGHT_COOLDOWN = 150_000;
type Attempt = "sent" | "dry" | "failed" | "inflight" | "transient";

export class CleanupKeeper {
  readonly stats: CleanupStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, clears: 0, settles: 0, cancels: 0, holds: 0, failed: 0, lastOkMs: null };
  /** what needs a human: holds, skipped receipts, repeatedly failing targets. Rebuilt every tick. */
  readonly alarms = new Map<string, string>();
  private readonly o: CleanupOptions;
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private readonly until = new Map<string, number>();
  private readonly fails = new Map<string, { n: number; why: string }>();
  private readonly lastTry = new Map<string, number>();
  private readonly sentAt: number[] = [];
  private readonly cancelDue = new Set<string>();
  private readonly said = new Map<string, number>();
  private tickStartMs: number | null = null;

  constructor(o: CleanupOptions) { this.o = o; this.log = o.log ?? ((l) => console.log(l)); this.now = o.now ?? Date.now; }

  private cooling(k: string): boolean { return (this.until.get(k) ?? 0) > this.now(); }
  private cool(k: string, ms: number) { this.until.set(k, this.now() + ms); }
  private sayOnce(k: string, line: string, everyMs = 600_000) { const t = this.now(); if ((this.said.get(k) ?? -Infinity) + everyMs <= t) { this.said.set(k, t); this.log(line); } }
  private hourly(): number { const t = this.now(); while (this.sentAt.length && this.sentAt[0] <= t - HOUR) this.sentAt.shift(); return this.sentAt.length; }

  private simulate(ixs: TransactionInstruction[]): Promise<SimResult> { return (this.o.simulate ?? ((x) => simulateIxs(this.o.conn, this.o.payer, x, this.o.cuLimit ?? 400_000, { retries: 2 })))(ixs); }
  private send(ixs: TransactionInstruction[]): Promise<string> { return (this.o.send ?? ((x) => sendIxs(this.o.conn, this.o.payer, x, this.o.cuLimit ?? 400_000)))(ixs); }

  /** simulate, then (live) send exactly those instructions; never sends what failed to simulate */
  private async attempt(k: string, what: string, ixs: TransactionInstruction[]): Promise<Attempt> {
    let sim: SimResult;
    this.lastTry.set(k, this.now());
    try { sim = await this.simulate(ixs); } catch (e) { this.log(`WARNING cleanup ${what}: simulation unavailable (${errText(e).slice(0, 120)}), retried next tick`); return "transient"; }
    if (sim.err) {
      if (sim.transient) { this.log(`WARNING cleanup ${what}: simulation hit an infrastructure error, retried next tick`); return "transient"; }
      const f = this.fails.get(k) ?? { n: 0, why: "" };
      this.fails.set(k, { n: f.n + 1, why: sim.err.slice(0, 120) });
      this.cool(k, Math.min(this.o.cfg.cooldownMs * 2 ** f.n, MAX_BACKOFF));
      this.stats.failed++; this.alarms.set(`fail:${k.slice(0, 40)}`, sim.err.slice(0, 120));
      this.log(`WARNING cleanup ${what}: not sent, the simulation fails: ${sim.err.slice(0, 160)}`);
      return "failed";
    }
    this.fails.delete(k);
    if (!this.o.live) { this.cool(k, this.o.cfg.cooldownMs); this.sayOnce(`dry:${k}`, `DRY would send cleanup ${what} (simulation ok)`); return "dry"; }
    this.sentAt.push(this.now());
    try {
      const sig = await this.send(ixs);
      this.cool(k, this.o.cfg.cooldownMs);
      this.log(`CLEANUP ${what} | ${sig}`);
      return "sent";
    } catch (e) {
      if (isTxInFlight(e)) { this.cool(k, Math.max(this.o.cfg.cooldownMs, INFLIGHT_COOLDOWN)); this.log(`WARNING cleanup ${what}: sent, outcome unknown (${errText(e).slice(0, 100)}); not signed again before ${INFLIGHT_COOLDOWN / 1000}s`); return "inflight"; }
      const f = this.fails.get(k) ?? { n: 0, why: "" };
      this.fails.set(k, { n: f.n + 1, why: errLabel(e).slice(0, 120) });
      this.cool(k, Math.min(this.o.cfg.cooldownMs * 2 ** f.n, MAX_BACKOFF));
      this.stats.failed++; this.alarms.set(`fail:${k.slice(0, 40)}`, errLabel(e).slice(0, 120));
      this.log(`WARNING cleanup ${what}: send failed: ${errLabel(e).slice(0, 160)}`);
      return "failed";
    }
  }

  private async loadChain(): Promise<CleanupSnapshot> {
    const { conn, percolator: P, dex } = this.o, ops = this.o.cfg.ops;
    let slot: bigint | null = null;
    const pfls: PflState[] = [], markets = new Map<string, MktState>();
    if (ops.has("deadleg")) {
      const rows = await conn.getProgramAccounts(P, { commitment: "confirmed", filters: portfolioDexFilters(dex) });
      for (const r of rows) { const d = Buffer.from(r.account.data); if (d.length === PORTFOLIO_SIZE && d.readUInt32LE(0) === MAGIC.PORTFOLIO) { const p = portfolioState(r.pubkey, d); if (p.dex === dex.toBase58() && p.legs.some((l) => l.side !== SIDE.FLAT && l.rawBasis > 0n)) pfls.push(p); } }
      const want = new Map<string, PublicKey>();
      for (const p of pfls) for (const l of p.legs) if (l.side !== SIDE.FLAT && l.rawBasis > 0n && !want.has(l.market)) want.set(l.market, new PublicKey(l.market));
      const keys = [...want.values()];
      for (let i = 0; i < keys.length; i += 100) {
        const part = await conn.getMultipleAccountsInfoAndContext(keys.slice(i, i + 100), "confirmed");
        slot ??= BigInt(part.context.slot);
        part.value.forEach((a, j) => { if (a && a.owner.equals(P) && a.data.length === MARKET_SIZE && Buffer.from(a.data).readUInt32LE(0) === MAGIC.MARKET) markets.set(keys[i + j].toBase58(), marketState(keys[i + j], Buffer.from(a.data))); });
      }
    }
    const vaults: VaultView[] = [], alarms: Record<string, string> = {};
    if (ops.has("vault9")) {
      const dexAcc = await conn.getAccountInfo(dex, "confirmed");
      if (!dexAcc) throw new Error(`dex ${dex.toBase58()} not found`);
      const quoteMint = parseDex(Buffer.from(dexAcc.data)).quoteMint;
      const mintAcc = await conn.getAccountInfo(quoteMint, "confirmed");
      if (!mintAcc) throw new Error(`quote mint ${quoteMint.toBase58()} not found`);
      for (const cfg of this.o.cfg.vaults) {
        const va = await conn.getAccountInfo(cfg.vault, "confirmed");
        if (!va || !va.owner.equals(cfg.program)) { alarms[`vault:${short(cfg.vault.toBase58())}`] = "not an account of the configured vault program"; continue; }
        const vault = parsePvVault(Buffer.from(va.data));
        if (!vault.percolatorProgram.equals(P) || !vault.dex.equals(dex)) { alarms[`vault:${short(cfg.vault.toBase58())}`] = "belongs to another core program or dex"; continue; }
        const pa = await conn.getAccountInfo(vault.vaultPortfolio, "confirmed");
        const pf = pa ? parsePortfolio(Buffer.from(pa.data)) : null;
        const flat = !!pf && pf.totalIm === 0n && pf.legs.every((l) => l.sideName === "flat" || l.rawBasis === 0n);
        const receipts = (await discoverVaultReceipts(conn, cfg.program, { vault: cfg.vault })).filter((r) => r.data.pendingWithdrawShares > 0n).map((r) => ({ address: r.address, data: r.data }));
        const owners = [...new Map(receipts.map((r) => [r.data.owner.toBase58(), r.data.owner])).values()];
        const atas = owners.map((o) => getAssociatedTokenAddressSync(quoteMint, o, true, mintAcc.owner));
        const payout = new Map<string, PublicKey | null>();
        for (let i = 0; i < atas.length; i += 100) {
          const part = await conn.getMultipleAccountsInfo(atas.slice(i, i + 100), "confirmed");
          part.forEach((a, j) => {
            const d = a ? Buffer.from(a.data) : null, o = owners[i + j];
            const ok = !!a && !!d && a.owner.equals(mintAcc.owner) && d.length >= 165 && new PublicKey(d.subarray(0, 32)).equals(quoteMint) && new PublicKey(d.subarray(32, 64)).equals(o) && d[108] === 1;
            payout.set(o.toBase58(), ok ? atas[i + j] : null);
          });
        }
        vaults.push({ cfg, vault, accts: { dex, mint: quoteMint, vault: deriveDexVault(P, dex)[0], tokenProgram: mintAcc.owner }, flat, receipts, payout });
      }
    }
    return { slot: slot ?? BigInt(await conn.getSlot("confirmed")), pfls, markets, vaults, alarms };
  }

  async tick(): Promise<void> {
    const snap = await (this.o.load ?? (() => this.loadChain()))();
    const curSlot = snap.slot + 1n, ops = this.o.cfg.ops, cfg = this.o.cfg;
    this.alarms.clear();
    for (const [k, v] of Object.entries(snap.alarms ?? {})) this.alarms.set(k, v);
    for (const [k, f] of this.fails) if (this.cooling(k)) this.alarms.set(`fail:${k.slice(0, 40)}`, f.why);
    let budget = Math.min(cfg.maxPerTick, Math.max(0, cfg.maxPerHour - this.hourly()));
    const attempted = () => { budget--; return budget >= 0; };
    let holds = 0;
    const used = new Set<string>(), charged = new Set<string>();
    if (ops.has("deadleg")) {
      for (const plan of planClears(snap.pfls, snap.markets, curSlot)) {
        const sym = `${short(plan.market)} ${plan.kind} leg ${plan.legIndex} of ${short(plan.portfolio)}`;
        if (plan.action === "hold") { holds++; this.alarms.set(`hold:${plan.portfolio.slice(0, 12)}:${plan.legIndex}`, `${sym}: ${plan.reason}`); this.sayOnce(`hold:${plan.portfolio}:${plan.legIndex}:${plan.reason}`, `HOLD cleanup ${sym} [${plan.reason}] ${plan.detail}`); continue; }
        const k = `clear:${plan.portfolio}:${plan.legIndex}`;
        if (this.cooling(k) || used.has(plan.portfolio) || budget <= 0) continue;
        const charges = plan.close.ok && plan.close.settle.bufferPaid > 0n;
        if (charges && charged.has(plan.market)) continue; // the next tick re-reads the chain: the buffer another clear just took is seen, not guessed
        used.add(plan.portfolio);
        attempted();
        const r = await this.attempt(k, `Op 13 ClearDeadLeg ${sym} (${plan.reason}, ${plan.detail})`, clearIxs(plan, this.o.percolator, this.o.dex));
        if (r === "sent") this.stats.clears++;
        if (charges && (r === "sent" || r === "dry" || r === "inflight")) charged.add(plan.market);
      }
    }
    if (ops.has("vault9")) {
      for (const v of snap.vaults) {
        const vk = v.cfg.vault.toBase58();
        let settled = 0n;
        const tried = (t: SettleTarget) => this.lastTry.get(`settle:${t.receipt.toBase58()}`) ?? 0;
        for (const t of planVaultSettles(v, curSlot).sort((a, b) => tried(a) - tried(b))) {
          const sym = `receipt ${short(t.receipt.toBase58())} of vault ${short(vk)} (${t.shares} shares to ${short(t.owner.toBase58())})`;
          if (t.skip || !t.dest) { holds++; this.alarms.set(`skip:${t.receipt.toBase58().slice(0, 12)}`, `${sym}: ${t.skip}`); this.sayOnce(`skip:${t.receipt.toBase58()}:${t.skip}`, `SKIP cleanup ${sym} [${t.skip}]`); continue; }
          const k = `settle:${t.receipt.toBase58()}`;
          if (this.cooling(k) || budget <= 0) continue;
          attempted();
          const r = await this.attempt(k, `Op 9 SettleMaturedWithdrawVault ${sym}`, [settleIx({ ...t, dest: t.dest }, v)]);
          if (r === "sent" || r === "dry") { settled += t.shares; if (r === "sent") { this.stats.settles++; this.cancelDue.add(vk); } }
        }
        const ctx = v.cfg.matcherCtx;
        if (ctx && this.cancelDue.has(vk) && v.vault.totalPendingShares - settled === 0n && budget > 0 && !this.cooling(`cancel:${vk}`)) {
          attempted();
          const k = `cancel:${vk}`, what = `Op 8 CancelVaultAmmExit of vault ${short(vk)}`;
          const ix = pvCancelVaultAmmExit(v.cfg.program, { vault: v.cfg.vault, vaultPortfolio: v.vault.vaultPortfolio, matcherProgram: v.vault.matcherProgram, matcherCtx: ctx });
          let sim: SimResult | null = null;
          try { sim = await this.simulate([ix]); } catch (e) { this.log(`WARNING cleanup ${what}: simulation unavailable (${errText(e).slice(0, 100)})`); }
          if (sim && sim.err && !sim.transient) { this.cancelDue.delete(vk); this.log(`cleanup ${what}: nothing to cancel (${sim.err.slice(0, 100)})`); }
          else if (sim && !sim.err) {
            const r = await this.attempt(k, what, [ix]);
            if (r === "sent") { this.stats.cancels++; this.cancelDue.delete(vk); }
          }
        }
      }
    }
    this.stats.holds = holds;
    this.stats.lastOkMs = this.now();
  }

  async safeTick(): Promise<boolean> {
    this.tickStartMs = this.now();
    try { await this.tick(); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; } catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++;
      this.log(`WARNING cleanup tick failed (${this.stats.consecutiveErrors} in a row): ${errText(e).slice(0, 200)}`); return false;
    } finally { this.tickStartMs = null; }
  }
  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    while (!signal.aborted) {
      const t0 = this.now();
      await this.safeTick();
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      const wait = Math.max(250, this.o.cfg.pollMs - (this.now() - t0));
      await new Promise<void>((res) => { const t = setTimeout(done, wait); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }
  /** 0 ok / 1 something needs a human (a hold, a skipped receipt, a target that keeps failing) / 2 ticks failing / 3 never succeeded */
  health(pollMs: number): { code: 0 | 1 | 2 | 3; reasons: string[] } {
    const s = this.stats, t = this.now();
    if (s.lastOkMs === null) return { code: s.consecutiveErrors >= 3 ? 2 : 3, reasons: ["cleanup: no successful tick yet"] };
    const lim = Math.max(180_000, 5 * Math.max(pollMs, this.o.cfg.pollMs)), sinceOk = Math.round((t - s.lastOkMs) / 1000);
    if (s.consecutiveErrors >= 3) return { code: 2, reasons: [`cleanup ticks failing (${s.consecutiveErrors} in a row)`] };
    if (t - s.lastOkMs > lim) {
      if (this.tickStartMs !== null && t - this.tickStartMs <= 3 * lim) return { code: 1, reasons: [`cleanup tick slow: running ${Math.round((t - this.tickStartMs) / 1000)}s`] };
      return { code: 2, reasons: [`cleanup: no tick completed for ${sinceOk}s`] };
    }
    const reasons = [...this.alarms.entries()].map(([k, v]) => `cleanup ${k}: ${v.slice(0, 90)}`);
    return { code: reasons.length ? 1 : 0, reasons };
  }
}
