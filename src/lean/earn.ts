/**
 * lean/earn.ts — permissionless keeper job of Companions.EarnTranche: pay Earn users after an OUTSIDER settled a batch.
 *
 * Anybody can settle a launched batch with the vault's Op 9 and send the money to any quote account the tranche PDA owns. Tickets are paid from the pinned
 * `cashTok`; when some of the money is missing the claims go ahead with what is there after a while: 216,000 slots (a day) in the upgraded program, the vault's delay
 * plus the collect window in the one before it. Each tick, per tranche, ONLY when such a settle is visible
 * (cfg.extActive 1 or 2, or the receipt's queue is empty while cfg.pvQueued > 0):
 *   Sweep (op 10)        every PDA-owned quote account with money except `cashTok`, largest first
 *   CloseBatch (op 7)    only to reconcile when nothing was swept (all the money already in `cashTok`): on a settled batch it records the settle and returns
 *   ClaimSettled (op 9)  every launched open ticket, to the owner's associated token account (created idempotently, capped per tick), never with the
 *                        owner's early-claim minimum: the program says when a stranger may (1112 until then);
 *                        an owner whose associated account cannot take money (given to somebody else, frozen) is paid into a new account they own;
 *                        Materialize (op 11) first for a junior ticket of a partially launched group
 * Claims are HELD while a stray with MORE than `cashTok` has could not be swept and `cashTok` is short of what the vault owed: that one can be the batch's money. Every smaller stray is
 * somebody's gift and holds nothing; under 1/10,000 of the money it stays where it is.
 * Every transaction is simulated before it is sent; all of them are idempotent on chain (a second copy fails or moves nothing).
 *
 * What it spends. Strangers decide how many strays, tickets and tranches there are, and an owner may close an account that was made for them and keep its rent. So:
 *   - money first: the largest stray, in turn the most valuable and the oldest ticket (up to four claims in a transaction), and owners who have a usable token account before all who need one; no sweep once `cashTok` covers what is owed, and gifts only every ten minutes and with at most half of the sends; a batch worth less than LEAN_EARN_MIN_VALUE is left alone. Fees: at most 12 sends a tick, 0.17 SOL a day with the defaults
 *   - a token account is made only for a claim worth LEAN_EARN_MIN_VALUE_FOR_ACCOUNT, and at most so many per tick, per owner in 24 hours, and in any 24 hours, and a tranche gets at most half of what the others left of the day; a new one is used again for the owner's next ticket
 *   - every settled tranche has its own share of the sends and simulations of a tick, and the one served longest ago comes first;
 *     what one does not need goes to the others in the same tick, and a tranche known to hold nothing worth a fee takes no share
 *   - what is refused, in its simulation or at the send, is tried again later and later (up to 30 minutes), with all tickets of that owner, so it cannot take the place of the rest
 *   - nothing at all is sent while the payer has less than LEAN_EARN_MIN_SOL, or its balance cannot be read: the same payer pays for the market cranks
 * What it leaves (too small, over the limits) its owner can collect, and whoever starts the tranche's next batch in the app pays it out.
 *
 * Off unless LEAN_EARN is 1, on, true or yes. Low priority: one request at a time, a pause between sends, a long poll.
 *   LEAN_EARN_POLL_MS (30000)  LEAN_EARN_DISCOVER_MS (600000)  LEAN_EARN_MAX_ATA_PER_TICK (4)  LEAN_EARN_MAX_SENDS_PER_TICK (12)  LEAN_EARN_SEND_GAP_MS (1500)
 *   LEAN_EARN_MIN_SOL (0.5)  LEAN_EARN_MAX_ACCOUNTS_PER_DAY (40, about 0.08 SOL)  in atoms of the quote mint: LEAN_EARN_MIN_VALUE (10000 = $0.01)  LEAN_EARN_MIN_VALUE_FOR_ACCOUNT (1000000 = $1)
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
  /** a live job sends nothing while the payer has less (lamports), or its balance cannot be read */
  minBalance?: number;
  /** atoms of the quote mint: a batch with less than `minValue` is left alone; a token account is made only for a claim of `minForAccount` */
  minValue?: bigint; minForAccount?: bigint;
  /** token accounts made in 24 hours, in all and for one owner (a junior ticket can need two) */
  maxAccountsPerDay?: number; maxAccountsPerOwnerDay?: number;
}

export interface EarnStats {
  ticks: number; tickErrors: number; consecutiveErrors: number;
  /** tranches with an outside-settled batch at the last tick */
  settled: number;
  reconciles: number; sweeps: number; claims: number; atasCreated: number; failed: number; lastOkMs: number | null;
  /** claims left to their owners at the last tick: they need a token account and are worth less than it takes to make one */
  left: number;
  /** settled tranches with nothing worth a fee in them: their tickets stay open for their owners */
  worthless: number;
}

