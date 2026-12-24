/**
 * The Earn job against an in-memory chain that runs the EarnTranche ops it sends (Sweep / CloseBatch / ClaimSettled / Materialize, the rules of
 * Companions/EarnTranche.lean the job depends on) on the bytes the vendored client parses. The real programs are tested in the harness
 * (addon_earn_e6_outside_settle.rs); this is about what the keeper reads and sends.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { TICKET_SIZE, TRANCHE_CFG_SIZE, deriveTranchePda, isLaunched, parseCfg, parseTicket } from "./vendor/companions/earn-tranche.ts";
import { MAGIC_PVREC, PV_RECEIPT_SIZE, PvRecOff } from "./vendor/percolator-cli/lean/percolator-vault.ts";
import { EarnKeeper, earnFromEnv, type EarnOptions } from "./earn.ts";
import { LeanKeeper } from "./keeper.ts";
import { pushTx, txDefaults, type SignedTx } from "./tx.js";
import { loadLeanConfig } from "./config.ts";

const key = () => Keypair.generate().publicKey;
const PROGRAM = key(), PV = key(), MINT = key();
const w64 = (b: Buffer, o: number, v: bigint) => b.writeBigUInt64LE(v, o);
const r64 = (b: Buffer, o: number) => b.readBigUInt64LE(o);
const O = { grpSeqS: 528, grpSeqJ: 536, grpJRemSh: 568, pvQueued: 608, exitCapExp: 616, extActive: 624, extOpen: 632, extSharesRem: 640, extCash: 648, extCap: 664, cashTok: 688, grpJFill: 728 } as const;

interface Acc { owner: PublicKey; data: Buffer }
interface Tr { cfg: PublicKey; receipt: PublicKey; cashTok: PublicKey; pda: PublicKey; juniorMint: PublicKey }

class Chain {
  accounts = new Map<string, Acc>();
  calls: string[] = [];
  sims: Transaction[] = [];
  sent: Transaction[] = [];
  /** the payer's lamports; null = the RPC does not answer */
  sol: number | null = 5_000_000_000;
  /** runs before a transaction lands */
  onSend: (() => void) | null = null;
  /** account (base58) -> custom error for any transaction that names it */
  refuse = new Map<string, number>();
  slot = 100;
  /** the program before the 23 Dec change: a Sweep of a final batch is 1113 */
  oldSweepRule = false;
  /** slots after the settle is recorded until the batch is final with whatever is there (creditCash); recordedAt: when that was */
  window = Infinity; recordedAt = 0;

  get(k: PublicKey) { return this.accounts.get(k.toBase58()); }
  set(k: PublicKey, owner: PublicKey, data: Buffer) { this.accounts.set(k.toBase58(), { owner, data }); }
  token(k: PublicKey, owner: PublicKey, amount: bigint, mint = MINT) {
    const d = Buffer.alloc(165); mint.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); w64(d, 64, amount); d[108] = 1;
    this.set(k, TOKEN_PROGRAM_ID, d); return k;
  }
  bal(k: PublicKey): bigint { const a = this.get(k); return a ? r64(a.data, 64) : 0n; }
  cfg(t: Tr) { return parseCfg(this.get(t.cfg)!.data); }
  patch(k: PublicKey, o: number, v: bigint) { w64(this.get(k)!.data, o, v); }

  tranche(o: { queued?: bigint; pending?: bigint; extActive?: bigint; owed?: bigint; cash?: bigint; mint?: PublicKey } = {}): Tr {
    const cfg = key(), receipt = key(), juniorMint = key(), cashTok = key(), [pda] = deriveTranchePda(PROGRAM, cfg);
    const d = Buffer.alloc(TRANCHE_CFG_SIZE); d.writeUInt32LE(0x4e525445, 0); d[4] = 6;
    (o.mint ?? MINT).toBuffer().copy(d, 72); PV.toBuffer().copy(d, 104); key().toBuffer().copy(d, 136); receipt.toBuffer().copy(d, 168); key().toBuffer().copy(d, 200);
    juniorMint.toBuffer().copy(d, 264); cashTok.toBuffer().copy(d, O.cashTok);
    w64(d, O.grpSeqS, 100n); w64(d, O.grpSeqJ, 100n); w64(d, O.grpJRemSh, 0n);
    w64(d, O.pvQueued, o.queued ?? 0n); w64(d, O.extActive, o.extActive ?? 0n);
    w64(d, o.extActive ? O.extCap : O.exitCapExp, o.owed ?? 0n);
    this.set(cfg, PROGRAM, d);
    const r = Buffer.alloc(PV_RECEIPT_SIZE); r.writeUInt32LE(MAGIC_PVREC, 0); w64(r, PvRecOff.pendingWithdrawShares, o.pending ?? 0n);
    this.set(receipt, PV, r);
    this.token(cashTok, pda, o.cash ?? 0n, o.mint ?? MINT);
    return { cfg, receipt, cashTok, pda, juniorMint };
  }

  /** an open ticket; `ata` = the owner already has the quote token account */
  ticket(t: Tr, o: { claim: bigint; ticketNo?: bigint; cls?: number; state?: number; owner?: PublicKey; ata?: boolean }) {
    const k = key(), owner = o.owner ?? key();
    const d = Buffer.alloc(TICKET_SIZE); d.writeUInt32LE(0x544b5445, 0); d[4] = o.cls ?? 0; d[5] = o.state ?? 1; t.cfg.toBuffer().copy(d, 8); owner.toBuffer().copy(d, 40);
    w64(d, 72, 1_000n); w64(d, 80, o.claim); w64(d, 104, o.claim); w64(d, 112, o.ticketNo ?? 1n);
    this.set(k, PROGRAM, d);
    const c = this.get(t.cfg)!.data; this.patch(t.cfg, O.extOpen, r64(c, O.extOpen) + 1n);
    const part = r64(c, O.extActive) ? O.extSharesRem : O.pvQueued;
    if (isLaunched(parseCfg(c), parseTicket(d)!)) this.patch(t.cfg, part, r64(c, part) + o.claim); // one vault share for each atom it is owed
    const dest = getAssociatedTokenAddressSync(MINT, owner, true);
    if (o.ata !== false) this.token(dest, owner, 0n);
    return { key: k, owner, dest };
  }

  // ---- the program
  private run(ixs: TransactionInstruction[]): { InstructionError: [number, { Custom: number }] } | null {
    for (const [i, ix] of ixs.entries()) {
      const fail = (c: number) => ({ InstructionError: [i, { Custom: c }] as [number, { Custom: number }] });
      for (const k of ix.keys) { const c = this.refuse.get(k.pubkey.toBase58()); if (c !== undefined) return fail(c); }
      const keys = ix.keys.map((k) => k.pubkey);
      if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) { if (!this.get(keys[1])?.owner.equals(TOKEN_PROGRAM_ID)) this.token(keys[1], keys[2], 0n, keys[3]); continue; }
      if (ix.programId.equals(SystemProgram.programId)) { if (this.get(keys[1])) return fail(0); this.set(keys[1], TOKEN_PROGRAM_ID, Buffer.alloc(165)); continue; } // createAccount
      if (ix.programId.equals(TOKEN_PROGRAM_ID)) { assert.equal(ix.data[0], 18); this.token(keys[0], new PublicKey(ix.data.subarray(1, 33)), 0n, keys[1]); continue; } // initializeAccount3
      if (!ix.programId.equals(PROGRAM)) continue; // compute budget
      const op = ix.data[0], cfg = keys[0], c = this.get(cfg)!.data;
      const ext = () => r64(c, O.extActive);
      const record = (receipt: PublicKey): boolean => {
        if (ext() !== 0n || r64(c, O.pvQueued) === 0n || r64(this.get(receipt)!.data, PvRecOff.pendingWithdrawShares) !== 0n) return false;
        this.recordedAt = this.slot; w64(c, O.extActive, 1n); w64(c, O.extCap, r64(c, O.exitCapExp)); w64(c, O.extSharesRem, r64(c, O.pvQueued)); w64(c, O.pvQueued, 0n); w64(c, O.exitCapExp, 0n); return true;
      };
      const settleFinal = (cashTok: PublicKey) => { if (ext() === 1n && (this.bal(cashTok) >= r64(c, O.extCap) || this.slot > this.recordedAt + this.window)) w64(c, O.extActive, 2n); };
      const move = (from: PublicKey, to: PublicKey, amt: bigint) => { this.patch(from, 64, this.bal(from) - amt); this.patch(to, 64, this.bal(to) + amt); };
      if (op === 10) {
        const [, receipt, src, cash] = keys;
        if (src.equals(cash)) return fail(109);
        record(receipt);
        if (ext() === 0n || (this.oldSweepRule && ext() !== 1n)) return fail(1113);
        move(src, cash, this.bal(src)); settleFinal(cash);
      } else if (op === 7) {
        if (!record(keys[3])) return fail(1019);
      } else if (op === 11) {
        const b = this.get(keys[4]); if (!b || !new PublicKey(b.data.subarray(32, 64)).equals(parseTicket(this.get(keys[1])!.data)!.owner)) return fail(1013);
        const d = this.get(keys[1])!.data; d[5] = 1; this.patch(keys[1], 120, 0n);
      } else if (op === 9) {
        const [, ticket, wallet, dest, cash] = keys;
        const t = this.get(ticket); if (!t) return fail(1011);
        const tk = parseTicket(t.data)!;
        if (!tk.owner.equals(wallet)) return fail(1011);
        const to = this.get(dest); if (!to || !new PublicKey(to.data.subarray(32, 64)).equals(tk.owner)) return fail(1013);
        if (to.data[108] !== 1) return fail(17); // frozen: the token program refuses the transfer
        if (ext() === 0n) return fail(1113);
        settleFinal(cash);
        if (ext() !== 2n) return fail(1112);
        if (tk.cls === 1 && tk.state === 0 && r64(c, O.grpJFill) < r64(c, O.grpJRemSh)) return fail(1111);
        const pay = tk.claim < this.bal(cash) ? tk.claim : this.bal(cash);
        move(cash, dest, pay);
        this.accounts.delete(ticket.toBase58());
        w64(c, O.extCap, r64(c, O.extCap) > tk.claim ? r64(c, O.extCap) - tk.claim : 0n);
        w64(c, O.extSharesRem, r64(c, O.extSharesRem) - tk.pvShares); w64(c, O.extOpen, r64(c, O.extOpen) - 1n);
        if (r64(c, O.extOpen) === 0n) w64(c, O.extActive, 0n);
      } else return fail(999);
    }
    return null;
  }
  private dry<T>(f: () => T): T {
    const before = new Map([...this.accounts].map(([k, a]) => [k, { owner: a.owner, data: Buffer.from(a.data) }]));
    try { return f(); } finally { this.accounts = before; }
  }

  // ---- the RPC surface the job uses
  private info(a: Acc) { return { owner: a.owner, data: Buffer.from(a.data), lamports: 1, executable: false }; }
  conn: any = {
    getProgramAccounts: async (p: PublicKey, o: any) => {
      this.calls.push("getProgramAccounts");
      return [...this.accounts].filter(([, a]) => a.owner.equals(p) && o.filters.every((f: any) => (f.dataSize !== undefined ? a.data.length === f.dataSize : a.data.subarray(f.memcmp.offset, f.memcmp.offset + 32).equals(Buffer.from(bs58.decode(f.memcmp.bytes))))))
        .map(([k, a]) => ({ pubkey: new PublicKey(k), account: this.info(a) }));
    },
    getMultipleAccountsInfo: async (ks: PublicKey[]) => { this.calls.push("getMultipleAccountsInfo"); return ks.map((k) => { const a = this.get(k); return a ? this.info(a) : null; }); },
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => ({ context: { slot: this.slot }, value: await this.conn.getMultipleAccountsInfo(ks) }),
    getTokenAccountsByOwner: async (owner: PublicKey, f: { mint: PublicKey }) => {
      this.calls.push("getTokenAccountsByOwner");
      return { context: { slot: this.slot }, value: [...this.accounts].filter(([, a]) => a.owner.equals(TOKEN_PROGRAM_ID) && a.data.subarray(0, 32).equals(f.mint.toBuffer()) && a.data.subarray(32, 64).equals(owner.toBuffer()))
        .map(([k, a]) => ({ pubkey: new PublicKey(k), account: this.info(a) })) };
    },
    getBalance: async () => { this.calls.push("getBalance"); if (this.sol === null) throw new Error("node is behind"); return this.sol; },
    getLatestBlockhash: async () => { this.calls.push("getLatestBlockhash"); return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }; },
    simulateTransaction: async (tx: Transaction) => { this.calls.push("simulateTransaction"); this.sims.push(tx); return { value: { err: this.dry(() => this.run(tx.instructions)), logs: [] } }; },
    sendRawTransaction: async (raw: Buffer) => { this.calls.push("sendRawTransaction"); const tx = Transaction.from(raw); this.onSend?.(); this.sent.push(tx); assert.equal(this.run(tx.instructions), null, "a sent transaction must succeed"); return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
    getMinimumBalanceForRentExemption: async (n: number) => { this.calls.push("getMinimumBalanceForRentExemption"); assert.equal(n, 165); return 2_039_280; },
    getEpochInfo: async () => ({ blockHeight: 1, absoluteSlot: 1 }),
  };
}

