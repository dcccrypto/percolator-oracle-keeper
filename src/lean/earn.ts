/**
 * lean/earn.ts — permissionless keeper job of Companions.EarnTranche: pay Earn users after an OUTSIDER settled a batch.
 *
 * Anybody can settle a launched batch with the vault's Op 9 and send the money to any quote account the tranche PDA owns. Tickets are paid from the pinned
 * `cashTok`, and after 216,000 slots (a day) the claims go ahead with whatever is there. Each tick, per tranche, ONLY when such a settle is visible
 * (cfg.extActive 1 or 2, or the receipt's queue is empty while cfg.pvQueued > 0):
 *   Sweep (op 10)        every PDA-owned quote account with money except `cashTok`, largest first
 *   CloseBatch (op 7)    only to reconcile when nothing was swept (all the money already in `cashTok`): on a settled batch it records the settle and returns
 *   ClaimSettled (op 9)  every launched open ticket, to the owner's associated token account (created idempotently, capped per tick), never with the
 *                        owner's early-claim minimum: the program says when a stranger may (1112 until then);
 *                        an owner whose associated account cannot take money (given to somebody else, frozen) is paid into a new account they own;
 *                        Materialize (op 11) first for a junior ticket of a partially launched group
 * Crumbs (together under 1/10,000 of what is owed) stay where they are. Claims are HELD while another stray account could not be swept and `cashTok` is short of what the vault owed: the keeper never pays users less than it could.
 * Every transaction is simulated before it is sent; all of them are idempotent on chain (a second copy fails or moves nothing).
 *
 * Off unless LEAN_EARN=1. Low priority: one request at a time, a pause between sends, a long poll.
 *   LEAN_EARN_POLL_MS (30000)  LEAN_EARN_DISCOVER_MS (600000)  LEAN_EARN_MAX_ATA_PER_TICK (4)  LEAN_EARN_MAX_SENDS_PER_TICK (12)  LEAN_EARN_SEND_GAP_MS (1500)
 */