interface Tranche { cfg: PublicKey; receipt: PublicKey; cashTok: PublicKey }
/** the token program's error for a frozen account */
const TOKEN_FROZEN = 17;
/** tickets of one tranche whose token accounts are read in a tick (5 requests) */
const MAX_READ = 500;
/** how long a ticket whose owner needs a token account is looked at last: longer than it takes to read any number a stranger can afford */
const NEEDS_MS = 3_600_000;
/** claims in one transaction (it fits 1232 bytes and the compute limit) */
const CLAIMS_PER_TX = 4;
/** small stray accounts of a tranche are swept this often */
const GIFTS_EVERY_MS = 600_000, MAX_STRAYS = 100;
const DAY_MS = 86_400_000, RETRY_MAX_MS = 1_800_000, CRUMB = 10_000n;
const least = (a: bigint, b: bigint) => (a < b ? a : b);
/** what a tranche's idle time holds for: the state of its batch and the money in its cash account */
const idleKey = (x: { cfg: PublicKey; c: TrancheCfg; cash: bigint }) => [x.cfg.toBase58(), x.c.extActive, x.c.extCap, x.c.extCash, x.c.pvQueued, x.cash].join(":");
type Sent = { state: "sent" | "dry" | "capped" } | { state: "refused"; err: string };

/** a refusal at the send or on the chain, after a simulation that passed (an account changed hands in between): with its instruction number, like a refused simulation */
const sendErr = (e: unknown): string => {
  const t = errText(e), m = /Processing Instruction (\d+): custom program error: 0x([0-9a-f]+)/i.exec(t), j = /"InstructionError":\[(\d+),\{"Custom":(\d+)\}\]/.exec(t);
  return errLabel(e).slice(0, 160) + (j ? ` {${j[0]}}` : m ? ` {"InstructionError":[${m[1]},{"Custom":${parseInt(m[2], 16)}}]}` : "");
};