const payer = Keypair.generate();
function keeper(ch: Chain, o: Partial<EarnOptions> = {}) {
  const lines: string[] = [];
  const k = new EarnKeeper({ conn: ch.conn, payer, program: PROGRAM, quoteMint: MINT, live: true, sendGapMs: 0, minValue: 1n, minForAccount: 1n, log: (l) => lines.push(l), ...o });
  return { k, lines };
}
/** the earn ops of a transaction, ATA creations as "ata" */
const ops = (tx: Transaction) => tx.instructions.flatMap((i) => (i.programId.equals(PROGRAM) ? [String(i.data[0])] : i.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) ? ["ata"] : [])).join("+");
const sentOps = (ch: Chain) => ch.sent.map(ops);
const sweepSources = (txs: Transaction[]) => txs.flatMap((t) => t.instructions).filter((i) => i.programId.equals(PROGRAM) && i.data[0] === 10).map((i) => i.keys[2].pubkey.toBase58());
/** a batch of `claims` settled by a stranger: `where` = the amounts of new stray accounts (the rest of the queue's money), `cash` = what went to cashTok */
function settled(ch: Chain, claims: bigint[], where: bigint[] = [], cash = 0n, o: { ata?: boolean } = {}) {
  const t = ch.tranche({ queued: 10n, pending: 0n, owed: claims.reduce((a, b) => a + b, 0n), cash });
  const tickets = claims.map((claim, i) => ch.ticket(t, { claim, ticketNo: BigInt(i + 1), ...o }));
  ch.patch(t.cfg, O.pvQueued, claims.reduce((x, y) => x + y, 0n));
  const strays = where.map((amt) => ch.token(key(), t.pda, amt));
  return { t, tickets, strays };
}

test("earn: nothing to do = no transaction and one batched read per tick (the scan only on its own long interval)", async () => {
  const ch = new Chain();
  const idle = ch.tranche(), waiting = ch.tranche({ queued: 10n, pending: 10n });
  for (const t of [idle, waiting]) ch.token(key(), t.pda, 5n); // money in a stray account is no reason to act without a settle
  const { k } = keeper(ch);
  assert.equal(await k.safeTick(), true);
  assert.deepEqual(ch.calls, ["getProgramAccounts", "getMultipleAccountsInfo"]);
  ch.calls = [];
  await k.safeTick(); await k.safeTick();
  assert.deepEqual(ch.calls, ["getMultipleAccountsInfo", "getMultipleAccountsInfo"]);
  assert.equal(ch.sims.length + ch.sent.length, 0);
  assert.deepEqual(k.health(), { code: 0, reasons: [] });
});

test("earn: a tranche of another quote mint is not served", async () => {
  const ch = new Chain();
  ch.tranche({ queued: 10n, pending: 0n, owed: 5n, mint: key() });
  const { k } = keeper(ch);
  await k.safeTick();
  assert.equal(ch.sims.length, 0);
});

test("earn: a stray account is swept, then every ticket is claimed", async () => {
  const ch = new Chain();
  const { t, tickets, strays } = settled(ch, [60n, 40n], [100n]);
  const { k } = keeper(ch);
  assert.equal(await k.safeTick(), true);
  assert.deepEqual(sentOps(ch), ["10", "9+9"]);
  assert.deepEqual(sweepSources(ch.sent), [strays[0].toBase58()]);
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
  assert.equal(ch.cfg(t).extActive, 0n);
  assert.equal(k.stats.sweeps, 1); assert.equal(k.stats.claims, 2);
});

test("earn: two stray accounts are both swept, the larger one first; cashTok is never a source", async () => {
  const ch = new Chain();
  const { t, tickets, strays } = settled(ch, [60n, 40n], [3n, 97n]);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sweepSources(ch.sims), [strays[1].toBase58(), strays[0].toBase58()]);
  assert.ok(!sweepSources(ch.sims).includes(t.cashTok.toBase58()));
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
});

test("earn: all the money already in cashTok: no sweep, CloseBatch records the settle, claims follow", async () => {
  const ch = new Chain();
  const { tickets } = settled(ch, [60n, 40n], [], 100n);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["7", "9+9"]);
  assert.deepEqual(sweepSources(ch.sims), []);
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
  assert.equal(k.stats.reconciles, 1);
});

test("earn: a final batch pays every launched ticket of its tranche, and no other ticket", async () => {
  const ch = new Chain();
  const t = ch.tranche({ extActive: 2n, owed: 100n, cash: 100n }), other = ch.tranche();
  const a = ch.ticket(t, { claim: 30n, ticketNo: 1n }), b = ch.ticket(t, { claim: 30n, ticketNo: 2n, state: 1 }), c = ch.ticket(t, { claim: 40n, ticketNo: 100n, cls: 1, state: 1 });
  const unlaunched = ch.ticket(t, { claim: 5n, ticketNo: 101n, state: 0 }), foreign = ch.ticket(other, { claim: 5n });
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["9+9+9"]);
  assert.deepEqual([a, b, c, unlaunched, foreign].map((x) => ch.bal(x.dest)), [30n, 30n, 40n, 0n, 0n]);
});

test("earn: a refused claim does not stop the rest", async () => {
  const ch = new Chain();
  const { tickets } = settled(ch, [10n, 20n, 30n], [], 60n);
  ch.refuse.set(tickets[0].key.toBase58(), 1011);
  const { k, lines } = keeper(ch);
  assert.equal(await k.safeTick(), true);
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [0n, 20n, 30n]);
  assert.equal(k.stats.failed, 1);
  assert.ok(lines.some((l) => l.includes(`claim of ${tickets[0].key.toBase58()} failed: 1011`)));
  assert.equal(k.health().code, 1);
});

test("earn: a tranche that fails does not stop the other", async () => {
  const ch = new Chain();
  const bad = settled(ch, [10n], [10n]), good = settled(ch, [20n], [], 20n);
  const orig = ch.conn.getTokenAccountsByOwner;
  ch.conn.getTokenAccountsByOwner = async (o: PublicKey, f: any) => { if (o.equals(bad.t.pda)) throw new Error("node is behind"); return orig(o, f); };
  const { k } = keeper(ch);
  assert.equal(await k.safeTick(), false);
  assert.equal(ch.bal(good.tickets[0].dest), 20n);
  assert.equal(ch.bal(bad.tickets[0].dest), 0n);
});

for (const recorded of [false, true]) test(`earn: claims are held while a stray account is not swept and cashTok is short; ${recorded ? "the settle is recorded" : "the settle is not recorded"}`, async () => {
  let now = 1e12; const ch = new Chain();
  const { t, tickets, strays } = settled(ch, [60n, 40n], [90n, 10n]);
  if (recorded) { ch.patch(t.cfg, O.extActive, 1n); ch.patch(t.cfg, O.extCap, 100n); ch.patch(t.cfg, O.extSharesRem, 100n); ch.patch(t.cfg, O.pvQueued, 0n); }
  ch.refuse.set(strays[0].toBase58(), 17);
  const { k } = keeper(ch, { now: () => now });
  await k.safeTick();
  assert.equal(ch.bal(t.cashTok), 0n);
  assert.deepEqual(sentOps(ch), [], "the other stray must not record the settle, nor make the batch final");
  assert.equal(ch.cfg(t).extActive, recorded ? 1n : 0n);
  assert.ok(ch.sims.every((s) => !ops(s).includes("9")), "no claim is even tried");
  assert.match(k.health().reasons.join(), new RegExp(`claims held: a stray account with 90 is not swept and cashTok has 0 of 100`));
  ch.refuse.clear(); now += 60_000; // refused once: looked at again after two ticks
  await k.safeTick();
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
  assert.equal(k.health().code, 0);
});

const sources = (txs: Transaction[]) => txs.flatMap((t) => t.instructions).filter((i) => i.programId.equals(PROGRAM) && i.data[0] === 10).map((i) => i.keys[2].pubkey.toBase58());
const record = (ch: Chain, t: Tr) => { const c = ch.cfg(t); ch.patch(t.cfg, O.extActive, 1n); ch.patch(t.cfg, O.extCap, c.exitCapExp); ch.patch(t.cfg, O.extSharesRem, c.pvQueued); ch.patch(t.cfg, O.pvQueued, 0n); ch.patch(t.cfg, O.exitCapExp, 0n); ch.recordedAt = ch.slot; };
for (const recorded of [false, true]) for (const gift of [1n, 1_000n, 30_000_000n]) test(`earn: the money's sweep gets lost and a gift of ${gift} lies beside it${recorded ? ", past the time limit of a recorded settle" : ""}: the gift stays where it is (council r8)`, async () => {
  const ch = new Chain(), { t, tickets, strays } = settled(ch, [60_000_000n, 40_000_000n], [100_000_000n, gift]); let n = 2; ch.window = 60; ch.oldSweepRule = true;
  if (recorded) { record(ch, t); ch.slot += 61; }
  const sim = ch.conn.simulateTransaction; ch.conn.simulateTransaction = async (tx: Transaction) => { if (sources([tx]).includes(strays[0].toBase58()) && n-- > 0) throw new Error("429 Too Many Requests"); return sim(tx); };
  const { k } = keeper(ch, { minValue: undefined, minForAccount: undefined }); await k.safeTick();
  assert.equal(ch.cfg(t).extActive, recorded ? 1n : 0n); assert.deepEqual(sentOps(ch), []);
  await k.safeTick(); assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60_000_000n, 40_000_000n]);
});

test("earn: a batch that has received all it is owed is paid to the end, whatever else lies about (council r8)", async () => {
  const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 100_000_000n, cash: 5_000_000n }), a = ch.ticket(t, { claim: 5_000_000n }); ch.patch(t.cfg, O.extCash, 100_000_000n);
  ch.refuse.set(ch.token(key(), t.pda, 5_000_001n).toBase58(), 17);
  const { k } = keeper(ch); await k.safeTick();
  assert.equal(ch.bal(a.dest), 5_000_000n); assert.equal(k.health().code, 0); assert.ok(!ch.calls.includes("getTokenAccountsByOwner"));
});

