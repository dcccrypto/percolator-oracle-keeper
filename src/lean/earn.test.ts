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
import { TICKET_SIZE, TRANCHE_CFG_SIZE, deriveTranchePda, parseCfg, parseTicket } from "./vendor/companions/earn-tranche.ts";
import { MAGIC_PVREC, PV_RECEIPT_SIZE, PvRecOff } from "./vendor/percolator-cli/lean/percolator-vault.ts";
import { EarnKeeper, earnFromEnv, type EarnOptions } from "./earn.ts";
import { LeanKeeper } from "./keeper.ts";
import { loadLeanConfig } from "./config.ts";

const key = () => Keypair.generate().publicKey;
const PROGRAM = key(), PV = key(), MINT = key();
const w64 = (b: Buffer, o: number, v: bigint) => b.writeBigUInt64LE(v, o);
const r64 = (b: Buffer, o: number) => b.readBigUInt64LE(o);
const O = { grpSeqS: 528, grpSeqJ: 536, grpJRemSh: 568, pvQueued: 608, exitCapExp: 616, extActive: 624, extOpen: 632, extCap: 664, cashTok: 688, grpJFill: 728 } as const;

interface Acc { owner: PublicKey; data: Buffer }
interface Tr { cfg: PublicKey; receipt: PublicKey; cashTok: PublicKey; pda: PublicKey; juniorMint: PublicKey }

class Chain {
  accounts = new Map<string, Acc>();
  calls: string[] = [];
  sims: Transaction[] = [];
  sent: Transaction[] = [];
  /** account (base58) -> custom error for any transaction that names it */
  refuse = new Map<string, number>();
  /** the program before the 23 Dec change: a Sweep of a final batch is 1113 */
  oldSweepRule = false;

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
    const d = Buffer.alloc(TICKET_SIZE); d.writeUInt32LE(0x544b5445, 0); d[4] = o.cls ?? 0; d[5] = o.state ?? 0; t.cfg.toBuffer().copy(d, 8); owner.toBuffer().copy(d, 40);
    w64(d, 72, 1_000n); w64(d, 80, o.claim); w64(d, 104, o.claim); w64(d, 112, o.ticketNo ?? 1n);
    this.set(k, PROGRAM, d);
    this.patch(t.cfg, O.extOpen, r64(this.get(t.cfg)!.data, O.extOpen) + 1n);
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
        w64(c, O.extActive, 1n); w64(c, O.extCap, r64(c, O.exitCapExp)); w64(c, O.pvQueued, 0n); w64(c, O.exitCapExp, 0n); return true;
      };
      const settleFinal = (cashTok: PublicKey) => { if (ext() === 1n && this.bal(cashTok) >= r64(c, O.extCap)) w64(c, O.extActive, 2n); };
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
        w64(c, O.extOpen, r64(c, O.extOpen) - 1n);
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
    getTokenAccountsByOwner: async (owner: PublicKey, f: { mint: PublicKey }) => {
      this.calls.push("getTokenAccountsByOwner");
      return { value: [...this.accounts].filter(([, a]) => a.owner.equals(TOKEN_PROGRAM_ID) && a.data.subarray(0, 32).equals(f.mint.toBuffer()) && a.data.subarray(32, 64).equals(owner.toBuffer()))
        .map(([k, a]) => ({ pubkey: new PublicKey(k), account: this.info(a) })) };
    },
    getLatestBlockhash: async () => { this.calls.push("getLatestBlockhash"); return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }; },
    simulateTransaction: async (tx: Transaction) => { this.calls.push("simulateTransaction"); this.sims.push(tx); return { value: { err: this.dry(() => this.run(tx.instructions)), logs: [] } }; },
    sendRawTransaction: async (raw: Buffer) => { this.calls.push("sendRawTransaction"); const tx = Transaction.from(raw); this.sent.push(tx); assert.equal(this.run(tx.instructions), null, "a sent transaction must succeed"); return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
    getMinimumBalanceForRentExemption: async (n: number) => { this.calls.push("getMinimumBalanceForRentExemption"); assert.equal(n, 165); return 2_039_280; },
    getEpochInfo: async () => ({ blockHeight: 1, absoluteSlot: 1 }),
  };
}