/** what a token account holds; an account that is none holds nothing */
const held = (a: AccountInfo<Buffer> | null | undefined) => (a?.owner.equals(TOKEN_PROGRAM_ID) && a.data.length === 165 ? u64(Buffer.from(a.data), 64) : 0n);
const chunks = <T>(a: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const u64 = (b: Buffer, o: number) => b.readBigUInt64LE(o);
/** a token account of `owner` that can receive `mint` */
const usable = (d: Buffer, mint: PublicKey, owner: PublicKey) => d.length === 165 && mint.equals(new PublicKey(d.subarray(0, 32))) && owner.equals(new PublicKey(d.subarray(32, 64))) && d[108] === 1;

export class EarnKeeper {
  readonly stats: EarnStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, settled: 0, reconciles: 0, sweeps: 0, claims: 0, atasCreated: 0, failed: 0, lastOkMs: null, left: 0, worthless: 0 };
  /** `<cfg>:<what>` -> text; reported as health code 1 */
  readonly alarms = new Map<string, string>();
  private readonly o: EarnOptions;
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private known: Tranche[] | null = null;
  private scannedMs = 0;
  private turn = 0;
  /** tranche -> the turn it was last served in */
  private readonly served = new Map<string, number>();
  /** ticket or stray account -> when to look at it again, and how often it was refused */
  private readonly later = new Map<string, { at: number; refused: number }>();
  /** ticket -> until when it counts as one whose owner needs a token account */
  private readonly needs = new Map<string, number>();
  /** `<owner>:<mint>` -> associated account: finding one takes a while */
  private readonly atas = new Map<string, PublicKey>();
  /** token accounts made in the last 24 hours */
  private day: { at: number; n: number; owner: string; cfg: string }[] = [];
  /** settled tranche -> until when it is not looked at, because nothing in it is worth a fee (its state is part of the key: a change is seen at once) */
  private readonly idle = new Map<string, number>();
  /** tranche -> the turn its last token account was made in */
  private readonly gave = new Map<string, number>();
  /** tranche -> when small stray accounts may be swept again */
  private readonly giftsAt = new Map<string, number>();
  /** `<owner>:<mint>` -> the account made for an owner whose associated one cannot take money */
  private readonly made = new Map<string, PublicKey>();
  private nonce = 0;
  private sendsLeft = 0;
  /** simulations left in this tick, for all tranches together */
  private simsLeft = 0;
  /** what the tranche being served may still use in this tick */
  private share = { cfg: "", sends: 0, sims: 0, atas: 0 };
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
        try { const c = parseCfg(Buffer.from(r.account.data)); return c.quoteMint.equals(this.o.quoteMint) ? [{ cfg: r.pubkey, receipt: c.pvReceipt, cashTok: c.cashTok }] : []; } catch { return []; }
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

  /** refused: tried again later and later */
  private retryLater(id: string, t: number): void {
    const n = (this.later.get(id)?.refused ?? 0) + 1;
    this.later.set(id, { at: t + Math.min((this.o.pollMs ?? 30_000) * 2 ** n, RETRY_MAX_MS), refused: n });
  }

  /** may `n` token accounts be made for this owner now? */
  private room(owner: PublicKey, n: number): boolean {
    const t = this.now(), sum = (of: (x: { owner: string; cfg: string }) => boolean) => this.day.reduce((a, x) => a + (of(x) ? x.n : 0), 0);
    this.day = this.day.filter((x) => t - x.at < DAY_MS);
    // a tranche gets at most half of what the others left of the day: there is always something for the next one
    const max = this.o.maxAccountsPerDay ?? 40, mine = sum((x) => x.cfg === this.share.cfg), others = sum((x) => x.cfg !== this.share.cfg);
    return n <= this.atasLeft && n <= this.share.atas && mine + n <= Math.ceil((max - others) / 2) && sum((x) => x.owner === owner.toBase58()) + n <= (this.o.maxAccountsPerOwnerDay ?? 4);
  }

  /** simulate, then (live) sign and send; counts against the caps, `made` = token accounts it makes. Never throws: a failed transaction must not stop the others. */
  private async send(label: string, ixs: TransactionInstruction[], made?: { owner: PublicKey; n: number }, signers: Keypair[] = []): Promise<Sent> {
    if (this.sendsLeft <= 0 || this.simsLeft <= 0 || this.share.sends <= 0 || this.share.sims <= 0) return { state: "capped" };
    this.share.sims--; this.simsLeft--;
    const cu = (this.o.cuLimit ?? 600_000) - (this.nonce = (this.nonce + 1) % 1000);
    try {
      const sim = await simulateIxs(this.o.conn, this.o.payer, ixs, cu);
      if (sim.err) return { state: "refused", err: sim.err };
      this.sendsLeft--; this.share.sends--; // before the send: an unconfirmed one may still land and spend
      if (made?.n) { const cfg = this.share.cfg; this.atasLeft -= made.n; this.share.atas -= made.n; this.gave.set(cfg, this.turn); this.day.push({ at: this.now(), n: made.n, owner: made.owner.toBase58(), cfg }); }
      if (!this.o.live) { this.log(`DRY would earn ${label} (simulation OK)`); return { state: "dry" }; }
      if (this.sentThisTick++ > 0) await new Promise<void>((r) => setTimeout(r, this.o.sendGapMs ?? 1_500));
      const sig = await sendIxs(this.o.conn, this.o.payer, ixs, cu, signers);
      this.log(`EARN ${label} | ${sig}`);
      return { state: "sent" };
    } catch (e) { return { state: "refused", err: sendErr(e) }; }
  }

  /** a batch that somebody settled at the vault: null = there is none. `parseCfg` errors count as a failure of this tranche only. */
  private settledCfg(info: AccountInfo<Buffer> | null, receipt: AccountInfo<Buffer> | null): TrancheCfg | null {
    if (!info || !info.owner.equals(this.o.program)) return null;
    const c = parseCfg(Buffer.from(info.data));
    // settled but not yet recorded by the program: PV's queue is gone while the cfg still expects it
    const unrecorded = c.extActive === 0n && c.pvQueued > 0n && !!receipt && receipt.owner.equals(c.pvProgram) && receipt.data.length === PV_RECEIPT_SIZE
      && parsePvReceipt(Buffer.from(receipt.data)).pendingWithdrawShares === 0n;
    return c.extActive !== 0n || unrecorded ? c : null;
  }

  /** The tranche's token accounts, never as they were before the tranche itself was read (`slot`): a node that is behind does not show the batch's money yet,
   *  and "there is no money" would close tickets for nothing or leave the batch alone. */
  private async list(pda: PublicKey, mint: PublicKey, slot: number) {
    for (let i = 1; ; i++) {
      let behind = "";
      try {
        const r = await this.o.conn.getTokenAccountsByOwner(pda, { mint }, { commitment: "confirmed", minContextSlot: slot });
        if (r.context.slot >= slot) return r.value;
        behind = `slot ${r.context.slot}`;
      } catch (e) { if (!/minimum context slot|-32016/i.test(errText(e)) && (e as { code?: unknown })?.code !== -32016) throw e; behind = "older"; }
      if (i >= 3) throw new Error(`the list of accounts is of ${behind}, the tranche of slot ${slot}`);
      await new Promise<void>((ok) => setTimeout(ok, this.o.sendGapMs ?? 1_500));
    }
  }

  /** sweep the stray accounts, record the settle; the money in `cashTok` after it, or null = do not claim now */
  private async collect(cfg: PublicKey, c: TrancheCfg, pda: PublicKey, cash: bigint, slot: number): Promise<bigint | null> {
    // extCash is what THIS batch has received only once its settle is recorded; before that it is left over from the batch before
    const owed = c.extActive === 0n ? c.exitCapExp : c.extCap, had = cash;
    let got = c.extActive === 0n ? 0n : c.extCash;
    const have = () => (got > cash ? got : cash); // all the batch has received: cashTok is short of it once claims are paid
    // the list can be made long by strangers: read only when something is missing
    const rows = have() >= owed ? [] : await this.list(pda, c.quoteMint, slot);
    const strays: { key: PublicKey; amount: bigint }[] = [];
    for (const r of rows) {
      const d = Buffer.from(r.account.data);
      if (d.length !== 165) continue;
      const amount = u64(d, 64);
      if (r.pubkey.equals(c.cashTok)) cash = amount;
      else if (amount > 0n) strays.push({ key: r.pubkey, amount });
    }
    const there = least(owed, strays.reduce((n, x) => n + x.amount, cash));
    const min = this.o.minValue ?? 10_000n; // of the batch, not of its last tickets: what was begun is finished
    if (there < min && (there === 0n || got < min)) { this.clear(cfg, "held", "waiting", "claim", "ata", "reconcile"); this.idle.set(idleKey({ cfg, c, cash: had }), this.now() + GIFTS_EVERY_MS); this.stats.worthless++; return null; } // nothing worth a fee
    strays.sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0)); strays.length = Math.min(strays.length, MAX_STRAYS);
    // The vault pays a batch into ONE account. Only a stray with MORE than the batch has received can be that money, and only it holds the claims; every other one is
    // somebody's gift. To hold them a stranger must give more than is there already, and more again each time: a Sweep brings it to the owners.
    let recorded = c.extActive !== 0n, away = 0n; // away: the largest stray that did not come in
    const half = Math.floor(this.share.sends / 2), halfSims = Math.floor(this.share.sims / 2), id = cfg.toBase58(), t0 = this.now(), giftsToo = (this.giftsAt.get(id) ?? 0) <= t0;
    for (const s of strays) {
      if (have() >= owed) break; // everybody gets what they are owed; more than that is shared out only if it is in cashTok already
      // Any Sweep can record the settle, and past the time limit it makes the batch final with what is there; after that the money cannot come in. So while the
      // batch's money is out, no other stray comes in, unless it alone brings all that is owed.
      if (away > have() && have() + s.amount < owed) break;
      if (s.amount <= have()) { // a gift: never one the claims wait for, never the sends they need, and not for ever when somebody refills them
        if (s.amount * CRUMB < there || !giftsToo || this.share.sends <= half || this.share.sims <= halfSims) break;
        this.giftsAt.set(id, t0 + GIFTS_EVERY_MS);
      }
      // with the amount: an account that was emptied and filled again is another one, and is tried at once
      const sid = `${s.key.toBase58()}:${s.amount}`, w = this.later.get(sid);
      if (w && w.at > t0) { if (s.amount > away) away = s.amount; continue; }
      const money = s.amount > have(), go = () => this.send(`sweep ${s.amount} from ${s.key.toBase58()} (tranche ${id})`,
        [sweep(this.o.program, { cfg, receipt: c.pvReceipt, srcTok: s.key, cashTok: c.cashTok, pda, quoteMint: c.quoteMint })]);
      // no word from the program (a request that failed): what can be the batch's money is tried again at once, then in the next ticks
      let r = await go(); const lost = () => money && r.state === "refused" && customCode(r.err) === null;
      if (lost()) r = await go();
      if (r.state === "sent") { this.stats.sweeps++; this.later.delete(sid); recorded = true; cash += s.amount; got += s.amount; continue; }
      if (s.amount > away) away = s.amount;
      if (r.state !== "refused") continue;
      // 1113 notExt: a program that refuses a Sweep once the batch is final. No stray of this batch can come in now, so no more tries. If the batch's money itself
      // is out there, a claim now would close its ticket for next to nothing; the program after this one can still sweep it.
      if (customCode(r.err) === TERR.notExt) {
        // not more than the batch has received already: a gift, which holds nothing
        if (away <= have()) { away = 0n; break; }
        this.alarm(cfg, "held", `claims held, Upgrade Earn: the batch is final with ${cash} in cashTok, but ${away} is in ${s.key.toBase58()}, which this program cannot sweep any more`); return null;
      }
      const n = w?.refused ?? 0;
      if (lost() && n < 3) this.later.set(sid, { at: t0, refused: n + 1 }); else this.retryLater(sid, t0);
      this.stats.failed++; this.log(`WARNING earn ${id}: sweep of ${s.key.toBase58()} failed: ${r.err.slice(0, 160)}`);
    }
    // Recording starts the time after which a claim closes its ticket whatever is there. Not while the batch's money is out: unrecorded, every claim is refused (1113).
    const out = away > have() && have() < owed;
    if (!recorded && !out) {
      const r = await this.send(`record the settle (tranche ${cfg.toBase58()})`,
        [closeBatch(this.o.program, { cfg, pvProgram: c.pvProgram, vault: c.pvVault, receipt: c.pvReceipt, pda, vaultPfl: c.pvPortfolio })]);
      if (r.state === "sent") { this.stats.reconciles++; recorded = true; }
      else if (r.state === "refused") { this.stats.failed++; this.alarm(cfg, "reconcile", `the settle cannot be recorded: ${r.err.slice(0, 160)}`); }
    }
    if (recorded) this.clear(cfg, "reconcile");
    if (out) { this.alarm(cfg, "held", `claims held: a stray account with ${away} is not swept and cashTok has ${cash} of ${owed}`); return null; }
    this.clear(cfg, "held");
    return recorded ? cash : null;
  }

  private ata(owner: PublicKey, mint: PublicKey): PublicKey {
    const k = `${owner.toBase58()}:${mint.toBase58()}`; let a = this.atas.get(k);
    if (!a) { if (this.atas.size >= 20_000) this.atas.clear(); a = getAssociatedTokenAddressSync(mint, owner, true); this.atas.set(k, a); }
    return a;
  }

  /** what a launched ticket is paid of `money` (the program divides by the vault shares; the last one takes the rest) */
  private worth(c: TrancheCfg, t: Ticket, money: bigint): bigint {
    const g = t.cls === Class.junior ? c.grpJ : c.grpS, pv = t.state === 1 ? t.pvShares : g.sh > 0n ? (t.shares * g.pv) / g.sh : 0n, all = c.extActive === 0n ? c.pvQueued : c.extSharesRem;
    return all > 0n ? (pv * money) / all : 0n;
  }

  private async claim(cfg: PublicKey, c: TrancheCfg, pda: PublicKey, cash: bigint): Promise<void> {
    const rows = await this.o.conn.getProgramAccounts(this.o.program, { commitment: "confirmed", filters: [{ dataSize: TICKET_SIZE }, { memcmp: { offset: 8, bytes: cfg.toBase58() } }] });
    const money = least(cash, c.extActive === 0n ? c.exitCapExp : c.extCap), t0 = this.now(), minAcc = this.o.minForAccount ?? 1_000_000n;
    let bad = 0, deferred = 0, left = 0;
    const tickets: { key: PublicKey; id: string; t: Ticket; worth: bigint }[] = [];
    for (const r of rows) {
      const t = parseTicket(Buffer.from(r.account.data)), id = r.pubkey.toBase58();
      if (!t || !t.cfg.equals(cfg) || !isLaunched(c, t)) continue;
      const w = this.later.get(id);
      if (w && w.at > t0) { bad++; continue; }
      tickets.push({ key: r.pubkey, id, t, worth: this.worth(c, t, money) });
    }
    // Who can be paid as they are goes before who needs a token account first, however many of those there are: accounts are limited, payments into one that is
    // there are not. What is known to need one is looked at last, so that a tick that cannot read them all gets to the others.
    const known = (id: string) => (this.needs.get(id) ?? 0) > t0, late = (id: string) => (known(id) ? 2 : this.later.has(id) ? 1 : 0); // refused before: after the rest
    // In turn the most valuable one and the oldest one: a stranger's many larger tickets do not come before every smaller one that was there first.
    type T = typeof tickets[number];
    const older = (a: T, b: T) => (a.t.ticketNo < b.t.ticketNo ? -1 : 1), byAge = [...tickets].sort((a, b) => late(a.id) - late(b.id) || older(a, b));
    tickets.sort((a, b) => late(a.id) - late(b.id) || (a.worth > b.worth ? -1 : a.worth < b.worth ? 1 : older(a, b)));
    const order = [...new Set(tickets.flatMap((x, i) => [x, byAge[i]]))];
    const plan: (typeof tickets[number] & { dest: PublicKey; back: PublicKey | null })[] = [];
    for (const x of order.slice(0, MAX_READ)) {
      if (plan.length % 50 === 49) await new Promise((ok) => setImmediate(ok)); // the market cranks run in this process too
      // a partially launched junior ticket: the rest of its escrow is minted back by Materialize before the claim
      const back = x.t.cls === Class.junior && x.t.state === 0 && c.grpJFill < c.grpJ.sh;
      plan.push({ ...x, dest: this.ata(x.t.owner, c.quoteMint), back: back ? this.ata(x.t.owner, c.juniorMint) : null });
    }
    // the accounts to pay into. have: usable as it is; blocked: a token account that is not its owner's any more, or frozen (whoever owns it can do that, and it
    // must not leave the batch unpaid: the next batch cannot launch before every ticket is). Only a token account counts: anybody can send lamports to the
    // address first, and the idempotent create still works then.
    const have = new Set<string>(), blocked = new Set<string>(), slot = (o: PublicKey, mint: PublicKey) => `${o.toBase58()}:${mint.toBase58()}`;
    const want = plan.flatMap((p) => [[p.dest, c.quoteMint] as const, ...(p.back ? [[p.back, c.juniorMint] as const] : [])].flatMap(([a, mint]) => {
      const m = this.made.get(slot(p.t.owner, mint)); return [a, ...(m ? [m] : [])].map((x) => ({ a: x, mint, o: p.t.owner }));
    }));
    for (const part of chunks(want, 100))
      (await this.o.conn.getMultipleAccountsInfo(part.map((x) => x.a), "confirmed")).forEach((a, i) => {
        if (a?.owner.equals(TOKEN_PROGRAM_ID)) (usable(Buffer.from(a.data), part[i].mint, part[i].o) ? have : blocked).add(part[i].a.toBase58());
      });
    const ready = (p: typeof plan[number]) => ([[p.dest, c.quoteMint], [p.back, c.juniorMint]] as const).every(([a, mint]) => !a || have.has(a.toBase58()) || have.has(this.made.get(slot(p.t.owner, mint))?.toBase58() ?? ""));
    for (const p of plan) if (!ready(p)) this.needs.set(p.id, t0 + NEEDS_MS);
    for (const x of order.slice(MAX_READ)) if (known(x.id)) { if (x.worth < minAcc) left++; else deferred++; }
    const notFinal = () => this.alarm(cfg, "waiting", "settled batch: waiting for its cash (claims open when enough is in cashTok, or after a day or a week)");
    const pay = (p: typeof plan[number], destTok: PublicKey) => claimSettled(this.o.program, { cfg, ticket: p.key, ownerWallet: p.t.owner, destTok, cashTok: c.cashTok, pda, quoteMint: c.quoteMint });
    const failed = (id: string, err: string) => { if (!late1.has(id)) { late1.add(id); this.retryLater(id, t0); } bad++; this.stats.failed++; this.log(`WARNING earn ${cfg.toBase58()}: claim of ${id} failed: ${err.slice(0, 160)}`); };
    const lost = (err: string) => [TERR.badDestination, TOKEN_FROZEN].includes(customCode(err) as never); // the account cannot take the money any more
    // Several plain claims in one transaction. When it is refused, the one that is to blame is left out and the rest goes again.
    const groups = new Map<string, typeof plan>(), done = new Set<string>();
    for (const g of chunks(plan.filter((p) => ready(p) && !p.back && !this.later.has(p.id)), CLAIMS_PER_TX)) if (g.length > 1) groups.set(g[0].id, g);
    // Every refused try puts a ticket behind the others for the next ticks: otherwise an owner who gives accounts away after they were read, and takes them back
    // before the next read, is first in line in every tick and uses up all the tries.
    const payable = (x: typeof plan[number]) => [x.dest, this.made.get(slot(x.t.owner, c.quoteMint))].find((a) => a && have.has(a.toBase58()));
    const late1 = new Set<string>(), behind = (o: PublicKey) => { for (const x of plan) if (x.t.owner.equals(o) && !late1.has(x.id)) { late1.add(x.id); this.retryLater(x.id, t0); } }; // all tickets of that owner, for one try
    // a claim that was refused by itself: whatever the reason, the owner's other tickets are not tried again in this tick
    const out = new Set<string>(), isOut = (x: typeof plan[number]) => out.has(x.t.owner.toBase58());
    pay: for (const p of [...plan.filter(ready), ...plan.filter((x) => !ready(x))]) {
      for (let g = groups.get(p.id) ?? []; ;) {
        g = g.filter((x) => payable(x) && !isOut(x) && !done.has(x.id)); if (!g.length) break; // the same owner lost the account or was refused with another ticket in this tick
        const to = g.map((x) => payable(x)!);
        const r = await this.send(`claim ${g.length} tickets: ${g.map((x) => x.id).join(" ")} (tranche ${cfg.toBase58()})`, g.map((x, i) => pay(x, to[i])));
        if (r.state === "capped") break pay;
        if (r.state !== "refused") { if (r.state === "sent") this.stats.claims += g.length; for (const x of g) done.add(x.id); break; }
        if (customCode(r.err) === TERR.extNotFinal) { notFinal(); return; }
        const n = Number(/"InstructionError":\[(\d+),/.exec(r.err)?.[1] ?? 0) - 1, x = g[n]; // the first instruction sets the compute limit
        if (!x || customCode(r.err) === null) break; // no claim to blame: each one alone
        if (lost(r.err)) { behind(x.t.owner); have.delete(to[n].toBase58()); blocked.add(to[n].toBase58()); } else { done.add(x.id); failed(x.id, r.err); }
        g = g.filter((y) => y !== x);
      }
      if (done.has(p.id) || isOut(p)) continue;
      let r: Sent = { state: "capped" }, over = false, gone = false;
      // twice: an owner can give the account away after it was read. Then the claim is refused, and goes into a new account at once.
      for (let again = 0; again < 2; again++) {
        const signers: Keypair[] = [], ixs: TransactionInstruction[] = [], used: string[] = [], fresh: [string, PublicKey][] = [], atas: string[] = [];
        const at = async (a: PublicKey | null, mint: PublicKey): Promise<PublicKey | null> => {
          if (!a) return null;
          const m = this.made.get(slot(p.t.owner, mint)), ok = [a, ...(m ? [m] : [])].find((x) => have.has(x.toBase58()));
          if (ok) { used.push(ok.toBase58()); return ok; }
          if (!blocked.has(a.toBase58())) { atas.push(a.toBase58()); ixs.push(createAssociatedTokenAccountIdempotentInstruction(this.o.payer.publicKey, a, p.t.owner, mint)); return a; }
          const k = Keypair.generate(); signers.push(k); fresh.push([slot(p.t.owner, mint), k.publicKey]);
          this.tokRent ??= await this.o.conn.getMinimumBalanceForRentExemption(165);
          ixs.push(SystemProgram.createAccount({ fromPubkey: this.o.payer.publicKey, newAccountPubkey: k.publicKey, lamports: this.tokRent, space: 165, programId: TOKEN_PROGRAM_ID }),
            createInitializeAccount3Instruction(k.publicKey, mint, p.t.owner));
          return k.publicKey;
        };
        const dest = await at(p.dest, c.quoteMint), back = await at(p.back, c.juniorMint), n = fresh.length + atas.length;
        over = n > 0 && (p.worth < minAcc || !this.room(p.t.owner, n));
        if (over) break;
        if (back) ixs.push(materialize(this.o.program, { cfg, ticket: p.key, ownerWallet: p.t.owner, back: { juniorMint: c.juniorMint, ownerShareTok: back, pda } }));
        ixs.push(pay(p, dest!));
        r = await this.send(`claim ticket ${p.id} for ${p.t.owner.toBase58()} (tranche ${cfg.toBase58()})`, ixs, { owner: p.t.owner, n }, signers);
        if (r.state === "sent") { this.stats.claims++; this.stats.atasCreated += n; for (const [k, a] of fresh) { this.made.set(k, a); have.add(a.toBase58()); } for (const a of atas) have.add(a); }
        if (r.state !== "refused" || !used.length || !lost(r.err)) break;
        for (const a of used) { have.delete(a); blocked.add(a); }
        gone = true;
      }
      if (gone && (over || r.state === "capped")) behind(p.t.owner);
      if (over) {
        if (p.worth < minAcc) left++; else deferred++;
        continue;
      }
      if (r.state === "capped") break;
      if (r.state !== "refused") { this.later.delete(p.id); continue; }
      // not final yet: that holds for every ticket of the batch
      if (customCode(r.err) === TERR.extNotFinal) { notFinal(); return; }
      out.add(p.t.owner.toBase58()); behind(p.t.owner); bad++; this.stats.failed++; this.log(`WARNING earn ${cfg.toBase58()}: claim of ${p.id} failed: ${r.err.slice(0, 160)}`);
    }
    this.stats.left += left;
    this.clear(cfg, "waiting", "claim", "ata");
    if (bad) this.alarm(cfg, "claim", `${bad} claim(s) fail (see WARNING lines)`);
    if (deferred) this.alarm(cfg, "ata", `${deferred} claim(s) wait for a token account (limits per tick, owner and day)`);
  }

  async tick(): Promise<void> {
    const list = await this.tranches(), max = this.o.maxSendsPerTick ?? 12;
    this.sendsLeft = max; this.simsLeft = 3 * max; this.atasLeft = this.o.maxAtaPerTick ?? 4; this.sentThisTick = 0; this.turn++;
    const infos: (AccountInfo<Buffer> | null)[] = [], slots: number[] = []; // slots: of the read of tranche i
    for (const part of chunks(list.flatMap((t) => [t.cfg, t.receipt, t.cashTok]), 99)) { // 99: the three accounts of a tranche come from one read
      const r = await this.o.conn.getMultipleAccountsInfoAndContext(part, "confirmed"); infos.push(...r.value); for (let i = 0; i < part.length; i += 3) slots.push(r.context.slot);
    }
    let bad = 0;
    const fail = (cfg: PublicKey, e: unknown) => { bad++; this.stats.failed++; this.alarm(cfg, "tick", errLabel(e).slice(0, 200)); };
    const open: { cfg: PublicKey; c: TrancheCfg; cash: bigint; slot: number }[] = [];
    list.forEach(({ cfg }, i) => {
      const tok = infos[3 * i + 2], cash = held(tok);
      try { const c = this.settledCfg(infos[3 * i], infos[3 * i + 1]); if (c) open.push({ cfg, c, cash, slot: slots[i]! }); else this.clear(cfg, "held", "waiting", "claim", "ata", "reconcile", "tick"); } catch (e) { fail(cfg, e); }
    });
    this.stats.settled = open.length + bad; this.stats.left = 0;
    // tranches known to hold nothing worth a fee take no share from the others
    for (const [k, until] of this.idle) if (until <= this.now()) this.idle.delete(k);
    const all = open.splice(0); for (const x of all) if (!this.idle.has(idleKey(x))) open.push(x);
    this.stats.worthless = all.length - open.length;
    for (const [k, w] of this.later) if (this.now() - w.at > DAY_MS) this.later.delete(k);
    for (const [k, until] of this.needs) if (until < this.now()) this.needs.delete(k);
    if (!all.length) this.clear(this.o.payer.publicKey, "payer");
    if (open.length && await this.funded()) {
      // each its own share, the one served longest ago first: many small tranches must not keep the others waiting
      const last = (x: { cfg: PublicKey }) => this.served.get(x.cfg.toBase58()) ?? 0;
      const acc = Math.max(2, Math.floor(this.atasLeft / open.length)), gave = (x: { cfg: PublicKey }) => this.gave.get(x.cfg.toBase58()) ?? 0; // two: a junior claim can need both
      open.sort((a, b) => last(a) - last(b) || gave(a) - gave(b));
      const serve = async (x: typeof open[number], sends: number) => {
        const { cfg, c } = x; this.share = { cfg: cfg.toBase58(), sends, sims: 3 * sends, atas: acc }; this.served.set(cfg.toBase58(), this.turn);
        try {
          const pda = deriveTranchePda(this.o.program, cfg)[0], cash = await this.collect(cfg, c, pda, x.cash, x.slot);
          if (cash !== null) await this.claim(cfg, c, pda, cash);
          this.clear(cfg, "tick");
        } catch (e) { fail(cfg, e); return false; }
        return this.share.sends <= 0 || this.share.sims <= 0; // it could do more
      };
      const more: typeof open = [], some = () => this.sendsLeft > 0 && this.simsLeft > 0;
      for (const x of open) if (some() && await serve(x, Math.max(2, Math.floor(max / open.length)))) more.push(x);
      // what the others did not need: to those that could do more, one more turn each, on what is there now
      for (const [i, x] of more.entries()) if (some()) {
        try {
          const { context, value: [cfg, receipt, tok] } = await this.o.conn.getMultipleAccountsInfoAndContext([x.cfg, x.c.pvReceipt, x.c.cashTok], "confirmed"), c = this.settledCfg(cfg, receipt);
          if (c) await serve({ cfg: x.cfg, c, cash: held(tok), slot: context.slot }, Math.max(2, Math.floor(this.sendsLeft / (more.length - i))));
        } catch (e) { fail(x.cfg, e); }
      }
    }
    if (bad) throw new Error(`${bad} tranche(s) failed this tick`);
    this.stats.lastOkMs = this.now();
  }

  /** the payer also pays for the market cranks: the job stops well before it is empty */
  private async funded(): Promise<boolean> {
    if (!this.o.live) return true; // a dry run spends nothing
    const min = this.o.minBalance ?? 500_000_000, key = this.o.payer.publicKey;
    let has: number | null = null, why = "";
    try { has = await this.o.conn.getBalance(key, "confirmed"); } catch (e) { why = errText(e).slice(0, 80); }
    if (has !== null && has >= min) { this.clear(key, "payer"); return true; }
    this.alarm(key, "payer", has === null ? `payer balance unknown, nothing is sent: ${why}` : `the payer has ${(has / 1e9).toFixed(3)} SOL, nothing is sent below ${(min / 1e9).toFixed(3)} (LEAN_EARN_MIN_SOL)`);
    return false;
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
export function earnFromEnv(a: { env: Env; stack: any; conn: Connection; payer: Keypair; live: boolean; log?: (l: string) => void; now?: () => number }): EarnKeeper | null {
  if (!earnEnabled(a.env)) return null;
  if (!a.stack) throw new Error("LEAN_EARN=1 needs LEAN_STACK_MANIFEST (programs.earn_tranche, mint)");
  const id = deployedProgramId(a.stack, "earn_tranche");
  if (!id) { a.log?.("earn: the stack deploys no earn_tranche: the Earn job is off"); return null; }
  const mint = a.stack.mint ?? a.stack.singletons?.quoteMint;
  if (typeof mint !== "string") throw new Error("LEAN_EARN=1: the stack manifest names no quote mint (mint / singletons.quoteMint)");
  const raw = (a.env.LEAN_EARN_MIN_SOL ?? "").trim(), sol = raw === "" ? 0.5 : Number(raw);
  if (!Number.isFinite(sol) || sol < 0.05 || sol > 1_000) throw new Error(`LEAN_EARN_MIN_SOL must be a number of SOL in [0.05, 1000], got "${raw}"`);
  return new EarnKeeper({
    conn: a.conn, payer: a.payer, live: a.live, program: new PublicKey(id), quoteMint: new PublicKey(mint), ...(a.log ? { log: a.log } : {}), ...(a.now ? { now: a.now } : {}),
    pollMs: envInt(a.env, "LEAN_EARN_POLL_MS", 30_000, 5_000, 600_000), discoverMs: envInt(a.env, "LEAN_EARN_DISCOVER_MS", 600_000, 30_000, 86_400_000),
    maxAtaPerTick: envInt(a.env, "LEAN_EARN_MAX_ATA_PER_TICK", 4, 0, 64), maxSendsPerTick: envInt(a.env, "LEAN_EARN_MAX_SENDS_PER_TICK", 12, 1, 256),
    sendGapMs: envInt(a.env, "LEAN_EARN_SEND_GAP_MS", 1_500, 0, 60_000), maxAccountsPerDay: envInt(a.env, "LEAN_EARN_MAX_ACCOUNTS_PER_DAY", 40, 0, 10_000),
    minBalance: Math.round(sol * 1e9), minValue: BigInt(envInt(a.env, "LEAN_EARN_MIN_VALUE", 10_000, 0, 1_000_000_000)), minForAccount: BigInt(envInt(a.env, "LEAN_EARN_MIN_VALUE_FOR_ACCOUNT", 1_000_000, 0, 1_000_000_000_000)),
  });
}