test("earn: 900 random batches with gifts, haircuts and lost requests: while the money is out nothing records the settle, makes the batch final or claims, and nobody gets less", async () => {
  let s = 12345; const rnd = (n: number) => { s = (s + 0x6d2b79f5) | 0; let x = Math.imul(s ^ (s >>> 15), 1 | s); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) % n; };
  let lostSome = 0, late = 0;
  for (let run = 0; run < 900; run++) {
    let now = 1e12, losses = 0; const ch = new Chain(), full = 100_000_000n, M = rnd(3) ? full : BigInt(20_000_000 + rnd(70_000_000)), direct = rnd(4) === 0, p = rnd(3) * 20;
    const gifts = Array.from({ length: rnd(4) }, () => BigInt(1 + rnd(rnd(2) ? 1000 : 19_000_000))), pre = rnd(2) ? 0n : BigInt(rnd(5_000_000));
    const { t, tickets, strays } = settled(ch, [60_000_000n, 40_000_000n], direct ? gifts : [M, ...gifts], direct ? M : pre), was = rnd(2) === 0; ch.window = rnd(3) * 60; ch.oldSweepRule = rnd(3) > 0;
    if (was) { record(ch, t); ch.slot += rnd(200); }
    const sim = ch.conn.simulateTransaction; ch.conn.simulateTransaction = async (tx: Transaction) => { if (rnd(100) < p) { losses++; throw new Error("fetch failed"); } return sim(tx); };
    const out = () => ch.bal(t.cashTok) < full && !direct && ch.bal(strays[0]) > ch.bal(t.cashTok), raw = ch.conn.sendRawTransaction;
    ch.conn.sendRawTransaction = async (b: Buffer) => {
      const o = ops(Transaction.from(b)), what = `run ${run}: ${o}, recorded ${was}, window ${ch.window}, money ${M}, gifts ${gifts}, cashTok ${pre}`, before = ch.cfg(t).extActive;
      assert.ok(!/9/.test(o) || !out(), what);
      const r = await raw(b); assert.ok(ch.cfg(t).extActive === before || !out(), what); return r;
    };
    const { k } = keeper(ch, { now: () => now, minValue: undefined, minForAccount: undefined });
    for (let i = 0; i < 25; i++) { await k.safeTick(); now += 30_000; ch.slot += 75; }
    if (losses) lostSome++;
    if (tickets.some((x) => ch.get(x.key))) { late++; assert.ok(losses > 0, `run ${run}: not paid without a lost request`); }
    else assert.ok(tickets.reduce((n, x) => n + ch.bal(x.dest), 0n) >= M, `run ${run}: paid less`);
  }
  assert.ok(lostSome > 300 && late <= 20, `${lostSome} with a lost request, ${late} not paid after 25 ticks`);
});

test("earn: a stray account that cannot be swept does not hold the claims when cashTok already covers what is owed", async () => {
  const ch = new Chain();
  const { t, tickets, strays } = settled(ch, [60n, 40n], [30n], 100n);
  ch.refuse.set(strays[0].toBase58(), 17);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
  assert.equal(ch.bal(strays[0]), 30n);
  assert.equal(ch.bal(t.cashTok), 0n);
});

test("earn: crumbs a stranger sends to many accounts neither hold the claims nor use up the sends", async () => {
  const ch = new Chain();
  const t = ch.tranche({ extActive: 2n, owed: 1_000_000n, cash: 900_000n }); // the vault paid less than it owed, and the day is over
  const tickets = [600_000n, 300_000n].map((claim) => ch.ticket(t, { claim }));
  for (let i = 0; i < 40; i++) ch.token(key(), t.pda, 1n);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["9+9"]);
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [600_000n, 300_000n]);
});

test("earn: a program that refuses to sweep a final batch (1113) does not block the claims", async () => {
  const ch = new Chain(); ch.oldSweepRule = true;
  const t = ch.tranche({ extActive: 2n, owed: 100n, cash: 90n });
  const a = ch.ticket(t, { claim: 100n });
  ch.token(key(), t.pda, 7n);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.equal(ch.bal(a.dest), 90n);
});

test("earn: strays that can never come in (1113) do not use up the tries of the claims, however many a stranger adds", async () => {
  for (const [n, amount] of [[40, 200_000n], [100, 200_000n], [100, 99_000n]] as const) {
    const ch = new Chain(); ch.oldSweepRule = true;
    const t = ch.tranche({ extActive: 2n, owed: 1_100_000_000n, cash: 1_000_000_000n }), a = ch.ticket(t, { claim: 1_000_000_000n });
    for (let i = 0; i < n; i++) ch.token(key(), t.pda, amount);
    const { k } = keeper(ch, { minForAccount: undefined }); await k.safeTick();
    assert.ok(ch.bal(a.dest) > 0n, `${n} of ${amount}`); assert.equal(k.stats.claims, 1);
    assert.ok(ch.sims.length <= 3, `${ch.sims.length} simulations`);
  }
  // one that is refused for another reason first: the batch is final all the same
  const ch = new Chain(); ch.oldSweepRule = true; const t = ch.tranche({ extActive: 2n, owed: 1_100_000_000n, cash: 1_000_000_000n }), a = ch.ticket(t, { claim: 1_000_000_000n });
  ch.refuse.set(ch.token(key(), t.pda, 300_000n).toBase58(), 17); ch.token(key(), t.pda, 200_000n);
  await keeper(ch).k.safeTick(); assert.ok(ch.bal(a.dest) > 0n);
});

test("earn: a stray whose sweep is refused is tried again later and later, and gifts leave half of the tries to the claims", async () => {
  let now = 1e12; const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 2_200_000_000n, cash: 1_000_000_000n }), a = ch.ticket(t, { claim: 1_000_000_000n });
  const bad = ch.token(key(), t.pda, 1_100_000_000n); ch.refuse.set(bad.toBase58(), 17);
  const { k } = keeper(ch, { now: () => now });
  for (let i = 0; i < 120; i++) { await k.safeTick(); now += 30_000; }
  assert.equal(ch.bal(a.dest), 0n, "held"); assert.ok(ch.sims.length >= 4 && ch.sims.length <= 8, `${ch.sims.length} tries in an hour`);
  ch.refuse.clear(); now += 1_800_000; await k.safeTick(); assert.ok(ch.bal(a.dest) > 0n, "and goes on when it works again");
  const many = new Chain(), u = many.tranche({ extActive: 2n, owed: 1_100_000_000n, cash: 1_000_000_000n }), b = many.ticket(u, { claim: 1_000_000_000n });
  for (let i = 0; i < 60; i++) many.refuse.set(many.token(key(), u.pda, 200_000n).toBase58(), 17);
  await keeper(many).k.safeTick(); assert.ok(many.bal(b.dest) > 0n);
});

test("earn: not final yet (1112): one claim is simulated, nothing is sent; paid once the money is there", async () => {
  const ch = new Chain();
  const { t, tickets } = settled(ch, [60n, 40n], [], 80n);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["7"]);
  assert.equal(ch.sims.filter((s) => ops(s) === "9+9").length, 1);
  assert.match(k.health().reasons.join(), /waiting for its cash/);
  ch.patch(t.cashTok, 64, 100n);
  await k.safeTick();
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
});

test("earn: a junior ticket of a partially launched group is materialised in the same transaction", async () => {
  const ch = new Chain();
  const t = ch.tranche({ extActive: 2n, owed: 10n, cash: 10n });
  ch.patch(t.cfg, O.grpJRemSh, 1_000n); ch.patch(t.cfg, 576, 10n); ch.patch(t.cfg, O.grpJFill, 400n);
  const a = ch.ticket(t, { claim: 10n, cls: 1, state: 0 });
  const jAta = getAssociatedTokenAddressSync(t.juniorMint, a.owner, true);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["ata+11+9"]);
  const m = ch.sent[0].instructions.find((i) => i.programId.equals(PROGRAM) && i.data[0] === 11)!;
  assert.deepEqual(m.keys.slice(3, 5).map((x) => x.pubkey.toBase58()), [t.juniorMint.toBase58(), jAta.toBase58()]);
  assert.equal(ch.bal(a.dest), 10n);
});

test("earn: missing token accounts are created up to the cap per tick; tickets that have one are not held back", async () => {
  const ch = new Chain();
  const { t, tickets } = settled(ch, [1n, 2n, 3n], [], 10n, { ata: false });
  const has = ch.ticket(t, { claim: 4n, ticketNo: 4n }); ch.patch(t.cfg, O.exitCapExp, 10n);
  const { k } = keeper(ch, { maxAtaPerTick: 2 });
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["7", "9", "ata+9", "ata+9"]);
  assert.deepEqual([...tickets, has].map((x) => ch.bal(x.dest)), [1n, 0n, 3n, 4n]); // the most valuable one, then the oldest one
  assert.match(k.health().reasons.join(), /wait for a token account/);
  await k.safeTick();
  assert.equal(ch.bal(tickets[1].dest), 2n);
  assert.equal(k.stats.atasCreated, 3);
});

test("earn: lamports sent to the owner's token account address do not stop the claim", async () => {
  const ch = new Chain();
  const { tickets } = settled(ch, [7n], [], 7n, { ata: false });
  ch.set(tickets[0].dest, PublicKey.default, Buffer.alloc(0));
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["7", "ata+9"]);
  assert.equal(ch.bal(tickets[0].dest), 7n);
});

/** the token accounts of `owner` with money, largest last */
const paidTo = (ch: Chain, owner: PublicKey, mint = MINT) => [...ch.accounts].filter(([, a]) => a.owner.equals(TOKEN_PROGRAM_ID) && a.data.subarray(0, 32).equals(mint.toBuffer()) && a.data.subarray(32, 64).equals(owner.toBuffer())).map(([k]) => ({ k, amount: ch.bal(new PublicKey(k)) }));

test("earn: an owner who gave their token account away, or whose account is frozen, is paid into a new account they own; the batch closes", async () => {
  for (const how of ["given", "frozen"] as const) {
    const ch = new Chain(), thief = key();
    const { t, tickets: [bad, ok] } = settled(ch, [7n, 5n], [], 12n);
    if (how === "given") ch.token(bad.dest, thief, 0n); else ch.get(bad.dest)!.data[108] = 2;
    const { k } = keeper(ch);
    await k.safeTick();
    assert.deepEqual(paidTo(ch, bad.owner).filter((x) => x.amount > 0n).map((x) => x.amount), [7n], how);
    assert.equal(ch.bal(bad.dest), 0n, "nothing for the account that is not usable");
    assert.equal(ch.bal(ok.dest), 5n);
    assert.equal(ch.cfg(t).extActive, 0n, "every ticket is paid: the next batch can launch");
    assert.equal(k.stats.failed, 0); assert.equal(k.stats.atasCreated, 1);
    assert.equal(ch.sims.length, ch.sent.length, "seen when the account is read: no claim is tried on it first");
    await k.safeTick();
    assert.deepEqual(k.health(), { code: 0, reasons: [] });
  }
});

test("earn: a junior owner who gave both accounts away gets the shares and the money in two new accounts", async () => {
  const ch = new Chain(), thief = key();
  const t = ch.tranche({ extActive: 2n, owed: 10n, cash: 10n });
  ch.patch(t.cfg, O.grpJRemSh, 1_000n); ch.patch(t.cfg, 576, 10n); ch.patch(t.cfg, O.grpJFill, 400n);
  const a = ch.ticket(t, { claim: 10n, cls: 1, state: 0 }), jAta = getAssociatedTokenAddressSync(t.juniorMint, a.owner, true);
  ch.token(a.dest, thief, 0n); ch.token(jAta, thief, 0n, t.juniorMint);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(paidTo(ch, a.owner).map((x) => x.amount), [10n]);
  assert.equal(paidTo(ch, a.owner, t.juniorMint).length, 1);
  assert.equal(ch.sent[0].signatures.length, 3);
  assert.equal(k.stats.failed, 0);
});

test("earn: the account made for an owner is used again for their next ticket, and made only once", async () => {
  const ch = new Chain(), owner = key();
  const t = ch.tranche({ extActive: 2n, owed: 6n, cash: 6n });
  for (const n of [1n, 2n, 3n]) ch.ticket(t, { claim: n, ticketNo: n, owner });
  ch.token(getAssociatedTokenAddressSync(MINT, owner, true), key(), 0n);
  const { k } = keeper(ch, { maxSendsPerTick: 2 });
  await k.safeTick(); assert.equal(ch.sent.length, 2);
  await k.safeTick();
  assert.deepEqual(paidTo(ch, owner).map((x) => x.amount), [6n]);
  assert.equal(k.stats.atasCreated, 1);
});