import { Connection, Keypair, PublicKey, SystemProgram, type AccountInfo, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createInitializeAccount3Instruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { errText } from "./vendor/percolator-cli/lean/index.js";
import { PV_RECEIPT_SIZE, parsePvReceipt } from "./vendor/percolator-cli/lean/percolator-vault.js";
import {
  Class, TERR, TICKET_SIZE, TRANCHE_CFG_SIZE, claimSettled, closeBatch, deriveTranchePda, isLaunched, materialize, parseCfg, parseTicket, sweep,
  type Ticket, type TrancheCfg,
} from "./vendor/companions/earn-tranche.js";
import { deployedProgramId } from "./discover.ts";
import { customCode, errLabel, sendIxs, simulateIxs } from "./tx.js";

type Env = Readonly<Record<string, string | undefined>>;

export interface EarnOptions {
  conn: Connection; payer: Keypair; live: boolean;
  /** the EarnTranche program and the stack's quote mint (a tranche of another mint is not this deployment's) */
  program: PublicKey; quoteMint: PublicKey;
  log?: (l: string) => void; now?: () => number;
  pollMs?: number; discoverMs?: number; maxAtaPerTick?: number; maxSendsPerTick?: number; sendGapMs?: number; cuLimit?: number;
  /** false = the payer must not spend rent now (the keeper's payer-balance alarm is critical) */
  spendOk?: () => boolean;
}

export interface EarnStats {
  ticks: number; tickErrors: number; consecutiveErrors: number;
  /** tranches with an outside-settled batch at the last tick */
  settled: number;
  reconciles: number; sweeps: number; claims: number; atasCreated: number; failed: number; lastOkMs: number | null;
}

interface Tranche { cfg: PublicKey; receipt: PublicKey }
type Sent = { state: "sent" | "dry" | "capped" } | { state: "refused"; err: string };

const chunks = <T>(a: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const u64 = (b: Buffer, o: number) => b.readBigUInt64LE(o);
/** a token account of `owner` that can receive `mint` */
const usable = (d: Buffer, mint: PublicKey, owner: PublicKey) => d.length === 165 && mint.equals(new PublicKey(d.subarray(0, 32))) && owner.equals(new PublicKey(d.subarray(32, 64))) && d[108] === 1;

export class EarnKeeper {
  readonly stats: EarnStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, settled: 0, reconciles: 0, sweeps: 0, claims: 0, atasCreated: 0, failed: 0, lastOkMs: null };
  /** `<cfg>:<what>` -> text; reported as health code 1 */
  readonly alarms = new Map<string, string>();
  private readonly o: EarnOptions;
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private known: Tranche[] | null = null;
  private scannedMs = 0;
  private turn = 0;
  private nonce = 0;
  private sendsLeft = 0;
  private atasLeft = 0;
  private tokRent: number | null = null;
  private sentThisTick = 0;
  /** the EarnTranche program served */
  readonly program: PublicKey;

  constructor(o: EarnOptions) { this.o = o; this.program = o.program; this.log = o.log ?? ((l) => console.log(l)); this.now = o.now ?? Date.now; }

  /** every tranche cfg of the program with the stack's quote mint; scanned every `discoverMs` (a failed rescan keeps the last list) */
  private async tranches(): Promise<Tranche[]> {
    const every = this.o.discoverMs ?? 600_000, t = this.now();
    if (this.known && t - this.scannedMs < every) return this.known;
    try {
      const rows = await this.o.conn.getProgramAccounts(this.o.program, { commitment: "confirmed", filters: [{ dataSize: TRANCHE_CFG_SIZE }] });
      this.known = rows.flatMap((r) => {
        try { const c = parseCfg(Buffer.from(r.account.data)); return c.quoteMint.equals(this.o.quoteMint) ? [{ cfg: r.pubkey, receipt: c.pvReceipt }] : []; } catch { return []; }
      });
      this.scannedMs = t;
    } catch (e) {
      if (!this.known) throw e;
      this.scannedMs = t - every + 60_000;
      this.log(`WARNING earn: tranche scan failed, keeping ${this.known.length} known: ${errText(e).slice(0, 120)}`);
    }
    return this.known;
  }

  private alarm(cfg: PublicKey, what: string, text: string): void {
    const k = `${cfg.toBase58()}:${what}`;
    if (!this.alarms.has(k)) this.log(`ALARM earn ${cfg.toBase58()}: ${text}`);
    this.alarms.set(k, text);
  }
  private clear(cfg: PublicKey, ...what: string[]): void { for (const w of what) this.alarms.delete(`${cfg.toBase58()}:${w}`); }

  /** simulate, then (live) sign and send; counts against the per-tick caps. Never throws: a failed transaction must not stop the others. */
  private async send(label: string, ixs: TransactionInstruction[], atas = 0, signers: Keypair[] = []): Promise<Sent> {
    if (this.sendsLeft <= 0) return { state: "capped" };
    const cu = (this.o.cuLimit ?? 600_000) - (this.nonce = (this.nonce + 1) % 1000);
    try {
      const sim = await simulateIxs(this.o.conn, this.o.payer, ixs, cu);
      if (sim.err) return { state: "refused", err: sim.err };
      this.sendsLeft--; this.atasLeft -= atas; // before the send: an unconfirmed one may still land and spend
      if (!this.o.live) { this.log(`DRY would earn ${label} (simulation OK)`); return { state: "dry" }; }
      if (this.sentThisTick++ > 0) await new Promise<void>((r) => setTimeout(r, this.o.sendGapMs ?? 1_500));
      const sig = await sendIxs(this.o.conn, this.o.payer, ixs, cu, signers);
      this.log(`EARN ${label} | ${sig}`);
      return { state: "sent" };
    } catch (e) { return { state: "refused", err: errLabel(e).slice(0, 200) }; }
  }

  private async tickTranche(cfg: PublicKey, info: AccountInfo<Buffer> | null, receipt: AccountInfo<Buffer> | null): Promise<boolean> {
    if (!info || !info.owner.equals(this.o.program)) return false;
    const c = parseCfg(Buffer.from(info.data));
    // settled but not yet recorded by the program: PV's queue is gone while the cfg still expects it
    const unrecorded = c.extActive === 0n && c.pvQueued > 0n && !!receipt && receipt.owner.equals(c.pvProgram) && receipt.data.length === PV_RECEIPT_SIZE
      && parsePvReceipt(Buffer.from(receipt.data)).pendingWithdrawShares === 0n;
    if (c.extActive === 0n && !unrecorded) { this.clear(cfg, "held", "waiting", "claim", "ata", "payer", "reconcile", "tick"); return false; }
    const pda = deriveTranchePda(this.o.program, cfg)[0];
    if (!(await this.collect(cfg, c, pda))) return true;
    await this.claim(cfg, c, pda);
    return true;
  }

  /** sweep the stray accounts, record the settle; false = do not claim now */
  private async collect(cfg: PublicKey, c: TrancheCfg, pda: PublicKey): Promise<boolean> {
    const rows = (await this.o.conn.getTokenAccountsByOwner(pda, { mint: c.quoteMint }, "confirmed")).value;
    let cash = 0n;
    const strays: { key: PublicKey; amount: bigint }[] = [];
    for (const r of rows) {
      const d = Buffer.from(r.account.data);
      if (d.length !== 165) continue;
      const amount = u64(d, 64);
      if (r.pubkey.equals(c.cashTok)) cash = amount;
      else if (amount > 0n) strays.push({ key: r.pubkey, amount });
    }
    strays.sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : a.key.toBase58() < b.key.toBase58() ? -1 : 1));
    const owed = c.extActive === 0n ? c.exitCapExp : c.extCap;
    // crumbs together under 1/10,000 of what is owed: anybody can send them, so they neither hold the claims nor use up the sends before them
    let crumbs = 0n; while (strays.length && (crumbs + strays[strays.length - 1].amount) * 10_000n < owed) crumbs += strays.pop()!.amount;
    let recorded = c.extActive !== 0n, unswept = 0;
    for (const s of strays) {
      const r = await this.send(`sweep ${s.amount} from ${s.key.toBase58()} (tranche ${cfg.toBase58()})`,
        [sweep(this.o.program, { cfg, receipt: c.pvReceipt, srcTok: s.key, cashTok: c.cashTok, pda, quoteMint: c.quoteMint })]);
      if (r.state === "sent") { this.stats.sweeps++; recorded = true; cash += s.amount; continue; }
      // 1113 notExt: a program that refuses a Sweep once the batch is final. That money can never come in: nothing to hold claims for.
      if (r.state === "refused" && customCode(r.err) === TERR.notExt) continue;
      unswept++;
      if (r.state === "refused") { this.stats.failed++; this.log(`WARNING earn ${cfg.toBase58()}: sweep of ${s.key.toBase58()} failed: ${r.err.slice(0, 160)}`); }
    }
    if (!recorded) {
      const r = await this.send(`record the settle (tranche ${cfg.toBase58()})`,
        [closeBatch(this.o.program, { cfg, pvProgram: c.pvProgram, vault: c.pvVault, receipt: c.pvReceipt, pda, vaultPfl: c.pvPortfolio })]);
      if (r.state === "sent") { this.stats.reconciles++; recorded = true; }
      else if (r.state === "refused") { this.stats.failed++; this.alarm(cfg, "reconcile", `the settle cannot be recorded: ${r.err.slice(0, 160)}`); }
    }
    if (recorded) this.clear(cfg, "reconcile");
    if (unswept > 0 && cash < owed) { this.alarm(cfg, "held", `claims held: ${unswept} stray account(s) not swept and cashTok has ${cash} of ${owed}`); return false; }
    this.clear(cfg, "held");
    return recorded;
  }

  private async claim(cfg: PublicKey, c: TrancheCfg, pda: PublicKey): Promise<void> {
    const rows = await this.o.conn.getProgramAccounts(this.o.program, { commitment: "confirmed", filters: [{ dataSize: TICKET_SIZE }, { memcmp: { offset: 8, bytes: cfg.toBase58() } }] });
    const tickets: { key: PublicKey; t: Ticket }[] = [];
    for (const r of rows) {
      const t = parseTicket(Buffer.from(r.account.data));
      if (t && t.cfg.equals(cfg) && isLaunched(c, t)) tickets.push({ key: r.pubkey, t });
    }
    tickets.sort((a, b) => (a.t.ticketNo < b.t.ticketNo ? -1 : 1));
    const plan = tickets.map(({ key, t }) => ({
      key, t, dest: getAssociatedTokenAddressSync(c.quoteMint, t.owner, true),
      // a partially launched junior ticket: the rest of its escrow is minted back by Materialize before the claim
      back: t.cls === Class.junior && t.state === 0 && c.grpJFill < c.grpJ.sh ? getAssociatedTokenAddressSync(c.juniorMint, t.owner, true) : null,
    }));
    // the accounts to pay into. have: usable as it is; blocked: a token account that is not its owner's any more, or frozen (whoever owns it can do that, and it
    // must not leave the batch unpaid: the next batch cannot launch before every ticket is). Only a token account counts: anybody can send lamports to the
    // address first, and the idempotent create still works then.
    const have = new Set<string>(), blocked = new Set<string>();
    for (const part of chunks(plan.flatMap((p) => [{ a: p.dest, mint: c.quoteMint, o: p.t.owner }, ...(p.back ? [{ a: p.back, mint: c.juniorMint, o: p.t.owner }] : [])]), 100))
      (await this.o.conn.getMultipleAccountsInfo(part.map((x) => x.a), "confirmed")).forEach((a, i) => {
        if (a?.owner.equals(TOKEN_PROGRAM_ID)) (usable(Buffer.from(a.data), part[i].mint, part[i].o) ? have : blocked).add(part[i].a.toBase58());
      });
    if (blocked.size) this.tokRent ??= await this.o.conn.getMinimumBalanceForRentExemption(165);
    let bad = 0, deferred = 0, broke = 0;
    for (const p of plan) {
      const create = [[p.dest, c.quoteMint] as const, ...(p.back ? [[p.back, c.juniorMint] as const] : [])].filter(([a]) => !have.has(a.toBase58()));
      if (create.length && this.o.spendOk && !this.o.spendOk()) { broke++; continue; }
      if (create.length > this.atasLeft) { deferred++; continue; }
      const signers: Keypair[] = [], made: TransactionInstruction[] = [];
      const [dest, back] = [[p.dest, c.quoteMint] as const, [p.back, c.juniorMint] as const].map(([a, mint]) => {
        if (!a || have.has(a.toBase58())) return a;
        if (!blocked.has(a.toBase58())) { made.push(createAssociatedTokenAccountIdempotentInstruction(this.o.payer.publicKey, a, p.t.owner, mint)); return a; }
        const k = Keypair.generate(); signers.push(k);
        made.push(SystemProgram.createAccount({ fromPubkey: this.o.payer.publicKey, newAccountPubkey: k.publicKey, lamports: this.tokRent!, space: 165, programId: TOKEN_PROGRAM_ID }),
          createInitializeAccount3Instruction(k.publicKey, mint, p.t.owner));
        return k.publicKey;
      });
      const ixs = [
        ...made,
        ...(back ? [materialize(this.o.program, { cfg, ticket: p.key, ownerWallet: p.t.owner, back: { juniorMint: c.juniorMint, ownerShareTok: back, pda } })] : []),
        claimSettled(this.o.program, { cfg, ticket: p.key, ownerWallet: p.t.owner, destTok: dest!, cashTok: c.cashTok, pda, quoteMint: c.quoteMint }),
      ];
      const r = await this.send(`claim ticket ${p.key.toBase58()} for ${p.t.owner.toBase58()} (tranche ${cfg.toBase58()})`, ixs, create.length, signers);
      if (r.state === "capped") break;
      if (r.state === "refused") {
        // not final yet: that holds for every ticket of the batch
        if (customCode(r.err) === TERR.extNotFinal) { this.alarm(cfg, "waiting", "settled batch: waiting for its cash (claims open when enough is in cashTok, or after a day)"); return; }
        bad++; this.stats.failed++;
        this.log(`WARNING earn ${cfg.toBase58()}: claim of ${p.key.toBase58()} failed: ${r.err.slice(0, 160)}`);
        continue;
      }
      if (r.state === "sent") { this.stats.claims++; this.stats.atasCreated += create.length; for (const [a] of create) if (!blocked.has(a.toBase58())) have.add(a.toBase58()); }
    }
    this.clear(cfg, "waiting", "claim", "ata", "payer");
    if (bad) this.alarm(cfg, "claim", `${bad} claim(s) fail (see WARNING lines)`);
    if (deferred) this.alarm(cfg, "ata", `${deferred} claim(s) wait for a token account (LEAN_EARN_MAX_ATA_PER_TICK)`);
    if (broke) this.alarm(cfg, "payer", `${broke} claim(s) need a token account and the payer balance is critical`);
  }

  async tick(): Promise<void> {
    const list = await this.tranches();
    this.sendsLeft = this.o.maxSendsPerTick ?? 12; this.atasLeft = this.o.maxAtaPerTick ?? 4; this.sentThisTick = 0;
    const infos: (AccountInfo<Buffer> | null)[] = [];
    for (const part of chunks(list.flatMap((t) => [t.cfg, t.receipt]), 100)) infos.push(...await this.o.conn.getMultipleAccountsInfo(part, "confirmed"));
    let bad = 0, settled = 0;
    const start = list.length ? this.turn++ % list.length : 0; // rotate: the per-tick caps must not always go to the same tranche
    for (let k = 0; k < list.length; k++) {
      const i = (start + k) % list.length, { cfg } = list[i];
      try { if (await this.tickTranche(cfg, infos[2 * i], infos[2 * i + 1])) settled++; this.clear(cfg, "tick"); }
      catch (e) { bad++; settled++; this.stats.failed++; this.alarm(cfg, "tick", errLabel(e).slice(0, 200)); }
    }
    this.stats.settled = settled;
    if (bad) throw new Error(`${bad} tranche(s) failed this tick`);
    this.stats.lastOkMs = this.now();
  }

  async safeTick(): Promise<boolean> {
    try { await this.tick(); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; } catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++;
      this.log(`WARNING earn tick failed (${this.stats.consecutiveErrors} in a row): ${errText(e).slice(0, 200)}`); return false;
    }
  }

  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    while (!signal.aborted) {
      await this.safeTick();
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      await new Promise<void>((res) => { const t = setTimeout(done, this.o.pollMs ?? 30_000); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }

  /** at most degraded (1): this job must never mark the market cranks as down */
  health(): { code: 0 | 1; reasons: string[] } {
    const s = this.stats, pollMs = this.o.pollMs ?? 30_000;
    const reasons = [...this.alarms.entries()].map(([k, v]) => `earn ${k.slice(0, 8)}: ${v.slice(0, 90)}`);
    if (s.consecutiveErrors >= 3) reasons.unshift(`earn ticks failing (${s.consecutiveErrors} in a row)`);
    else if (s.lastOkMs !== null && this.now() - s.lastOkMs > Math.max(600_000, 10 * pollMs)) reasons.unshift(`earn: no successful tick for ${Math.round((this.now() - s.lastOkMs) / 1000)}s`);
    return { code: reasons.length ? 1 : 0, reasons };
  }
}

export const earnEnabled = (env: Env): boolean => /^(1|on|true|yes)$/i.test((env.LEAN_EARN ?? "").trim());

const envInt = (env: Env, name: string, def: number, min: number, max: number): number => {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} must be an integer in [${min}, ${max}], got "${raw}"`);
  return v;
};

/** The Earn job of a keeper process, from the env switch and the public stack manifest. null = switched off, or the stack deploys no EarnTranche. */
export function earnFromEnv(a: { env: Env; stack: any; conn: Connection; payer: Keypair; live: boolean; log?: (l: string) => void; now?: () => number; spendOk?: () => boolean }): EarnKeeper | null {
  if (!earnEnabled(a.env)) return null;
  if (!a.stack) throw new Error("LEAN_EARN=1 needs LEAN_STACK_MANIFEST (programs.earn_tranche, mint)");
  const id = deployedProgramId(a.stack, "earn_tranche");
  if (!id) { a.log?.("earn: the stack deploys no earn_tranche: the Earn job is off"); return null; }
  const mint = a.stack.mint ?? a.stack.singletons?.quoteMint;
  if (typeof mint !== "string") throw new Error("LEAN_EARN=1: the stack manifest names no quote mint (mint / singletons.quoteMint)");
  return new EarnKeeper({
    conn: a.conn, payer: a.payer, live: a.live, program: new PublicKey(id), quoteMint: new PublicKey(mint), ...(a.log ? { log: a.log } : {}), ...(a.now ? { now: a.now } : {}), ...(a.spendOk ? { spendOk: a.spendOk } : {}),
    pollMs: envInt(a.env, "LEAN_EARN_POLL_MS", 30_000, 5_000, 600_000), discoverMs: envInt(a.env, "LEAN_EARN_DISCOVER_MS", 600_000, 30_000, 86_400_000),
    maxAtaPerTick: envInt(a.env, "LEAN_EARN_MAX_ATA_PER_TICK", 4, 0, 64), maxSendsPerTick: envInt(a.env, "LEAN_EARN_MAX_SENDS_PER_TICK", 12, 1, 256),
    sendGapMs: envInt(a.env, "LEAN_EARN_SEND_GAP_MS", 1_500, 0, 60_000),
  });
}