const payer = Keypair.generate();
function keeper(ch: Chain, o: Partial<EarnOptions> = {}) {
  const lines: string[] = [];
  const k = new EarnKeeper({ conn: ch.conn, payer, program: PROGRAM, quoteMint: MINT, live: true, sendGapMs: 0, log: (l) => lines.push(l), ...o });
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
  assert.deepEqual(sentOps(ch), ["10", "9", "9"]);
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
  assert.deepEqual(sentOps(ch), ["7", "9", "9"]);
  assert.deepEqual(sweepSources(ch.sims), []);
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
  assert.equal(k.stats.reconciles, 1);
});

test("earn: a final batch pays every launched ticket of its tranche, and no other ticket", async () => {
  const ch = new Chain();
  const t = ch.tranche({ extActive: 2n, owed: 100n, cash: 100n }), other = ch.tranche();
  const a = ch.ticket(t, { claim: 30n, ticketNo: 1n }), b = ch.ticket(t, { claim: 30n, ticketNo: 2n, state: 1 }), c = ch.ticket(t, { claim: 40n, ticketNo: 100n, cls: 1, state: 1 });
  const unlaunched = ch.ticket(t, { claim: 5n, ticketNo: 101n }), foreign = ch.ticket(other, { claim: 5n });
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["9", "9", "9"]);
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
  const bad = settled(ch, [10n], [], 10n), good = settled(ch, [20n], [], 20n);
  const orig = ch.conn.getTokenAccountsByOwner;
  ch.conn.getTokenAccountsByOwner = async (o: PublicKey, f: any) => { if (o.equals(bad.t.pda)) throw new Error("node is behind"); return orig(o, f); };
  const { k } = keeper(ch);
  assert.equal(await k.safeTick(), false);
  assert.equal(ch.bal(good.tickets[0].dest), 20n);
  assert.equal(ch.bal(bad.tickets[0].dest), 0n);
});

test("earn: claims are held while a stray account is not swept and cashTok is short; another stray is still swept", async () => {
  const ch = new Chain();
  const { t, tickets, strays } = settled(ch, [60n, 40n], [90n, 10n]);
  ch.refuse.set(strays[0].toBase58(), 17);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.equal(ch.bal(t.cashTok), 10n, "the other stray is in");
  assert.deepEqual(sentOps(ch), ["10"]);
  assert.ok(ch.sims.every((s) => !ops(s).includes("9")), "no claim is even tried");
  assert.match(k.health().reasons.join(), /claims held: 1 stray/);
  ch.refuse.clear();
  await k.safeTick();
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
  assert.equal(k.health().code, 0);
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
  assert.deepEqual(sentOps(ch), ["9", "9"]);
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

test("earn: not final yet (1112): one claim is simulated, nothing is sent; paid once the money is there", async () => {
  const ch = new Chain();
  const { t, tickets } = settled(ch, [60n, 40n], [], 80n);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["7"]);
  assert.equal(ch.sims.filter((s) => ops(s) === "9").length, 1);
  assert.match(k.health().reasons.join(), /waiting for its cash/);
  ch.patch(t.cashTok, 64, 100n);
  await k.safeTick();
  assert.deepEqual(tickets.map((x) => ch.bal(x.dest)), [60n, 40n]);
});

test("earn: a junior ticket of a partially launched group is materialised in the same transaction", async () => {
  const ch = new Chain();
  const t = ch.tranche({ extActive: 2n, owed: 10n, cash: 10n });
  ch.patch(t.cfg, O.grpJRemSh, 1_000n); ch.patch(t.cfg, O.grpJFill, 400n);
  const a = ch.ticket(t, { claim: 10n, cls: 1 });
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
  const has = ch.ticket(t, { claim: 4n, ticketNo: 4n });
  const { k } = keeper(ch, { maxAtaPerTick: 2 });
  await k.safeTick();
  assert.deepEqual(sentOps(ch), ["7", "ata+9", "ata+9", "9"]);
  assert.deepEqual([...tickets, has].map((x) => ch.bal(x.dest)), [1n, 2n, 0n, 4n]);
  assert.match(k.health().reasons.join(), /wait for a token account/);
  await k.safeTick();
  assert.equal(ch.bal(tickets[2].dest), 3n);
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
    await k.safeTick();
    assert.deepEqual(k.health(), { code: 0, reasons: [] });
  }
});