const settledOwned = (ch: Chain, owners: (PublicKey | undefined)[], claim: bigint) => {
  const t = ch.tranche({ extActive: 2n, owed: claim * BigInt(owners.length), cash: claim * BigInt(owners.length) });
  return { t, tickets: owners.map((owner, i) => ch.ticket(t, { claim, ticketNo: BigInt(i + 1), owner, ata: false })) };
};

test("earn: rent farming: an owner who gives away or closes every account that is made gets a few a day, everybody together a fixed number", async () => {
  let now = 1e12; const ch = new Chain(), owner = key(), { tickets } = settledOwned(ch, Array(60).fill(owner), 2_000_000n);
  const { k } = keeper(ch, { now: () => now, minForAccount: undefined });
  const close = () => { for (const { k: a } of paidTo(ch, owner)) ch.accounts.delete(a); }; // the owner closes each account and keeps its rent
  ch.onSend = close;
  for (let i = 0; i < 40; i++) { await k.safeTick(); close(); now += 30_000; }
  assert.equal(k.stats.atasCreated, 4);
  assert.match(k.health().reasons.join(), /wait for a token account/);
  now += 86_400_000; for (let i = 0; i < 3; i++) { await k.safeTick(); close(); now += 30_000; }
  assert.equal(k.stats.atasCreated, 8, "the next day");
  assert.ok(tickets.length > 8);
  const many = new Chain(), crowd = settledOwned(many, Array.from({ length: 60 }, () => key()), 2_000_000n), m = keeper(many, { now: () => now, minForAccount: undefined });
  for (let i = 0; i < 40; i++) { await m.k.safeTick(); now += 30_000; }
  assert.equal(m.k.stats.atasCreated, 20, "one tranche: half of the day's 40"); assert.equal(crowd.tickets.filter((x) => many.get(x.key)).length, 40);
  for (let i = 0; i < 6; i++) settledOwned(many, Array.from({ length: 60 }, () => key()), 2_000_000n);
  for (let i = 0; i < 80; i++) { await m.k.safeTick(); now += 30_000; }
  assert.ok(m.k.stats.atasCreated > 30 && m.k.stats.atasCreated <= 40, `every tranche together: ${m.k.stats.atasCreated}`);
});

test("earn: a tranche full of small claims without an account does not take the accounts of another one", async () => {
  // open together: the large claim is paid within the first round, wherever its tranche is in the list, with any number of tranches before it
  for (const n of [1, 2, 5]) {
    let now = 1e12; const ch = new Chain();
    for (let i = 0; i < n; i++) settledOwned(ch, Array.from({ length: 30 }, () => key()), 1_000_000n);
    const { tickets: [big] } = settledOwned(ch, [key()], 5_000_000_000n), { k } = keeper(ch, { now: () => now, minForAccount: undefined });
    for (let i = 0; i < Math.ceil((n + 1) / 2); i++) { const was = k.stats.atasCreated; await k.safeTick(); now += 30_000; assert.ok(k.stats.atasCreated - was <= 4, "four a tick"); }
    assert.equal(ch.bal(big.dest), 5_000_000_000n, `${n} before it`); // two tranches a tick get accounts
  }
  // settled later the same day, after the first one used all it could get
  let now = 1e12; const ch = new Chain(); settledOwned(ch, Array.from({ length: 60 }, () => key()), 1_000_000n);
  const { k } = keeper(ch, { now: () => now, minForAccount: undefined, discoverMs: 0 });
  for (let i = 0; i < 40; i++) { await k.safeTick(); now += 30_000; }
  const { tickets: [big] } = settledOwned(ch, [key()], 5_000_000_000n);
  await k.safeTick(); assert.equal(ch.bal(big.dest), 5_000_000_000n);
});

test("earn: gifts refilled for ever are swept every ten minutes, not at every tick; what can be the money of the batch is swept at once", async () => {
  let now = 1e12; const ch = new Chain(), t = ch.tranche({ extActive: 1n, owed: 1_000_000_000n, cash: 500_000_000n }); ch.ticket(t, { claim: 1_000_000_000n });
  const s = Array.from({ length: 12 }, () => ch.token(key(), t.pda, 0n)), { k } = keeper(ch, { now: () => now });
  for (let i = 0; i < 120; i++) { for (const x of s) if (ch.bal(x) === 0n) ch.patch(x, 64, 90_000n); await k.safeTick(); now += 30_000; }
  assert.equal(k.stats.sweeps, 36, "an hour: six times six");
  const real = ch.token(key(), t.pda, 504_000_000n); await k.safeTick(); assert.equal(ch.bal(real), 0n);
});

test("earn: no token account is made for a claim worth less than it takes; a larger one behind it is paid; the job says how many it leaves and stays healthy", async () => {
  const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 3_999_999n, cash: 3_999_999n });
  const small = [1n, 999_998n].map((claim, i) => ch.ticket(t, { claim, ticketNo: BigInt(i + 1), ata: false })), big = ch.ticket(t, { claim: 3_000_000n, ticketNo: 9n, ata: false });
  const { k } = keeper(ch, { minForAccount: undefined });
  for (let i = 0; i < 3; i++) await k.safeTick();
  assert.deepEqual([...small, big].map((x) => ch.get(x.dest) !== undefined), [false, false, true]);
  assert.equal(ch.bal(big.dest), 3_000_000n); assert.equal(k.stats.left, 2);
  assert.deepEqual(k.health(), { code: 0, reasons: [] });
});

test("earn: many small claims without an account do not keep an honest one behind them waiting", async () => {
  const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 10_000_000n, cash: 10_000_000n });
  for (let i = 0; i < 100; i++) ch.ticket(t, { claim: 50_000n, ticketNo: BigInt(i + 1), ata: false });
  const tiny = ch.ticket(t, { claim: 40_000n, ticketNo: 200n }), big = ch.ticket(t, { claim: 4_960_000n, ticketNo: 201n, ata: false });
  const { k } = keeper(ch, { minForAccount: undefined });
  await k.safeTick();
  assert.equal(ch.bal(big.dest), 4_960_000n, "the largest claim goes first");
  for (let i = 0; i < 3; i++) await k.safeTick();
  assert.equal(ch.bal(tiny.dest), 40_000n, "and those that are left make room");
});

test("earn: an owner with a usable account is paid at once however many larger claims need an account made", async () => {
  for (const n of [76, 200, 1_200]) {
    const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: BigInt(n) * 1_100_000n + 1_000_000n, cash: BigInt(n) * 1_100_000n + 1_000_000n });
    for (let i = 0; i < n; i++) ch.ticket(t, { claim: 1_100_000n, ticketNo: BigInt(i + 1), ata: false });
    const honest = ch.ticket(t, { claim: 1_000_000n, ticketNo: 5_000n }), { k } = keeper(ch, { minForAccount: undefined });
    for (let i = 0; i < Math.ceil((n + 1) / 500); i++) await k.safeTick();
    assert.equal(ch.bal(honest.dest), 1_000_000n, `${n} claims before it`);
    if (n < 500) assert.ok(ch.sent[0]!.instructions.some((i) => i.keys.some((x) => x.pubkey.equals(honest.key))), "before those that need an account");
    assert.match(k.health().reasons.join(), new RegExp(`${n - k.stats.claims + 1} claim\\(s\\) wait for a token account`), "all of them are counted");
  }
});

test("earn: whatever a stranger fills the lists with, an owner with a usable account is paid within three ticks and every ticket of theirs in the end", async () => {
  // more items than places, for every reason one can be passed over: small, no account, refused every time, strays small and refused, other tranches
  const kinds = ["small", "no account", "refused", "small strays", "refused small strays", "tranches"] as const;
  for (const use of [...kinds.map((x) => [x]), [...kinds]] as string[][]) {
    let now = 1e12; const ch = new Chain(), N = 150, t = ch.tranche({ extActive: 2n, owed: 2_000_000_000_000n, cash: 1_000_000_000_000n });
    if (use.includes("tranches")) for (let i = 0; i < 6; i++) settledOwned(ch, Array.from({ length: 20 }, () => key()), 3_000_000n);
    for (let i = 0; i < N; i++) {
      if (use.includes("small")) ch.ticket(t, { claim: 500_000n, ticketNo: BigInt(i), ata: false });
      if (use.includes("no account")) ch.ticket(t, { claim: 5_000_000n, ticketNo: BigInt(i), ata: false });
      if (use.includes("refused")) ch.refuse.set(ch.ticket(t, { claim: 4_000_000n, ticketNo: BigInt(i) }).key.toBase58(), 1011);
      if (use.includes("small strays")) ch.token(key(), t.pda, 99_000n);
      if (use.includes("refused small strays")) ch.refuse.set(ch.token(key(), t.pda, 98_000n).toBase58(), 17);
    }
    const honest = [900_000n, 800_000n, 700_000n].map((claim, i) => ch.ticket(t, { claim, ticketNo: BigInt(1_000 + i) })), { k } = keeper(ch, { now: () => now, minForAccount: undefined });
    let ticks = 0; for (; ticks < 40 && honest.some((x) => ch.bal(x.dest) === 0n); ticks++) { await k.safeTick(); now += 30_000; }
    // only claims that are refused although their account is fine can take a place first, once each: 36 tries a tick, 6 with six other tranches
    const most = use.includes("refused") ? (use.includes("tranches") ? 30 : 6) : 3;
    assert.ok(ticks <= most, `${use.join(" + ")}: ${ticks} ticks`);
  }
});

test("earn: an owner who gives the account away between the read and the claim is paid into a new one in the same tick", async () => {
  const ch = new Chain(), { t, tickets: [x] } = settled(ch, [7n], [], 7n);
  const thief = key(), sim = ch.conn.simulateTransaction;
  ch.conn.simulateTransaction = async (tx: Transaction) => { if (ops(tx).includes("9") && ch.get(x.dest)) ch.token(x.dest, thief, 0n); return sim(tx); };
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(paidTo(ch, x.owner).map((y) => y.amount), [7n]);
  assert.equal(ch.cfg(t).extActive, 0n); assert.equal(k.stats.failed, 0);
});

test("earn: a live job sends nothing while the payer has less than the floor or its balance is unknown; also inside the keeper on devnet, where no balance alarm runs", async () => {
  for (const sol of [499_999_999, null]) {
    const ch = new Chain(); settled(ch, [60n, 40n], [100n]); ch.sol = sol;
    const { k } = keeper(ch);
    await k.safeTick();
    assert.equal(ch.sims.length + ch.sent.length, 0);
    assert.match(k.health().reasons.join(), sol === null ? /balance unknown/ : /has 0\.500 SOL, nothing is sent below 0\.500/);
    ch.sol = 500_000_000; await k.safeTick();
    assert.ok(ch.sent.length > 0); assert.equal(k.health().code, 0);
  }
  const ch = new Chain(); settled(ch, [6_000_000n, 4_000_000n], [10_000_000n]); ch.sol = 1_000;
  const lk = new LeanKeeper({ cfg: relayCfg(), conn: ch.conn, payer, live: true, env: { LEAN_EARN: "1", LEAN_EARN_SEND_GAP_MS: "0", LEAN_HEALTH_FILE: "/tmp/earn-test-health.json" }, inflightFile: "/tmp/earn-test-inflight.json", stack, log: () => {} } as any);
  assert.equal(lk.balance, null, "no balance alarm on devnet");
  await lk.earn!.safeTick(); assert.equal(ch.sent.length, 0);
  ch.sol = 5e9; await lk.earn!.safeTick(); assert.ok(ch.sent.length > 0);
});

test("earn: small strays that a stranger refills for ever neither stop the claims nor are swept when the money is there", async () => {
  const ch = new Chain(), { tickets, strays } = settled(ch, [60_000_000n, 40_000_000n], Array(13).fill(10_001n), 100_000_000n);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60_000_000n, 40_000_000n]);
  assert.equal(k.stats.sweeps, 0); assert.equal(ch.bal(strays[0]), 10_001n);
  // the vault paid less than it owed, the day is over: accounts that do not matter by themselves are swept, but do not hold the claims
  const short = new Chain(), t = short.tranche({ extActive: 2n, owed: 1_000_000_000n, cash: 900_000_000n }), a = short.ticket(t, { claim: 900_000_000n });
  const refill = Array.from({ length: 113 }, () => short.token(key(), t.pda, 1_000n));
  const s = keeper(short, { maxSendsPerTick: 5 });
  for (let i = 0; i < 3 && short.get(a.key); i++) { await s.k.safeTick(); for (const x of refill) if (short.bal(x) === 0n) short.patch(x, 64, 1_000n); }
  assert.ok(short.bal(a.dest) >= 900_000_000n);
});

test("earn: a stray that cannot be swept holds the claims only when it has more than cashTok", async () => {
  for (const [amount, held] of [[100_100n, false], [1_000_000_000n, false], [1_000_000_001n, true]] as const) {
    const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 2_100_000_000n, cash: 1_000_000_000n }), a = ch.ticket(t, { claim: 1_000_000_000n });
    const bad = ch.token(key(), t.pda, amount); ch.token(key(), t.pda, 90_000n); ch.refuse.set(bad.toBase58(), 17);
    const { k } = keeper(ch); await k.safeTick();
    assert.equal(ch.bal(a.dest) === 0n, held, String(amount));
  }
  // a larger one that cannot come in does not matter once all that is owed is there
  const ch = new Chain(), { t, tickets } = settled(ch, [100n], [150n]); ch.refuse.set(ch.token(key(), t.pda, 200n).toBase58(), 17);
  const { k } = keeper(ch); await k.safeTick(); assert.equal(ch.bal(tickets[0].dest), 100n); assert.equal(k.health().code, 0);
});

test("earn: a batch with almost no money: what is there is swept and paid; less than the smallest value is left alone", async () => {
  const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 1_000_000_000n, cash: 0n }), a = ch.ticket(t, { claim: 99_999n });
  ch.token(key(), t.pda, 99_999n);
  const { k } = keeper(ch, { minValue: undefined });
  await k.safeTick(); await k.safeTick();
  assert.equal(ch.bal(a.dest), 99_999n);
  const none = new Chain(), n = settled(none, [5_000n], Array(13).fill(1n)), q = keeper(none, { minValue: undefined });
  await q.k.safeTick();
  assert.equal(none.sims.length, 0); assert.ok(none.get(n.tickets[0].key)); assert.deepEqual(q.k.health(), { code: 0, reasons: [] });
});

test("earn: every tranche has its share of a tick, and the one served longest ago comes first", async () => {
  const ch = new Chain(), noisy = Array.from({ length: 9 }, () => settled(ch, Array(60).fill(500_000n), [], 30_000_000n));
  const honest = settled(ch, [50_000_000n], [], 50_000_000n);
  const { k } = keeper(ch);
  for (let i = 0; i < 2; i++) await k.safeTick();
  assert.equal(ch.bal(honest.tickets[0].dest), 50_000_000n, "served within two ticks among ten tranches");
  assert.ok(noisy.length === 9 && ch.sent.length <= 24);
});

test("earn: claims that are refused are tried again later and later; simulations per tick are limited too", async () => {
  let now = 1e12; const ch = new Chain(), { tickets } = settled(ch, Array(100).fill(10n), [], 1_000n);
  for (const x of tickets) ch.refuse.set(x.key.toBase58(), 1011);
  const { k } = keeper(ch, { now: () => now });
  await k.safeTick(); assert.ok(ch.sims.length <= 36, `${ch.sims.length} simulations in one tick`);
  for (let i = 0; i < 120; i++) { now += 30_000; await k.safeTick(); }
  const n = ch.sims.filter((x) => x.instructions.some((y) => y.keys.some((q) => q.pubkey.equals(tickets[0].key)))).length;
  assert.ok(n >= 4 && n <= 8, `one ticket tried ${n} times in an hour`);
  ch.refuse.clear(); for (let i = 0; i < 80; i++) { now += 60_000; await k.safeTick(); }
  assert.equal(tickets.filter((x) => ch.get(x.key)).length, 0, "all are paid once they can be");
});

test("earn: an account that is emptied and filled again is tried at once, and holds nothing (council r3: it held the claims for days)", async () => {
  let now = 1e12; const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 1_000_000_000n, cash: 600_000_000n }), a = ch.ticket(t, { claim: 1_000_000_000n });
  const s = ch.token(key(), t.pda, 66_000n); ch.refuse.set(s.toBase58(), 1013); // the stranger was faster: swept and closed
  const { k } = keeper(ch, { now: () => now, minForAccount: undefined }); await k.safeTick(); assert.equal(ch.bal(a.dest), 600_000_000n);
  // more than what is there: held for that tick only, and the next amount is not on the retry list of the last one
  const ch2 = new Chain(), u = ch2.tranche({ extActive: 2n, owed: 9_000_000n, cash: 1_000_000n }), b = ch2.ticket(u, { claim: 9_000_000n }), x = ch2.token(key(), u.pda, 1_000_001n);
  ch2.refuse.set(x.toBase58(), 1013); const j = keeper(ch2, { now: () => now }); await j.k.safeTick(); assert.equal(ch2.bal(b.dest), 0n);
  ch2.refuse.clear(); ch2.patch(x, 64, 1_000_002n); now += 1; await j.k.safeTick(); assert.equal(ch2.bal(b.dest), 2_000_002n);
});

test("earn: strays refilled before every tick do not hold the claims of a batch that is short", async () => {
  for (const part of [9_900n, 1_000n, 50n, 2n, 1n]) {
    const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 1_000_000_000n, cash: 600_000_000n }), a = ch.ticket(t, { claim: 1_000_000_000n });
    for (let i = 0; i < 13; i++) ch.token(key(), t.pda, 600_000_000n / part);
    await keeper(ch).k.safeTick(); assert.ok(ch.bal(a.dest) >= 600_000_000n, String(part));
  }
});

test("earn: a final batch whose money is in an account this program cannot sweep any more (1113) is not closed for nothing", async () => {
  const ch = new Chain(); ch.oldSweepRule = true;
  const t = ch.tranche({ extActive: 2n, owed: 100_000_000n, cash: 0n }), a = ch.ticket(t, { claim: 100_000_000n }), s = ch.token(key(), t.pda, 100_000_000n);
  const { k } = keeper(ch); await k.safeTick();
  assert.equal(ch.sent.length, 0); assert.ok(ch.get(a.key)); assert.match(k.health().reasons.join(), /Upgrade Earn/);
  ch.oldSweepRule = false; await k.safeTick(); // the program is upgraded
  assert.equal(ch.bal(a.dest), 100_000_000n); assert.equal(ch.bal(s), 0n); assert.equal(k.health().code, 0);
});

test("earn: a gift of more than what is LEFT in cashTok does not stop the rest of a final batch under the old Sweep rule (1113) (council r4)", async () => {
  const ch = new Chain(); ch.oldSweepRule = true;
  const t = ch.tranche({ extActive: 2n, owed: 100_000_000n, cash: 20_000_000n }), a = ch.ticket(t, { claim: 20_000_000n }); // 80 of the 100 that came in are paid out
  ch.patch(t.cfg, O.extCash, 100_000_000n); ch.token(key(), t.pda, 20_000_001n);
  const { k } = keeper(ch); await k.safeTick();
  assert.equal(ch.bal(a.dest), 20_000_000n); assert.equal(k.health().code, 0);
});

test("earn: many larger claims with an account do not keep an older small one waiting, and four go out in one transaction (council r4)", async () => {
  const ch = new Chain(), N = 480, t = ch.tranche({ extActive: 2n, owed: 481_000_000n, cash: 481_000_000n }), small = ch.ticket(t, { claim: 900_000n, ticketNo: 1n });
  for (let i = 0; i < N; i++) ch.ticket(t, { claim: 1_000_000n, ticketNo: BigInt(i + 2) });
  const { k } = keeper(ch); await k.safeTick();
  assert.equal(ch.bal(small.dest), 900_000n); assert.deepEqual(sentOps(ch), Array(12).fill("9+9+9+9"));
  let ticks = 1; for (; ch.cfg(t).extActive !== 0n && ticks < 20; ticks++) await k.safeTick();
  assert.equal(ticks, 11); assert.equal(k.stats.claims, N + 1);
});

test("earn: a claim that is refused inside a transaction of several is left out, tried again later, and costs the others one simulation", async () => {
  let now = 1e12; const ch = new Chain(), { tickets } = settled(ch, [40n, 30n, 20n, 10n], [], 100n); ch.refuse.set(tickets[2].key.toBase58(), 1011);
  const { k, lines } = keeper(ch, { now: () => now }); await k.safeTick();
  assert.deepEqual(ch.sims.map(ops), ["7", "9+9+9+9", "9+9+9"]); assert.deepEqual(sentOps(ch), ["7", "9+9+9"]);
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [40n, 30n, 0n, 10n]); assert.equal(k.stats.failed, 1); assert.equal(k.stats.claims, 3);
  assert.ok(lines.some((l) => l.includes(`claim of ${tickets[2].key.toBase58()} failed: 1011`)));
  await k.safeTick(); assert.equal(ch.sims.length, 3); ch.refuse.clear(); now += 60_000; await k.safeTick(); assert.equal(ch.bal(tickets[2].dest), 20n);
});

test("earn: an owner in a transaction of several who gives the account away after it was read is paid into a new one in the same tick, the others at once", async () => {
  const ch = new Chain(), { tickets } = settled(ch, [40n, 30n, 20n], [], 90n), get = ch.conn.getMultipleAccountsInfo;
  ch.conn.getMultipleAccountsInfo = async (ks: PublicKey[]) => { const r = await get(ks); if (ks.some((x) => x.equals(tickets[1].dest))) ch.token(tickets[1].dest, key(), 0n); return r; };
  const { k } = keeper(ch); await k.safeTick();
  assert.deepEqual(ch.sims.map(ops), ["7", "9+9+9", "9+9", "9"]); assert.equal(ch.bal(tickets[0].dest), 40n); assert.equal(ch.bal(tickets[2].dest), 20n); assert.equal(ch.bal(tickets[1].dest), 0n);
  assert.equal(k.stats.claims, 3); assert.equal([...ch.accounts].filter(([, a]) => a.owner.equals(TOKEN_PROGRAM_ID) && a.data.subarray(32, 64).equals(tickets[1].owner.toBuffer()) && r64(a.data, 64) === 30n).length, 1);
});