test("earn: a junior owner who gave both accounts away gets the shares and the money in two new accounts", async () => {
  const ch = new Chain(), thief = key();
  const t = ch.tranche({ extActive: 2n, owed: 10n, cash: 10n });
  ch.patch(t.cfg, O.grpJRemSh, 1_000n); ch.patch(t.cfg, O.grpJFill, 400n);
  const a = ch.ticket(t, { claim: 10n, cls: 1 }), jAta = getAssociatedTokenAddressSync(t.juniorMint, a.owner, true);
  ch.token(a.dest, thief, 0n); ch.token(jAta, thief, 0n, t.juniorMint);
  const { k } = keeper(ch);
  await k.safeTick();
  assert.deepEqual(paidTo(ch, a.owner).map((x) => x.amount), [10n]);
  assert.equal(paidTo(ch, a.owner, t.juniorMint).length, 1);
  assert.equal(ch.sent[0].signatures.length, 3);
  assert.equal(k.stats.failed, 0);
});

test("earn: two tickets of an owner with an unusable account: each is paid, and new accounts count against the cap per tick", async () => {
  const ch = new Chain(), owner = key();
  const t = ch.tranche({ extActive: 2n, owed: 6n, cash: 6n });
  for (const n of [1n, 2n, 3n]) ch.ticket(t, { claim: n, ticketNo: n, owner });
  ch.token(getAssociatedTokenAddressSync(MINT, owner, true), key(), 0n);
  const { k } = keeper(ch, { maxAtaPerTick: 2 });
  await k.safeTick();
  assert.equal(ch.sent.length, 2);
  await k.safeTick();
  assert.deepEqual(paidTo(ch, owner).map((x) => x.amount).sort(), [1n, 2n, 3n]);
  const poor = new Chain(), { tickets: [x] } = settled(poor, [7n], [], 7n);
  poor.token(x.dest, key(), 0n);
  const { k: k2 } = keeper(poor, { spendOk: () => false });
  await k2.safeTick();
  assert.deepEqual(paidTo(poor, x.owner), [], "no rent with a critical payer balance");
});

test("earn: with a critical payer balance no token account is created", async () => {
  const ch = new Chain();
  const { t, tickets } = settled(ch, [1n], [], 5n, { ata: false });
  const has = ch.ticket(t, { claim: 4n, ticketNo: 2n });
  const { k } = keeper(ch, { spendOk: () => false });
  await k.safeTick();
  assert.equal(ch.get(tickets[0].dest), undefined);
  assert.equal(ch.bal(has.dest), 4n);
});

test("earn: the send cap per tick goes to the largest stray first, and claims wait for the rest", async () => {
  const ch = new Chain();
  const { t, tickets, strays } = settled(ch, [100n], [1n, 98n, 1n]);
  const { k } = keeper(ch, { maxSendsPerTick: 1 });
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
  for (const v of [undefined, "", "0", "off"]) assert.equal(earnFromEnv({ env: { LEAN_EARN: v }, stack: untouchable(), conn: untouchable() as any, payer, live: true }), null);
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