test("earn: owners who give their accounts away after every read and take them back before the next one do not keep others waiting (council r5)", async () => {
  // when: "read" = before the first try of the tick, "send" = after the first transaction of the tick is out
  for (const [when, owners, per, group, most] of [["read", 40, 1, true, 2], ["send", 40, 1, true, 2], ["send", 200, 1, true, 6], ["read", 1, 200, true, 1], ["read", 40, 8, true, 3], ["send", 1, 200, true, 2], ["read", 40, 1, false, 3]] as const) {
    let now = 1e12, reads = 0, sent = 0; const ch = new Chain(), n = owners * per, thief = key(), who = Array.from({ length: owners }, () => key()), total = 900_000n * BigInt(n) + 800_000n;
    const t = ch.tranche({ extActive: 2n, owed: total, cash: total }); ch.patch(t.cfg, O.grpSeqS, 10_000n);
    const theirs = Array.from({ length: n }, (_, i) => ch.ticket(t, { claim: 900_000n, ticketNo: BigInt(i + 1), owner: who[i % owners] })), honest = ch.ticket(t, { claim: 800_000n, ticketNo: 5_000n });
    const flip = (back: boolean) => { for (const [i, w] of who.entries()) { const a = ch.get(theirs[i].dest)!; (back ? w : thief).toBuffer().copy(a.data, 32); } };
    const { getMultipleAccountsInfo: get, sendRawTransaction: push, simulateTransaction: sim } = ch.conn;
    ch.conn.getMultipleAccountsInfo = async (ks: PublicKey[]) => { const r = await get(ks); if (++reads === 2 && when === "read") flip(false); return r; }; // 1 = the tranche, 2 = the owners' accounts
    ch.conn.sendRawTransaction = async (raw: Buffer) => { const r = await push(raw); if (++sent === 1 && when === "send") flip(false); return r; };
    if (!group) ch.conn.simulateTransaction = async (tx: Transaction) => { const r = await sim(tx); return ops(tx).includes("9+9") ? { value: { err: { InstructionError: [2, "ProgramFailedToComplete"] }, logs: [] } } : r; }; // each one alone
    const { k } = keeper(ch, { minValue: 10_000n, minForAccount: 1_000_000n, now: () => now });
    let ticks = 0; for (; ticks < 30 && ch.bal(honest.dest) === 0n; ticks++) { reads = sent = 0; flip(true); await k.safeTick(); now += 30_000; if (ticks === 0) assert.ok([...(k as any).later.values()].every((x) => x.refused === 1), "one refusal counts once"); }
    assert.ok(ticks <= most, `${when} ${owners}x${per} ${group ? "in groups" : "alone"}: ${ticks} ticks`);
    if (when === "read" && owners > 1 && group) assert.match(k.health().reasons.join(), /claim\(s\) fail/, "it is seen");
  }
});

test("earn: a claim that is refused at the send, after its simulation passed, puts all tickets of that owner behind the others (council r6)", async () => {
  // the account is the owner's at every simulation and somebody else's when the node runs the transaction; the text is the one web3 throws
  const was = { ...txDefaults }; Object.assign(txDefaults, { pollMs: 1, budgetMs: 1 });
  try {
    for (const [owners, per, text, mostTicks, mostRefused] of [[1, 200, "send", 1, 2], [40, 1, "send", 5, 50], [40, 8, "send", 5, 50], [1, 200, "long", 1, 2], [1, 200, "chain", 1, 2], [1, 200, "", 1, 4]] as const) {
      let now = 1e12, refused = 0, bad = false, landed: unknown = null; const seen = new Set<string>(); /* the same signed transaction sent again is one try */ const ch = new Chain(), n = owners * per, thief = key(), who = Array.from({ length: owners }, () => key()), total = 900_000n * BigInt(n) + 800_000n;
      const t = ch.tranche({ extActive: 2n, owed: total, cash: total }); ch.patch(t.cfg, O.grpSeqS, 10_000n);
      const theirs = Array.from({ length: n }, (_, i) => ch.ticket(t, { claim: 900_000n, ticketNo: BigInt(i + 1), owner: who[i % owners] })), honest = ch.ticket(t, { claim: 800_000n, ticketNo: 5_000n });
      const flip = (back: boolean) => { for (const [i, w] of who.entries()) (back ? w : thief).toBuffer().copy(ch.get(theirs[i].dest)!.data, 32); };
      ch.conn.sendRawTransaction = async (raw: Buffer) => {
        const tx = Transaction.from(raw); flip(false);
        try {
          const err = (ch as any).dry(() => (ch as any).run(tx.instructions)); bad = !!err;
          if (err) { seen.add(raw.toString("base64")); refused = seen.size; }
          if (err && text === "chain") { landed = err; return "sig"; } // it lands and fails
          if (err) { const [i, e] = err.InstructionError; throw new Error(text ? `${text === "long" ? "429 upstream node 3 of 5 answered: ".repeat(9) : ""}failed to send transaction: Transaction simulation failed: Error processing Instruction ${i}: custom program error: 0x${e.Custom.toString(16)}` : "the node says no"); }
          (ch as any).run(tx.instructions); return "sig";
        } finally { flip(true); }
      };
      ch.conn.getSignatureStatuses = async () => ({ value: [bad ? (text === "chain" ? { confirmationStatus: "finalized", err: landed } : null) : { confirmationStatus: "confirmed", err: null }] });
      const { k } = keeper(ch, { minValue: 10_000n, minForAccount: 1_000_000n, now: () => now });
      let ticks = 0; for (; ticks < 30 && ch.bal(honest.dest) === 0n; ticks++) { await k.safeTick(); now += 30_000; }
      assert.ok(ticks <= mostTicks && refused <= mostRefused, `${owners}x${per} ${text}: ${ticks} ticks, ${refused} refused sends`);
    }
  } finally { Object.assign(txDefaults, was); }
});

test("earn: a claim that fails on the chain, or behind a long text of the node, costs the others in its transaction one more send, not one each (council r7)", async () => {
  const was = { ...txDefaults }; Object.assign(txDefaults, { pollMs: 1, budgetMs: 1 });
  try {
    for (const how of ["chain", "long text"]) {
      const ch = new Chain(), { tickets } = settled(ch, [40n, 30n, 20n, 10n], [], 100n), thief = key(), shapes: string[] = []; let failed: unknown = null, never = false;
      ch.conn.sendRawTransaction = async (raw: Buffer) => {
        const tx = Transaction.from(raw), held = ch.get(tickets[0].dest)!.data; shapes.push(ops(tx)); thief.toBuffer().copy(held, 32); failed = null;
        const err = (ch as any).dry(() => (ch as any).run(tx.instructions)); never = !!err && how !== "chain";
        if (!err) (ch as any).run(tx.instructions);
        tickets[0].owner.toBuffer().copy(ch.get(tickets[0].dest)!.data, 32); if (!err) return "sig"; // theirs again before the next simulation
        if (how === "chain") failed = err; else throw new Error(`node 3 of 5 (${"x".repeat(60)}) said: Error processing Instruction ${err.InstructionError[0]}: custom program error: 0x${err.InstructionError[1].Custom.toString(16)}`);
        return "sig";
      };
      ch.conn.getSignatureStatuses = async () => ({ value: [never ? null : failed ? { confirmationStatus: "finalized", err: failed } : { confirmationStatus: "confirmed", err: null }] });
      await keeper(ch).k.safeTick();
      assert.ok(tickets.slice(1).every((x) => ch.bal(x.dest) > 0n), how); assert.deepEqual(shapes.slice(1).filter((x) => /^9\+9\+9$/.test(x)), ["9+9+9"], `${how}: ${shapes}`); assert.ok(shapes.length <= 4, `${how}: ${shapes}`);
    }
  } finally { Object.assign(txDefaults, was); }
});

test("earn: an owner whose claim was refused by itself is left out of the transactions of several in the same tick", async () => {
  // the owner's junior ticket needs Materialize, so it goes alone and first; their second ticket is in the four that follow
  const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 600n, cash: 600n }), owner = key(); ch.patch(t.cfg, O.grpJRemSh, 1_000n); ch.patch(t.cfg, 576, 500n); ch.patch(t.cfg, O.grpJFill, 400n);
  const j = ch.ticket(t, { claim: 500n, ticketNo: 1n, cls: 1, state: 0, owner }), second = ch.ticket(t, { claim: 30n, ticketNo: 2n, owner }), others = [11n, 9n].map((claim, i) => ch.ticket(t, { claim, ticketNo: BigInt(3 + i) }));
  ch.token(getAssociatedTokenAddressSync(t.juniorMint, owner, true), owner, 0n, t.juniorMint); for (const x of [j, second]) ch.refuse.set(x.key.toBase58(), 1011);
  const { k } = keeper(ch); await k.safeTick();
  assert.deepEqual(others.map((x) => ch.bal(x.dest)), [11n, 9n]); assert.equal(ch.sims.length, 2, "one refused claim, then the others at once");
});

test("earn: settled tranches with nothing in them take nothing from the others, and are looked at again when that changes (council r6)", async () => {
  let now = 1e12; const ch = new Chain(), empty = Array.from({ length: 30 }, () => settled(ch, [5_000_000n], [], 0n)), h = settled(ch, Array(200).fill(5_000_000n), [], 1_000_000_000n);
  const { k } = keeper(ch, { now: () => now, minValue: undefined, minForAccount: undefined }); let ticks = 0;
  for (; ticks < 60 && h.tickets.some((x) => ch.bal(x.dest) === 0n); ticks++) { await k.safeTick(); now += 30_000; }
  assert.ok(ticks <= 6, `${ticks} ticks`); // 200 claims, four in a transaction, 12 a tick: 5
  const lists = () => ch.calls.filter((x) => x === "getTokenAccountsByOwner").length;
  ch.calls = []; await k.safeTick(); now += 30_000; assert.deepEqual([lists(), k.stats.worthless, k.health().code], [0, 30, 0]);
  ch.patch(empty[7].t.cashTok, 64, 5_000_000n); await k.safeTick(); assert.equal(ch.bal(empty[7].tickets[0].dest), 5_000_000n, "money that comes later is paid at once");
  now += 600_001; ch.calls = []; await k.safeTick(); assert.deepEqual([lists(), k.stats.worthless], [29, 29], "looked at every ten minutes");
});

test("earn: sends one tranche does not need go to the next one in the same tick (council r6)", async () => {
  let now = 1e12; const ch = new Chain(); for (let i = 0; i < 5; i++) settled(ch, [5_000_000n], [], 5_000_000n); const h = settled(ch, Array(60).fill(5_000_000n), [], 300_000_000n);
  const { k } = keeper(ch, { now: () => now }); await k.safeTick();
  // the first tick: twelve sends, six tranches, each records its settle and pays once; the second: the five have nothing left to do
  const paid = () => h.tickets.filter((x) => ch.bal(x.dest) > 0n).length, first = paid(); assert.ok(first >= 4); now += 30_000; await k.safeTick();
  assert.equal(paid(), first + 48, "all twelve sends, four claims in each");
  // the large one comes first: two sends (its settle, four claims), then five others with one claim each, then the five sends they left
  const c2 = new Chain(), big = settled(c2, Array(60).fill(5_000_000n), [], 300_000_000n); for (let i = 0; i < 5; i++) { const t = c2.tranche({ extActive: 2n, owed: 5_000_000n, cash: 5_000_000n }); c2.ticket(t, { claim: 5_000_000n }); }
  const j = keeper(c2); await j.k.safeTick();
  assert.deepEqual([big.tickets.filter((x) => c2.bal(x.dest) > 0n).length, j.k.stats.claims, c2.sims.length, j.k.stats.failed], [24, 29, 12, 0]); assert.deepEqual(j.k.health(), { code: 0, reasons: [] });
});

test("earn: at most 40 token accounts in any 24 hours, not twice that around the end of a day (council r6)", async () => {
  const ch = new Chain(), H = 3_600_000, at: number[] = []; let now = 1e12; const { k } = keeper(ch, { now: () => now, minForAccount: undefined });
  const tick = async () => { const b = k.stats.atasCreated; await k.safeTick(); at.push(...Array(k.stats.atasCreated - b).fill(now)); now += 30_000; };
  settled(ch, Array(15).fill(2_000_000n), [], 30_000_000n, { ata: false }); for (let i = 0; i < 8; i++) await tick(); assert.equal(at.length, 15); now += 23 * H;
  for (let i = 0; i < 4; i++) settled(ch, Array(30).fill(2_000_000n), [], 60_000_000n, { ata: false }); (k as any).known = null;
  for (let i = 0; i < 240; i++) await tick();
  const most = () => Math.max(...at.map((a) => at.filter((x) => x >= a && x < a + 24 * H).length)); assert.ok(most() <= 40 && most() > 30, `${most()}`);
  now += 24 * H; const b = at.length; for (let i = 0; i < 40; i++) await tick(); assert.ok(at.length - b > 20, "the next day there is room again"); assert.ok(most() <= 40);
});

test("earn: a failed rescan keeps the tranches it knows; accounts of another program are nobody's batch", async () => {
  let now = 1e12; const ch = new Chain(), { tickets } = settled(ch, [5_000_000n], [], 5_000_000n), fake = settled(ch, [5_000_000n], [], 5_000_000n), { k } = keeper(ch, { now: () => now, discoverMs: 1 });
  await (k as any).tranches(); now += 1_000; ch.get(fake.t.cfg)!.owner = key();
  const scan = ch.conn.getProgramAccounts; ch.conn.getProgramAccounts = async (p: PublicKey, o: any) => { if (o.filters.length === 1) throw new Error("node is behind"); return scan(p, o); };
  assert.equal(await k.safeTick(), true); assert.equal(ch.bal(tickets[0].dest), 5_000_000n); assert.equal(ch.bal(fake.tickets[0].dest), 0n);
});

test("earn: a receipt of another program settles nothing; money above what is owed makes no claim worth more", async () => {
  const ch = new Chain(), odd = settled(ch, [5_000_000n], [], 5_000_000n), gift = settled(ch, [900_000n], [], 50_000_000n, { ata: false }), { k } = keeper(ch, { minForAccount: 1_000_000n });
  ch.get(odd.t.receipt)!.owner = key(); assert.equal(await k.safeTick(), true);
  assert.equal(k.stats.settled, 1); assert.equal(ch.bal(odd.tickets[0].dest), 0n);
  assert.deepEqual([k.stats.atasCreated, k.stats.left, ch.get(gift.tickets[0].dest) ?? null], [0, 1, null], "a claim of $0.90 with $50 in the account is still a claim of $0.90");
});

test("earn: the limits from the environment hold in a tick, also for sends that are not confirmed; sends keep their distance", async () => {
  const run = async (env: Record<string, string>, o: { claims: bigint[]; ata?: boolean; lost?: boolean }) => {
    const ch = new Chain(), { tickets } = settled(ch, o.claims, [], o.claims.reduce((a, b) => a + b, 0n), { ata: o.ata }); let at: number[] = [];
    const push = ch.conn.sendRawTransaction; ch.conn.sendRawTransaction = async (raw: Buffer) => { at.push(Date.now()); const r = await push(raw); if (o.lost) throw new Error("timeout"); return r; };
    const k = earnFromEnv({ env: { LEAN_EARN: "1", ...env }, stack, conn: ch.conn, payer, live: true, log: () => {} })!;
    Object.assign((k as any).o, { sendGapMs: 40 }); await k.safeTick(); return { ch, tickets, at };
  };
  const many = Array.from({ length: 20 }, () => 5_000_000n);
  for (const lost of [false, true]) { const { at } = await run({ LEAN_EARN_MAX_SENDS_PER_TICK: "3" }, { claims: many, lost }); assert.equal(at.length, 3, `lost ${lost}`); assert.ok(at[2] - at[1] >= 35 && at[1] - at[0] >= 35, "the gap"); }
  const small = await run({ LEAN_EARN_MIN_VALUE_FOR_ACCOUNT: "6000000" }, { claims: [5_000_000n, 7_000_000n], ata: false });
  assert.deepEqual(small.tickets.map((x) => small.ch.bal(x.dest)), [0n, 7_000_000n]);
});

test("earn: a batch that was worth paying is finished, its last tickets under the smallest value too (council r5)", async () => {
  let now = 1e12; const ch = new Chain(), claims = [...Array(44).fill(20_000_000n), 3_000n, 3_000n, 3_000n], { t, tickets } = settled(ch, claims, [], 880_009_000n);
  const { k } = keeper(ch, { now: () => now, minValue: undefined, minForAccount: undefined }); ch.patch(t.cfg, 648, 880_009_000n); // extCash: what the batch has received
  for (let i = 0; i < 3; i++) { await k.safeTick(); now += 30_000; }
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), claims); assert.equal(ch.cfg(t).extActive, 0n);
});

test("earn: a batch that had money and has none left is left alone: no ticket is closed for nothing", async () => {
  const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 0n, cash: 0n }), tickets = [20_000_000n, 3_000n].map((claim, i) => ch.ticket(t, { claim, ticketNo: BigInt(i + 1) })); ch.patch(t.cfg, 648, 880_009_000n);
  const { k } = keeper(ch, { minValue: undefined, minForAccount: undefined }); await k.safeTick();
  assert.equal(ch.sent.length, 0); assert.ok(tickets.every((x) => ch.get(x.key)));
});

test("earn: tries are limited for all tranches together, and the ones not served come first in the next tick (council r5)", async () => {
  let now = 1e12; const ch = new Chain();
  for (let i = 0; i < 60; i++) for (const x of settledOwned(ch, Array.from({ length: 8 }, () => key()), 3_000_000n).tickets) ch.refuse.set(x.key.toBase58(), 1011);
  const honest = settledOwned(ch, [key()], 3_000_000n).tickets[0], { k } = keeper(ch, { now: () => now });
  let ticks = 0; for (; ticks < 40 && ch.bal(honest.dest) === 0n; ticks++) { const was = ch.sims.length; await k.safeTick(); now += 30_000; assert.ok(ch.sims.length - was <= 36, `${ch.sims.length - was} tries in a tick`); }
  assert.ok(ticks <= 12, `${ticks} ticks`);
});

test("earn: a refusal that names no claim (the transaction as a whole) falls back to one claim at a time", async () => {
  const ch = new Chain(), { tickets } = settled(ch, [40n, 30n, 20n], [], 90n), sim = ch.conn.simulateTransaction;
  ch.conn.simulateTransaction = async (tx: Transaction) => { const r = await sim(tx); return ops(tx).includes("9+9") ? { value: { err: { InstructionError: [2, "ProgramFailedToComplete"] }, logs: [] } } : r; };
  const { k } = keeper(ch); await k.safeTick();
  assert.deepEqual(sentOps(ch), ["7", "9", "9", "9"]); assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [40n, 30n, 20n]); assert.equal(k.stats.failed, 0);
});

test("earn: a junior ticket that has to be materialised first goes alone", async () => {
  const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 60n, cash: 60n }); ch.patch(t.cfg, O.grpJRemSh, 1_000n); ch.patch(t.cfg, 576, 10n); ch.patch(t.cfg, O.grpJFill, 400n);
  const j = ch.ticket(t, { claim: 10n, cls: 1, state: 0, ticketNo: 3n }), a = ch.ticket(t, { claim: 30n }), b = ch.ticket(t, { claim: 20n, ticketNo: 2n });
  ch.token(getAssociatedTokenAddressSync(t.juniorMint, j.owner, true), j.owner, 0n, t.juniorMint);
  await keeper(ch).k.safeTick(); assert.deepEqual(sentOps(ch).sort(), ["11+9", "9+9"]); assert.deepEqual([j, a, b].map((x) => ch.bal(x.dest)), [10n, 30n, 20n]);
});

test("earn: the list of accounts is not read when cashTok covers what is owed; a stray with exactly as much as cashTok holds nothing", async () => {
  const ch = new Chain(), { tickets } = settled(ch, [60n, 40n], [], 100n); await keeper(ch).k.safeTick();
  assert.ok(!ch.calls.includes("getTokenAccountsByOwner")); assert.equal(ch.bal(tickets[1].dest), 40n);
  const c2 = new Chain(), t = c2.tranche({ extActive: 2n, owed: 100n, cash: 50n }), a = c2.ticket(t, { claim: 50n }), s = c2.token(key(), t.pda, 50n); c2.refuse.set(s.toBase58(), 17);
  await keeper(c2).k.safeTick(); assert.equal(c2.bal(a.dest), 50n);
});

test("earn: once cashTok covers what is owed the other strays are left alone; one with exactly as much as cashTok is a gift like the smaller ones", async () => {
  const ch = new Chain(), { strays } = settled(ch, [100n], [100n, 60n]); await keeper(ch).k.safeTick(); assert.deepEqual(sweepSources(ch.sent), [strays[0].toBase58()]);
  let now = 1e12; const c2 = new Chain(), t = c2.tranche({ extActive: 1n, owed: 1_000n, cash: 100n }), s = c2.token(key(), t.pda, 100n), { k } = keeper(c2, { now: () => now }); c2.ticket(t, { claim: 1_000n });
  await k.safeTick(); assert.equal(c2.bal(t.cashTok), 200n);
  c2.patch(s, 64, 200n); await k.safeTick(); assert.equal(k.stats.sweeps, 1); now += 600_000; await k.safeTick(); assert.equal(k.stats.sweeps, 2);
});

test("earn: tickets refused before do not go into a transaction with others: with few tries the good one is still paid", async () => {
  let now = 1e12; const ch = new Chain(), { t, tickets } = settled(ch, [40n, 30n, 20n, 10n], [], 100n); for (const x of tickets.slice(1)) ch.refuse.set(x.key.toBase58(), 1011); ch.refuse.set(tickets[0].dest.toBase58(), 999);
  const { k } = keeper(ch, { now: () => now }); await k.safeTick(); assert.equal(k.stats.claims, 0); ch.refuse.delete(tickets[0].dest.toBase58());
  const good = ch.ticket(t, { claim: 5n, ticketNo: 9n }); now += 60_000; const from = ch.sims.length; await k.safeTick();
  assert.equal(ch.bal(good.dest), 5n); assert.ok(ch.sims.slice(from).every((x) => ops(x) === "9"), ch.sims.slice(from).map(ops).join(" "));
});

test("earn: a cashTok that is not a token account holds no money", async () => {
  const ch = new Chain(), { t } = settled(ch, [100n], [], 100n); ch.set(t.cashTok, key(), Buffer.from(ch.get(t.cashTok)!.data));
  await keeper(ch).k.safeTick(); assert.ok(ch.calls.includes("getTokenAccountsByOwner")); assert.equal(ch.sent.length, 0);
});

test("earn: what a sweep brings in counts at once, also for an owner without an account", async () => {
  const ch = new Chain(), { tickets } = settled(ch, [100_000_000n], [100_000_000n], 0n, { ata: false });
  await keeper(ch, { minForAccount: undefined }).k.safeTick(); assert.equal(ch.bal(tickets[0].dest), 100_000_000n);
});

test("earn: twenty thousand equal strays do not stop the process", async () => {
  for (const [cash, amount] of [[500_000_000n, 1n], [0n, 50_000n]] as const) {
    const ch = new Chain(), t = ch.tranche({ extActive: 2n, owed: 1_000_000_000n, cash }), a = ch.ticket(t, { claim: 1_000_000_000n });
    const list = ch.conn.getTokenAccountsByOwner.bind(ch.conn), real = PublicKey.prototype.toBase58; let names = -1;
    for (let i = 0; i < 20_000; i++) { const s = ch.token(new PublicKey(Uint8Array.from({ length: 32 }, (_, j) => (j < 4 ? (i >> (8 * j)) & 255 : 7))), t.pda, amount); if (!cash) ch.refuse.set(s.toBase58(), 17); }
    ch.conn.getTokenAccountsByOwner = async (...x: any[]) => { const r = await (list as any)(...x); names = 0; return r; };
    PublicKey.prototype.toBase58 = function () { if (names >= 0) names++; return real.call(this); };
    try { await keeper(ch).k.safeTick(); } finally { PublicKey.prototype.toBase58 = real; }
    if (cash) assert.ok(ch.bal(a.dest) >= cash); assert.ok(ch.sims.length < 40, `${ch.sims.length} tries`); assert.ok(names < 2_000, `${names} keys written out after the read`);
  }
});

test("earn: the alarm about the payer ends when there is no batch left to pay", async () => {
  const ch = new Chain(), { t } = settled(ch, [6_000_000n], [6_000_000n]); ch.sol = 1_000;
  const { k } = keeper(ch); await k.safeTick(); assert.equal(k.health().code, 1);
  ch.patch(t.cfg, O.extActive, 0n); ch.patch(t.cfg, O.pvQueued, 0n); await k.safeTick(); assert.deepEqual(k.health(), { code: 0, reasons: [] });
});

/** requests that carry `op` fail without a word from the program while `n` lasts */
const lose = (ch: Chain, op: string, n: number) => { const sim = ch.conn.simulateTransaction; ch.conn.simulateTransaction = async (tx: Transaction) => { if (ops(tx).split("+").includes(op) && n-- > 0) throw new Error("429 Too Many Requests"); return sim(tx); }; };

test("earn: while the batch's money is out and its sweep fails, the settle is not recorded: no claim can close a ticket for nothing (council r7)", async () => {
  let now = 1e12; const ch = new Chain(), { t, tickets } = settled(ch, [60n, 40n], [100n]), { k } = keeper(ch, { now: () => now });
  lose(ch, "10", 2); await k.safeTick();
  assert.deepEqual(sentOps(ch), [], "not even CloseBatch"); assert.equal(ch.cfg(t).extActive, 0n); assert.match(k.health().reasons.join(), /claims held/);
  now += 30_000; await k.safeTick();
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n], "all of it at the next tick"); assert.equal(k.health().code, 0);
});

test("earn: a request lost once does not cost the batch a tick; one that is lost for ever is tried less and less (council r7)", async () => {
  let now = 1e12; const ch = new Chain(), { tickets } = settled(ch, [60n, 40n], [100n]);
  lose(ch, "10", 1); await keeper(ch).k.safeTick(); assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
  const c2 = new Chain(); settled(c2, [60n, 40n], [100n]); const { k } = keeper(c2, { now: () => now }); let tries = 0; const at: number[] = [];
  c2.conn.simulateTransaction = async () => { tries++; throw new Error("429 Too Many Requests"); };
  for (let i = 0; i < 40; i++) { const n = tries; await k.safeTick(); if (tries > n) at.push(i); now += 30_000; }
  assert.deepEqual(at.slice(0, 4), [0, 1, 2, 3]); assert.ok(at.length <= 7, at.join()); assert.equal(c2.sent.length, 0);
  // a gift that is lost is not urgent
  const c3 = new Chain(); settled(c3, [60n, 40n], [20n], 80n); lose(c3, "10", 1); now = 1e12; const g = keeper(c3, { now: () => now }).k; await g.safeTick(); assert.deepEqual(sentOps(c3), ["7"]);
});

test("earn: a list of accounts from before the settle is not used: neither idle nor claims on it (council r7)", async () => {
  for (const how of ["old answer", "refused", "refused by code"]) for (const crumbs of [0n, 20_000n]) for (const n of [1, 3]) {
    const ch = new Chain(), { t, tickets } = settled(ch, [60_000_000n, 40_000_000n], [100_000_000n], crumbs), { k } = keeper(ch, { minValue: undefined });
    ch.patch(t.cfg, O.extActive, 0n); let late = n; const list = ch.conn.getTokenAccountsByOwner, asked: any[] = [];
    ch.conn.getTokenAccountsByOwner = async (o: PublicKey, f: any, opt: any) => {
      asked.push(opt?.minContextSlot); if (late-- <= 0) return list(o, f);
      if (how === "old answer") return { context: { slot: ch.slot - 1 }, value: [] };
      throw how === "refused" ? new Error("failed to get token accounts: Minimum context slot has not been reached") : Object.assign(new Error("failed"), { code: -32016 });
    };
    await k.safeTick(); const why = `${how} ${crumbs} ${n}`;
    if (n === 3) { assert.deepEqual([sentOps(ch), k.stats.tickErrors, k.stats.worthless], [[], 1, 0], why); await k.safeTick(); }
    assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60_000_000n, 40_000_000n], why); assert.ok(asked.every((x) => x === ch.slot), why);
  }
  const ch = new Chain(); settled(ch, [60n], [60n]); let n = 0; ch.conn.getTokenAccountsByOwner = async () => { n++; throw new Error("503 Service Unavailable"); };
  await keeper(ch).k.safeTick(); assert.equal(n, 1, "another error is not asked again");
});

test("earn: the three accounts of a tranche come from one read, and its list is as new as that read (council r7)", async () => {
  const ch = new Chain(), all = Array.from({ length: 40 }, () => settled(ch, [60n], [60n])), sizes: number[] = [], get = ch.conn.getMultipleAccountsInfoAndContext, seen = new Map<string, number>(), asked = new Map<string, number>();
  ch.conn.getMultipleAccountsInfoAndContext = async (ks: PublicKey[]) => { ch.slot += 7; sizes.push(ks.length); for (const x of ks) seen.set(x.toBase58(), ch.slot); return get(ks); };
  const list = ch.conn.getTokenAccountsByOwner; ch.conn.getTokenAccountsByOwner = async (o: PublicKey, f: any, opt: any) => { asked.set(o.toBase58(), opt.minContextSlot); return list(o, f); };
  await keeper(ch, { maxSendsPerTick: 256 }).k.safeTick();
  assert.deepEqual(sizes.slice(0, 2), [99, 21]); for (const x of all) assert.equal(asked.get(x.t.pda.toBase58()), seen.get(x.t.cfg.toBase58()));
});

test("earn: what the batch BEFORE this one received does not count for this one (council r7)", async () => {
  // read before the settle was recorded; a stranger records it and it is final before our Sweep, which this program then refuses (1113)
  const ch = new Chain(); ch.oldSweepRule = true; const { t, tickets } = settled(ch, [60_000_000n, 40_000_000n], [100_000_000n], 1_000_000n); ch.patch(t.cfg, O.extCash, 300_000_000n);
  const sim = ch.conn.simulateTransaction; let first = true;
  ch.conn.simulateTransaction = async (tx: Transaction) => { if (first) { first = false; ch.patch(t.cfg, O.extCap, 100_000_000n); ch.patch(t.cfg, O.extSharesRem, 100_000_000n); ch.patch(t.cfg, O.extCash, 1_000_000n); ch.patch(t.cfg, O.extActive, 2n); } return sim(tx); };
  const { k } = keeper(ch); await k.safeTick();
  assert.deepEqual([ch.sent.length, tickets.map((x) => !!ch.get(x.key))], [0, [true, true]]); assert.match(k.health().reasons.join(), /Upgrade Earn/);
  // the same old figure does not make a batch with crumbs worth a fee
  const c2 = new Chain(), e = settled(c2, [60_000_000n], [], 9n); c2.patch(e.t.cfg, O.extCash, 300_000_000n); const w = keeper(c2, { minValue: undefined }).k; await w.safeTick();
  assert.deepEqual([c2.sent.length, w.stats.worthless], [0, 1]);
});

test("earn: a cash account that is no token account at the second look in a tick holds nothing (council r7)", async () => {
  const ch = new Chain(), a = settled(ch, Array(60).fill(5n), [], 300n), get = ch.conn.getMultipleAccountsInfo; let looks = 0;
  settled(ch, [5n], [], 5n);
  ch.conn.getMultipleAccountsInfo = async (ks: PublicKey[]) => { const r = await get(ks), i = ks.findIndex((x) => x.equals(a.t.cashTok)); if (i >= 0 && ++looks === 2) r[i] = { ...r[i]!, data: Buffer.alloc(10) }; return r; };
  const { k } = keeper(ch); assert.equal(await k.safeTick(), true, "no error"); assert.equal(looks, 2);
  for (let i = 0; i < 4; i++) await k.safeTick(); assert.ok(a.tickets.every((x) => ch.bal(x.dest) === 5n));
});

test("earn: the send cap per tick goes to the largest stray first, and claims wait for the rest", async () => {
  let now = 1e12; const ch = new Chain();
  const { t, tickets, strays } = settled(ch, [100n], [1n, 98n, 1n]);
  const { k } = keeper(ch, { maxSendsPerTick: 1, now: () => (now += 600_000) });
  await k.safeTick();
  assert.deepEqual(sweepSources(ch.sent), [strays[1].toBase58()]);
  assert.equal(ch.bal(t.cashTok), 98n);
  assert.equal(ch.bal(tickets[0].dest), 0n);
  for (let i = 0; i < 3; i++) await k.safeTick();
  assert.equal(ch.bal(tickets[0].dest), 100n);
});

test("earn: DRY simulates and sends nothing", async () => {
  const ch = new Chain();
  settled(ch, [60n], [60n]);
  const { k } = keeper(ch, { live: false });
  await k.safeTick();
  assert.ok(ch.sims.length > 0);
  assert.equal(ch.sent.length, 0);
});

// ---------------------------------------------------------------- the switch and the keeper wiring
const stack = { programs: { earn_tranche: { id: PROGRAM.toBase58() } }, mint: MINT.toBase58() };
const untouchable = () => new Proxy({}, { get: (_t, p) => { throw new Error(`touched ${String(p)}`); } });
const relayCfg = () => loadLeanConfig({ cluster: "devnet", percolator: key().toBase58(), dex: key().toBase58(), markets: { X: { market: key().toBase58() } },
  feedRelay: { program: key().toBase58(), markets: [{ name: "X", symbol: "X", cfg: key().toBase58(), market: key().toBase58() }] } }, { LEAN_ROLE: "relay" });

test("earn: switched off (unset, 0, off) there is no job: no connection and no manifest access, no reads", () => {
  for (const v of [undefined, "", "0", "off", "false", "no", "FALSE", "2", "10", "none", "only", "maybe", "$LEAN_EARN"]) assert.equal(earnFromEnv({ env: { LEAN_EARN: v }, stack: untouchable(), conn: untouchable() as any, payer, live: true }), null);
  const ch = new Chain();
  const lk = new LeanKeeper({ cfg: relayCfg(), conn: ch.conn, payer, live: false, env: {}, stack, log: () => {} });
  assert.equal(lk.earn, null);
  assert.equal(ch.calls.length, 0);
});

test("earn: LEAN_EARN=1 in the relay role runs the job inside the keeper and reports it in health; the rc role does not", async () => {
  const lk = new LeanKeeper({ cfg: relayCfg(), conn: new Chain().conn, payer, live: false, env: { LEAN_EARN: "1" }, stack, log: () => {} });
  assert.ok(lk.earn);
  assert.equal(lk.earn.program.toBase58(), PROGRAM.toBase58());
  let ran = 0;
  lk.earn.run = async () => { ran++; }; lk.liquidator.run = async () => {}; lk.relay!.run = async () => {};
  await lk.run(new AbortController().signal);
  assert.equal(ran, 1);
  lk.earn.alarms.set("abc:claim", "1 claim(s) fail");
  const h = lk.health();
  assert.ok(h.code >= 1);
  assert.ok(h.reasons.some((r) => r.startsWith("earn abc")));
  assert.ok(h.earn);
  const rc = new LeanKeeper({ cfg: { ...relayCfg(), role: "rc" }, conn: new Chain().conn, payer, live: false, env: { LEAN_EARN: "1" }, stack, log: () => {} });
  assert.equal(rc.earn, null);
});

test("earn: the switch needs a stack manifest; a stack without EarnTranche leaves the job off", () => {
  const a = { env: { LEAN_EARN: "1" }, conn: {} as any, payer, live: true };
  assert.throws(() => earnFromEnv({ ...a, stack: undefined }), /LEAN_STACK_MANIFEST/);
  assert.equal(earnFromEnv({ ...a, stack: { programs: { earn_tranche: { id: "NOT_DEPLOYED" } } } }), null);
});

test("tx: the program's answer behind a long text of a proxy is kept, and the transaction is not sent again", async () => {
  const tx = { sig: "s", raw: Buffer.alloc(1), blockhash: "b", lastValid: 1, signedAtMs: 0, sends: 0, sendErrors: 0, lastSendError: null, stopResend: false } as SignedTx;
  await pushTx({ sendRawTransaction: async () => { throw new Error("upstream node said ".repeat(30) + "Transaction simulation failed: Error processing Instruction 3: custom program error: 0x3f5"); } } as never, tx, true);
  assert.match(tx.lastSendError ?? "", /Instruction 3: custom program error: 0x3f5$/); assert.equal(tx.stopResend, true);
});
