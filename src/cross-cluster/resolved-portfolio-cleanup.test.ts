/**
 * B12 cleanup on the P3 FINAL wrapper b2b2559e: permissionless CloseResolved
 * + ClosePortfolio(owner at [3]) for every materialized portfolio on a
 * Resolved market, before stake tag 29. Gated so it is a no-op on 6377376a
 * (Custom(8) Unauthorized). PDA owners (NFT escrow, LP-vault registry) are
 * skipped so their rent is not stranded (security B12 review).
 *
 * Real bytes: SOL market (resolved by patching the mode byte) and a real SOL
 * trader portfolio (id 4, sequence 5, epoch 0, owner HbCNkGon…).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { deriveLpBackingLedger, deriveLpVaultRegistry, deriveMarketVaultAccounts, deriveStakePool, parsePortfolioV17, parseWrapperConfigV17, LAYOUTS_BY_VERSION } from "@percolatorct/sdk";
import {
  buildClosePortfolioIx,
  buildCloseResolvedIx,
  classifyCleanupProbe,
  buildClaimResolvedPayoutTopupIx,
  cleanupResolvedPortfolios,
  closeFinalizedReceiptPortfolios,
  CleanupState,
  receiptOpen,
  RESOLVED_RECEIPT_OFF,
  encodeClosePortfolio,
  encodeCloseResolved,
  decodePositionNft,
  deriveNftRegistry,
  deriveVaultLpState,
  nftEscrowAuthority,
  ownerAta,
  pdaGraceLeft,
  pdaOwnerKind,
  formatCleanupWhy,
  isEngineLockActiveError,
  ENGINE_LOCK_ACTIVE,
} from "./resolved-portfolio-cleanup.ts";
import type { CleanupConfig, CleanupConnection } from "./resolved-portfolio-cleanup.ts";
import { TerminalInsuranceState, windDownOnce } from "./terminal-insurance.ts";
import type { TerminalConnection, TerminalInsuranceConfig } from "./terminal-insurance.ts";
import { nonComputeBudgetCompiled } from "./test-ix.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (n: string): Buffer => Buffer.from(readFileSync(join(here, "__fixtures__", `${n}.b64`), "utf8").trim(), "base64");
const WRAPPER = new PublicKey("GnwdeQrAh4qzChJeVLrM21CXXWC1akjLH3DiijwzEEYZ");
const NFT = new PublicKey("CNGBPZRALk9Xu8BdgWNyrLJ7daQ9eJYFf1GnEEC7YCU3");
const STAKE = new PublicKey("GCHhcgwPyrai8SWHEVWw3odedguFXEtJobNnWSfWBCU3");
const SOL = new PublicKey("AzagguvrWmRgcBpsKuqomW7Yb1YUUd6UzcrkiRsqdhr");
const KEEPER = Keypair.generate();
const MINT = parseWrapperConfigV17(new Uint8Array(fx("sol-market-v18-fees"))).collateralMint;
const TRADER = parsePortfolioV17(new Uint8Array(fx("sol-trader-portfolio-v18")));
/** A wallet (on-curve) owner for the ordinary closable case. The raw SOL trader fixture is NFT-escrowed. */
const WALLET = Keypair.generate().publicKey;
const GRACE = 216_000n;
const RESOLVED_AT = 500_000_000n;
const IN_GRACE = { nowSlot: RESOLVED_AT + GRACE - 1n, resolvedSlot: RESOLVED_AT };
const AFTER_GRACE = { nowSlot: RESOLVED_AT + GRACE, resolvedSlot: RESOLVED_AT };
const CUCFG: CleanupConfig = { wrapperProgramId: WRAPPER, nftProgramId: NFT, maxPerCycle: 8, maxAtaCreatesPerCycle: 4, pdaGraceSlots: GRACE, probeTtlMs: 3_600_000, confirm: { statusRetries: 1, statusRetryDelayMs: 0 }, now: () => 0 };

/**
 * An EMPTY portfolio derived from real bytes: the real CATE flat portfolio (no
 * legs, pnl 0) with its capital zeroed where the SDK decoder reads it; owner set.
 */
function emptyPortfolio(owner: PublicKey): Buffer {
  const b = Buffer.from(fx("cate-flat-portfolio-v18"));
  // capital u128 @ 148 = the SDK decoder's PF_CAPITAL_OFF (header 16 + provenance 100 + 32).
  assert.ok(parsePortfolioV17(new Uint8Array(b)).capital > 0n);
  b.fill(0, 148, 164);
  owner.toBuffer().copy(b, 80);
  owner.toBuffer().copy(b, 116);
  const p = parsePortfolioV17(new Uint8Array(b));
  assert.equal(p.capital, 0n); assert.equal(p.pnl, 0n); assert.equal(p.activeBitmap, 0n); assert.ok(p.owner.equals(owner));
  return b;
}
const ESCROWED_CLAIM_PF = new PublicKey("2TRPacVc3N4fbJfqP1WFzLyNFwhkDuxP6CusEh12nj8N"); // real devnet, 2026-09-30
/** Literal values read from live devnet 2026-09-30 for record 4rHXEHHD… (independent of the decoder under test). */
const ESCROW_NFT_MINT = "2Zf7YvBLvy5qCVpKJtXjRdhpy1CmTuLdDBfCQCuCpGiM";
const ESCROW_NFT_HOLDER = "G6RtYRnVc1XjwY7ncQoFuTcZCbYPCgm3yh1ZrW5fh1sE";
/** The trader portfolio with its owner (both copies, @80 and @116) replaced. */
function withOwner(owner: PublicKey): Buffer {
  const b = Buffer.from(fx("sol-trader-portfolio-v18"));
  owner.toBuffer().copy(b, 80);
  owner.toBuffer().copy(b, 116);
  return b;
}

type Sim = { err: unknown; logs?: string[] };
/**
 * `chunks`: how many chunk calls (a lone CloseResolved, or VaultLpSettleResolved(0)) make
 * progress before the close is fully advanced. A chunk simulation returns the watched
 * portfolio's post-state: a new value per landed chunk, then unchanged (= no progress).
 */
function cconn(portfolios: Array<{ pubkey: PublicKey; data: Buffer }>, reply: (tags: number[], keys: string[]) => Sim, opts: { ataExists?: boolean; vaultLp?: { state: Buffer; registry: Buffer }; nftRecords?: Array<{ pubkey: PublicKey; data: Buffer }>; chunks?: number; postOf?: (address: string) => Buffer | undefined } = {}) {
  const calls = { sims: [] as number[][], sent: [] as number[][], simKeys: [] as string[][], sentKeys: [] as string[][], sentTag8: [] as Buffer[], chunkSends: 0 };
  const totalChunks = opts.chunks ?? 1;
  const isChunk = (t: number[]) => (t.includes(30) && !t.includes(8)) || t.includes(101);
  const tagsOf = (tx: VersionedTransaction): number[] =>
    nonComputeBudgetCompiled(tx.message.compiledInstructions, tx.message.staticAccountKeys).map((ix) => {
      const pid = tx.message.staticAccountKeys[ix.programIdIndex].toBase58();
      if (pid === WRAPPER.toBase58()) return ix.data[0] === 101 ? (ix.data[1] === 1 ? 1011 : 101) : ix.data[0];
      return pid.startsWith("ATok") ? -1 : -2;
      // 101 = VaultLpSettleResolved; -1 = ATA create
    });
  const conn = {
    async getProgramAccounts(program: PublicKey) {
      if (program.equals(NFT)) return (opts.nftRecords ?? []).map((r) => ({ pubkey: r.pubkey, account: { data: r.data, owner: NFT, lamports: 1, executable: false } }));
      return portfolios.map((p) => ({ pubkey: p.pubkey, account: { data: p.data, owner: WRAPPER, lamports: 67_000_000, executable: false } }));
    },
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      return keys.map((k) => {
        const pf = portfolios.find((p) => p.pubkey.equals(k));
        if (pf) return { data: pf.data, owner: WRAPPER, lamports: 67_000_000, executable: false };
        if (k.equals(deriveVaultLpState(WRAPPER, SOL))) return opts.vaultLp ? { data: opts.vaultLp.state, owner: WRAPPER, lamports: 1, executable: false } : null;
        return opts.ataExists === false ? null : { data: Buffer.alloc(165), owner: WRAPPER, lamports: 1, executable: false };
      });
    },
    async getAccountInfo() { return opts.vaultLp ? { data: opts.vaultLp.registry, owner: WRAPPER, lamports: 1, executable: false } : null; },
    async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9 }; },
    async simulateTransaction(tx: VersionedTransaction, o?: { accounts?: { addresses: string[] } }) {
      const t = tagsOf(tx); calls.sims.push(t);
      calls.simKeys.push(tx.message.staticAccountKeys.map((k) => k.toBase58()));
      const r = reply(t, tx.message.staticAccountKeys.map((k) => k.toBase58()));
      const accounts = o?.accounts
        ? o.accounts.addresses.map((a) => ({ data: [(opts.postOf?.(a) ?? Buffer.alloc(64, Math.min(calls.chunkSends + 1, totalChunks))).toString("base64"), "base64"] }))
        : undefined;
      return { context: { slot: 1 }, value: { err: r.err, logs: r.logs ?? [], accounts } };
    },
    async sendRawTransaction(raw: Buffer) {
      const tx = VersionedTransaction.deserialize(raw);
      calls.sent.push(tagsOf(tx));
      calls.sentKeys.push(tx.message.staticAccountKeys.map((k) => k.toBase58()));
      if (isChunk(tagsOf(tx))) calls.chunkSends++;
      for (const ix of tx.message.compiledInstructions) if (ix.data[0] === 8 && ix.data.length === 25) calls.sentTag8.push(Buffer.from(ix.data));
      return "5ig1111111111111111111111111111111111111111111111111111111111111"; },
    async confirmTransaction() { return { context: { slot: 2 }, value: { err: null } }; },
    async getSignatureStatuses() { return { context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }] }; },
  };
  return { conn: conn as unknown as CleanupConnection, calls };
}
const PF = (k?: PublicKey) => k ?? Keypair.generate().publicKey;
/** Probe = a lone tag 8 (first sim). P3 answers it with an engine error on a non-empty portfolio. */
const p3 = (rest: (tags: number[], keys: string[]) => Sim) => {
  let n = 0;
  return (t: number[], keys: string[]): Sim => (n++ === 0 ? { err: { InstructionError: [1, { Custom: 61 }] } } : rest(t, keys));
};

describe("wire and accounts, checked against b2b2559e", () => {
  it("ClosePortfolio = [8][portfolio_id][expected_sequence][position_epoch] (25 B, u64 LE)", () => {
    const b = encodeClosePortfolio(4n, 5n, 7n);
    assert.equal(b.length, 25);
    assert.equal(b[0], 8);
    assert.deepEqual([b.readBigUInt64LE(1), b.readBigUInt64LE(9), b.readBigUInt64LE(17)], [4n, 5n, 7n]);
  });
  it("CloseResolved = [30][fee_rate_per_slot u128 = 0] (17 B)", () => {
    const b = encodeCloseResolved();
    assert.equal(b.length, 17);
    assert.equal(b[0], 30);
    assert.ok(b.subarray(1).every((x) => x === 0));
  });
  it("ClosePortfolio accounts: [closer s,w] [market w] [portfolio w] [owner w] (rent -> owner)", () => {
    const pf = PF();
    const ix = buildClosePortfolioIx({ wrapperProgramId: WRAPPER, closer: KEEPER.publicKey, market: SOL, portfolio: pf, owner: TRADER.owner, portfolioId: 4n, expectedSequence: 5n, positionEpoch: 0n });
    assert.deepEqual(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [
      [KEEPER.publicKey.toBase58(), true, true], [SOL.toBase58(), false, true], [pf.toBase58(), false, true], [TRADER.owner.toBase58(), false, true],
    ]);
  });
  it("CloseResolved accounts: [owner unsigned] [market w] [portfolio w] [owner ATA w] [wrapper vault w] [vault auth] [token] [nft_registry PDA] (GH#496)", () => {
    const pf = PF();
    const ix = buildCloseResolvedIx({ wrapperProgramId: WRAPPER, owner: TRADER.owner, market: SOL, portfolio: pf, collateralMint: MINT });
    const v = deriveMarketVaultAccounts(WRAPPER, SOL, MINT);
    assert.deepEqual(ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [
      [TRADER.owner.toBase58(), false, false], [SOL.toBase58(), false, true], [pf.toBase58(), false, true],
      [ownerAta(TRADER.owner, MINT).toBase58(), false, true], [v.vaultToken.toBase58(), false, true],
      [v.vaultAuthority.toBase58(), false, false], [v.tokenProgram.toBase58(), false, false],
      [deriveNftRegistry(WRAPPER, SOL).toBase58(), false, false],
    ]);
    assert.ok(deriveNftRegistry(WRAPPER, SOL).equals(PublicKey.findProgramAddressSync([Buffer.from("nft_registry"), SOL.toBuffer()], WRAPPER)[0]));
  });
});

describe("gate: a no-op on 6377376a", () => {
  it("classifyCleanupProbe: Custom(8) at ClosePortfolio = unsupported; anything past auth = supported", () => {
    assert.equal(classifyCleanupProbe({ InstructionError: [1, { Custom: 8 }] }, false), "unsupported");
    assert.equal(classifyCleanupProbe({ InstructionError: [1, { Custom: 61 }] }, false), "supported");
    assert.equal(classifyCleanupProbe(null, true), "supported");
    assert.equal(classifyCleanupProbe("BlockhashNotFound", false), "unknown");
  });
  it("6377376a (probe -> Custom(8)): nothing is sent, every portfolio reported as needing P3", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(WALLET) }], () => ({ err: { InstructionError: [1, { Custom: 8 }] } }));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.equal(r.support, "unsupported");
    assert.equal(c.calls.sent.length, 0);
    assert.equal(c.calls.sims.length, 1, "only the probe");
    assert.match(r.remaining[0].reason, /needs P3 b2b2559e/);
  });
});

describe("cleanup on P3", () => {
  it("sends [CloseResolved, ClosePortfolio] bound to the portfolio's LIVE id/sequence/epoch", async () => {
    const pf = PF();
    const c = cconn([{ pubkey: pf, data: withOwner(WALLET) }], p3(() => ({ err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.equal(r.closed, 1);
    assert.deepEqual(c.calls.sent, [[30, 8]]);
    const d = c.calls.sentTag8[0];
    assert.deepEqual([d.readBigUInt64LE(1), d.readBigUInt64LE(9), d.readBigUInt64LE(17)], [TRADER.portfolioId, TRADER.matcherSequence, TRADER.matcherPositionEpoch]);
    assert.deepEqual([TRADER.portfolioId, TRADER.matcherSequence, TRADER.matcherPositionEpoch], [4n, 5n, 0n], "the real fixture's live binding");
  });
  it("creates the owner's token account first when it is missing (payout destination)", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(WALLET) }], p3(() => ({ err: null })), { ataExists: false });
    await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.deepEqual(c.calls.sent, [[-1, 30, 8]]);
  });
  it("already resolved-closed: falls back to ClosePortfolio alone", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(WALLET) }], p3((t) => (t.includes(30) ? { err: { InstructionError: [1, { Custom: 61 }] } } : { err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.equal(r.closed, 1);
    assert.deepEqual(c.calls.sent, [[8]]);
  });
  it("progress-only CloseResolved is sent, and the portfolio is reported as not yet closable", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(WALLET) }], p3((t) => (t.includes(8) ? { err: { InstructionError: [t.indexOf(8) + 1, { Custom: 61 }] } } : { err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.equal(r.closed, 0);
    assert.equal(r.progressed, 1);
    assert.deepEqual(c.calls.sent, [[30]]);
  });
  it("an owner-signature requirement (NFT escrow / force-close delay) is reported, not retried blindly", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(WALLET) }], p3(() => ({ err: { InstructionError: [1, "MissingRequiredSignature"] } })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.equal(c.calls.sent.length, 0);
    assert.match(r.remaining[0].reason, /needs the owner's signature/);
  });
  it("bounded per cycle", async () => {
    const many = Array.from({ length: 10 }, () => ({ pubkey: PF(), data: withOwner(WALLET) }));
    const c = cconn(many, p3(() => ({ err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, { ...CUCFG, maxPerCycle: 3 }, new CleanupState());
    assert.equal(r.closed, 3);
    assert.equal(r.remaining.filter((x) => /per-cycle bound/.test(x.reason)).length, 7);
  });
  it("dry-run simulates only", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(WALLET) }], p3(() => ({ err: null })));
    await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, true, CUCFG, new CleanupState());
    assert.equal(c.calls.sent.length, 0);
  });
});

/** A VaultLpStateV18 account (kind 9, version 1) naming `lp` and `junior`. */
function vaultLpStateBuf(registry: PublicKey, lp: PublicKey, junior: PublicKey): Buffer {
  const b = Buffer.alloc(16 + 256);
  b.writeBigUInt64LE(0x5045_5243_5631_3600n, 0); b.writeUInt16LE(18, 8); b[10] = 9;
  SOL.toBuffer().copy(b, 16); registry.toBuffer().copy(b, 16 + 32); lp.toBuffer().copy(b, 16 + 64); junior.toBuffer().copy(b, 16 + 96);
  b[16 + 214] = 1;
  return b;
}
/** An LpVaultRegistry the SDK parses (v18 header, kind 5), domain 0. */
function registryBuf(): Buffer {
  const b = Buffer.alloc(176);
  b.writeBigUInt64LE(0x5045_5243_5631_3600n, 0); b.writeUInt16LE(18, 8); b[10] = 5;
  return b;
}

describe("PDA-owned portfolios: grace period after resolve, then closed (coordinator correction + security B12 review)", () => {
  const escrow = nftEscrowAuthority(NFT);
  const registry = deriveLpVaultRegistry(WRAPPER, SOL)[0];
  it("the NFT escrow PDA is find_program_address([\"mint_authority\"], nft) (wrapper derive_nft_mint_authority)", () => {
    assert.ok(escrow.equals(PublicKey.findProgramAddressSync([Buffer.from("mint_authority")], NFT)[0]));
    assert.ok(!PublicKey.isOnCurve(escrow.toBytes()));
  });
  it("pdaOwnerKind / pdaGraceLeft", () => {
    assert.equal(pdaOwnerKind(escrow, SOL, CUCFG), "nft-escrow");
    assert.equal(pdaOwnerKind(registry, SOL, CUCFG), "lp-registry");
    assert.equal(pdaOwnerKind(WALLET, SOL, CUCFG), null);
    assert.equal(pdaGraceLeft(IN_GRACE.nowSlot, RESOLVED_AT, GRACE), 1n);
    assert.equal(pdaGraceLeft(AFTER_GRACE.nowSlot, RESOLVED_AT, GRACE), 0n);
    assert.equal(pdaGraceLeft(1n, null, GRACE), GRACE, "unknown resolve slot = full grace (fail safe for the holder)");
  });

  it("EMPTY NFT-escrowed, WITHIN grace: skipped — no close tx ever names it", async () => {
    const pf = PF();
    const c = cconn([{ pubkey: pf, data: emptyPortfolio(escrow) }, { pubkey: PF(), data: withOwner(WALLET) }], p3(() => ({ err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), IN_GRACE);
    assert.equal(r.closed, 1, "only the wallet-owned portfolio");
    assert.ok(!c.calls.simKeys.slice(1).some((ks) => ks.includes(pf.toBase58())));
    assert.match(r.remaining.find((x) => x.portfolio === pf.toBase58())!.reason, /grace period, 1 slots left/);
    assert.deepEqual(r.pdaClosed, []);
  });
  it("EMPTY NFT-escrowed, AFTER grace: tag 8 ALONE with [3] = escrow PDA (no CloseResolved), reported", async () => {
    const pf = PF();
    const c = cconn([{ pubkey: pf, data: emptyPortfolio(escrow) }], p3(() => ({ err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.equal(r.closed, 1);
    assert.deepEqual(c.calls.sent, [[8]]);
    assert.ok(c.calls.simKeys[c.calls.simKeys.length - 1].includes(escrow.toBase58()), "escrow PDA passed as [3]");
    assert.deepEqual(r.pdaClosed, [{ portfolio: pf.toBase58(), owner: escrow.toBase58(), kind: "nft-escrow", rentLamports: 67_000_000 }]);
  });
  for (const [when, clock] of [["within", IN_GRACE], ["after", AFTER_GRACE]] as const) {
    it(`REAL escrowed portfolio WITH a claim (${when} grace): never attempted; reported as waiting on the NFT holder with mint + claim`, async () => {
      const rec = fx("escrowed-position-nft-record");
      const d = decodePositionNft(new Uint8Array(rec))!;
      assert.ok(d.portfolio.equals(ESCROWED_CLAIM_PF), "real record points at the real portfolio (offset 10)");
      const c = cconn([{ pubkey: ESCROWED_CLAIM_PF, data: fx("escrowed-claim-portfolio-v18") }], p3(() => ({ err: null })), {
        nftRecords: [{ pubkey: new PublicKey("4rHXEHHDGqrZrYdibKVkVmvo2gdwQqgfmsKTfdBQNqiR"), data: rec }],
      });
      const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), clock);
      assert.equal(c.calls.sent.length, 0, "no tx: GH#496, holder-only");
      assert.equal(c.calls.sims.length, 1, "only the capability probe");
      assert.deepEqual(r.waitingOnHolder, [{
        portfolio: ESCROWED_CLAIM_PF.toBase58(), nftMint: ESCROW_NFT_MINT, holder: ESCROW_NFT_HOLDER,
        capital: 498_677_477n, pnl: 0n, reservedPnl: 0n, activeLegs: 1,
      }]);
      assert.match(r.remaining[0].reason, /waiting on NFT holder/);
    });
  }

  const lpPf = PF();
  const vaultLp = { state: vaultLpStateBuf(registry, lpPf, WALLET), registry: registryBuf() };
  it("vault LP (registry PDA): 101 topup=0 -> 101 topup=1 -> tag 8 with [3] = registry, immediately (no grace)", async () => {
    const c = cconn([{ pubkey: lpPf, data: withOwner(registry) }], p3(() => ({ err: null })), { vaultLp });
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), IN_GRACE);
    assert.deepEqual(c.calls.sent, [[-1, 101], [1011], [8]]);
    assert.equal(r.closed, 1);
    assert.deepEqual(r.vaultLpClosed, [lpPf.toBase58()]);
    assert.deepEqual(r.pdaClosed, [], "rent to the registry is expected: logged, not alerted");
    const closeKeys = c.calls.simKeys[c.calls.simKeys.length - 1];
    assert.ok(closeKeys.includes(registry.toBase58()), "registry PDA as [3]");
  });
  it("vault LP: a 21 on 101 topup=1 (nothing pending) is harmless — tag 8 still runs", async () => {
    const c = cconn([{ pubkey: lpPf, data: withOwner(registry) }], p3((t) => (t.includes(1011) ? { err: { InstructionError: [1, { Custom: 21 }] } } : { err: null })), { vaultLp });
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.deepEqual(c.calls.sent, [[-1, 101], [8]]);
    assert.equal(r.closed, 1);
  });
  it("tag 101 wire: [101][topup], the 12 accounts in the b2b2559e order, BOTH pot ledgers writable (d119eebd books a pending senior draw)", async () => {
    const { buildVaultLpSettleResolvedIx } = await import("./resolved-portfolio-cleanup.ts");
    const st = { registry, lpPortfolio: lpPf, juniorOwner: WALLET, seniorDrawnAtoms: 0n, seniorDrawOutstandingAtoms: 0n };
    const ix = buildVaultLpSettleResolvedIx({ wrapperProgramId: WRAPPER, caller: KEEPER.publicKey, market: SOL, vaultLpState: deriveVaultLpState(WRAPPER, SOL), state: st, registryDomain: 0, collateralMint: MINT, topup: 1 });
    assert.deepEqual([...ix.data], [101, 1]);
    assert.equal(ix.keys.length, 12);
    assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), [
      [true, true], [false, true], [false, false], [false, true], [false, true], [false, true], [false, true], [false, true], [false, true], [false, false], [false, false], [false, false],
    ]);
    assert.ok(ix.keys[5].pubkey.equals(deriveLpBackingLedger(WRAPPER, SOL, 0)[0]) && ix.keys[6].pubkey.equals(deriveLpBackingLedger(WRAPPER, SOL, 1)[0]));
    assert.ok(ix.keys[2].pubkey.equals(registry) && ix.keys[4].pubkey.equals(lpPf) && ix.keys[7].pubkey.equals(ownerAta(WALLET, MINT)));
  });
  // ── Option B (5544302a): tag-46 top-up sweep right after the vault LP's final 101 ──
  /** A wallet-owned trader portfolio carrying a PARTIAL resolved receipt (present, not finalised). */
  const withOpenReceipt = (owner: PublicKey, finalized = 0): Buffer => {
    const b = withOwner(owner);
    b[RESOLVED_RECEIPT_OFF + 64] = 1; b[RESOLVED_RECEIPT_OFF + 65] = finalized;
    return b;
  };
  it("receipt decoder (offset 9369: present @+64, finalized @+65) and the tag-46 wire (CloseResolved accounts, data [46])", () => {
    assert.equal(receiptOpen(withOpenReceipt(WALLET)), true);
    assert.equal(receiptOpen(withOpenReceipt(WALLET, 1)), false);
    assert.equal(receiptOpen(withOwner(WALLET)), false);
    const pf = PF();
    const ix = buildClaimResolvedPayoutTopupIx({ wrapperProgramId: WRAPPER, owner: WALLET, market: SOL, portfolio: pf, collateralMint: MINT });
    const cr = buildCloseResolvedIx({ wrapperProgramId: WRAPPER, owner: WALLET, market: SOL, portfolio: pf, collateralMint: MINT });
    assert.deepEqual([...ix.data], [46]);
    assert.deepEqual(ix.keys, cr.keys, "same 8 accounts as the permissionless CloseResolved (owner unsigned, [7] nft_registry)");
    assert.equal(ix.keys[0].isSigner, false);
  });
  it("partial receipt: trader stuck before 101 → vault LP 101 settles → tag-46 sweep → tag 8; every receipt finalised", async () => {
    const trader = PF();
    let swept = false;
    const c = cconn([{ pubkey: trader, data: withOpenReceipt(WALLET) }, { pubkey: lpPf, data: withOwner(registry) }], p3((t) => {
      if (t.includes(46)) { swept = true; return { err: null }; }
      // the trader cannot close while its receipt is open (CloseResolved/tag 8 refused; no chunk progress)
      if (!swept && (t.includes(30) || (t.length === 1 && t[0] === 8 && c.calls.sent.every((x) => !x.includes(1011) && !x.includes(101))))) return { err: { InstructionError: [1, { Custom: 21 }] } };
      return { err: null };
    }), { vaultLp });
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), IN_GRACE);
    const flat = c.calls.sent.map((x) => x.join(","));
    const i101 = flat.findIndex((x) => x.includes("101"));
    const i46 = flat.findIndex((x) => x === "46");
    assert.ok(i101 >= 0 && i46 > i101, `46 sent right AFTER the vault LP's 101 (sent: ${flat.join(" | ")})`);
    assert.equal(flat[i46 + 1], "8", "the swept trader is closed right after its 46");
    assert.deepEqual(r.topupSwept, [trader.toBase58()]);
    assert.ok(r.vaultLpClosed.includes(lpPf.toBase58()));
    assert.ok(!r.remaining.some((x) => x.portfolio === trader.toBase58()), "no open receipt left");
  });
  it("NEGATIVE CONTROL: the sweep never runs while the vault LP is not yet settled (101 not final)", async () => {
    const trader = PF();
    const c = cconn([{ pubkey: trader, data: withOpenReceipt(WALLET) }, { pubkey: lpPf, data: withOwner(registry) }],
      p3((t) => (t.includes(101) || t.includes(1011) || t.includes(30) || (t.length === 1 && t[0] === 8) ? { err: { InstructionError: [1, { Custom: 21 }] } } : { err: null })), { vaultLp });
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), IN_GRACE);
    assert.ok(!c.calls.sent.some((x) => x.includes(46)), "no 46 before the vault LP is settled");
    assert.deepEqual(r.topupSwept, []);
  });
  it("revisit rule: 46 refused → a repeat CloseResolved is sent instead; not yet finalised → NOT closed, revisited next cycle", async () => {
    const trader = PF();
    const c = cconn([{ pubkey: trader, data: withOpenReceipt(WALLET) }], p3((t) => {
      if (t.includes(46)) return { err: { InstructionError: [1, { Custom: 21 }] } };
      if (t.length === 1 && t[0] === 30) return { err: null };
      return { err: { InstructionError: [1, { Custom: 21 }] } }; // tag 8 / CloseResolved+8 refused: receipt still open
    }));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.ok(!c.calls.sent.some((x) => x.includes(46)), "no 46 sent (refused)");
    assert.ok(c.calls.sent.some((x) => x.length === 1 && x[0] === 30), "a repeat CloseResolved is sent");
    assert.ok(!c.calls.sent.some((x) => x.length === 1 && x[0] === 8), "not closed while the receipt is still open");
    assert.deepEqual(r.topupSwept, [trader.toBase58()]);
    assert.ok(r.remaining.some((x) => x.portfolio === trader.toBase58() && /revisit next cycle/.test(x.reason)));
  });
  it("no open receipt (finalised): the sweep sends no 46", async () => {
    const trader = PF();
    const c = cconn([{ pubkey: trader, data: withOpenReceipt(WALLET, 1) }], p3(() => ({ err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.ok(!c.calls.sent.some((x) => x.includes(46)));
    assert.deepEqual(r.topupSwept, []);
  });
  it("a registry-owned portfolio with no bound vault-LP state is reported, not guessed at", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(registry) }], p3(() => ({ err: null })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.equal(c.calls.sent.length, 0);
    assert.match(r.remaining[0].reason, /no bound vault-LP state/);
  });
});

describe("wind-down: cleanup runs before stake tag 29", () => {
  const MODE_ABS = 592 + 626;
  const COUNT_ABS = 592 + 517;
  const resolvedTextit = (count: bigint): Buffer => {
    const b = Buffer.from(fx("textit-market-v18-fees"));
    b[MODE_ABS] = 1;
    b.writeBigUInt64LE(count, COUNT_ABS);
    b.writeBigUInt64LE(RESOLVED_AT, 592 + 627); // resolved_slot
    return b;
  };
  const TEXTIT = new PublicKey("DnFhDdWzcWkBDxN9JJcmFmtiqqKo56w9JwQEtRKNdjcG");
  const TCFG: TerminalInsuranceConfig = { wrapperProgramId: WRAPPER, stakeProgramId: STAKE, unbookedAlertCycles: 3, probeTtlMs: 3_600_000, confirm: CUCFG.confirm, now: () => 0, cleanup: CUCFG };

  function wconn(afterCleanupCount: bigint, cleanupProbe: Sim, budgetCallAnswers21 = false, pfData: Buffer = withOwner(WALLET), nowSlot: bigint = AFTER_GRACE.nowSlot, pfKey: PublicKey = PF()) {
    let marketReads = 0;
    let reReads = 0;
    const order: string[] = [];
    let n = 0;
    const conn = {
      async getMultipleAccountsInfo(keys: PublicKey[]) {
        if (keys.length === 2 && keys[1].equals(deriveStakePool(TEXTIT, STAKE)[0])) {
          marketReads++;
          return [{ data: resolvedTextit(1n), owner: WRAPPER, lamports: 1, executable: false }, { data: fx("textit-stake-pool-v18"), owner: STAKE, lamports: 1, executable: false }];
        }
        if (keys.length === 1 && keys[0].equals(TEXTIT)) reReads++;
        if (keys.length === 1 && keys[0].equals(TEXTIT)) return [{ data: resolvedTextit(afterCleanupCount), owner: WRAPPER, lamports: 1, executable: false }];
        return keys.map(() => ({ data: Buffer.alloc(165), owner: WRAPPER, lamports: 1, executable: false }));
      },
      async getProgramAccounts() { return [{ pubkey: pfKey, account: { data: pfData, owner: WRAPPER, lamports: 67_000_000, executable: false } }]; },
      async getSlot() { return Number(nowSlot); },
      async getAccountInfo() { return null; },
      async getTokenAccountsByOwner() { return { context: { slot: 1 }, value: [] }; },
      async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9 }; },
      async simulateTransaction(tx: VersionedTransaction) {
        const ix = tx.message.compiledInstructions[1];
        const pid = tx.message.staticAccountKeys[ix.programIdIndex].toBase58();
        const kind = pid === STAKE.toBase58() ? `stake29(${Buffer.from(ix.data).readBigUInt64LE(1)})` : `wrapper${ix.data[0]}`;
        order.push(kind);
        if (budgetCallAnswers21 && pid === STAKE.toBase58() && Buffer.from(ix.data).readBigUInt64LE(1) > 0n) {
          return { context: { slot: 1 }, value: { err: { InstructionError: [1, { Custom: 21 }] }, logs: [] } };
        }
        if (n++ === 0) return { context: { slot: 1 }, value: { err: cleanupProbe.err, logs: [] } };
        if (kind.startsWith("stake29") && order.filter((o) => o.startsWith("stake29")).length === 1) return { context: { slot: 1 }, value: { err: { InstructionError: [1, { Custom: 30 }] }, logs: [] } }; // tag-29 probe
        return { context: { slot: 1 }, value: { err: null, logs: [] } };
      },
      async sendRawTransaction() { order.push("SEND"); return "5ig1111111111111111111111111111111111111111111111111111111111111"; },
      async confirmTransaction() { return { context: { slot: 2 }, value: { err: null } }; },
      async getSignatureStatuses() { return { context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }] }; },
    };
    return { conn: conn as unknown as TerminalConnection, order, reads: () => marketReads, reReads: () => reReads };
  }

  it("P3: portfolios closed first, the market re-read (count 0), then tag 29 recovers the budget", async () => {
    const w = wconn(0n, { err: { InstructionError: [1, { Custom: 61 }] } });
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    const firstStakeSim = w.order.findIndex((o) => o.startsWith("stake29"));
    const firstClose = w.order.findIndex((o) => o === "wrapper30");
    assert.ok(firstClose >= 0 && firstClose < firstStakeSim, `cleanup before tag 29: ${w.order.join(" ")}`);
    assert.equal(w.reReads(), 1, "market re-read after the cleanup closed something");
    assert.equal(r.outcome.kind, "done", JSON.stringify(r.outcome));
  });

  it("EMPTY escrowed portfolio after grace: closed, count reaches 0, tag 29 recovers, and a PDA-close event is raised", async () => {
    const w = wconn(0n, { err: { InstructionError: [1, { Custom: 61 }] } }, false, emptyPortfolio(nftEscrowAuthority(NFT)), AFTER_GRACE.nowSlot);
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.equal(r.outcome.kind, "done", JSON.stringify(r.outcome));
    assert.equal(w.reReads(), 1);
    assert.ok(w.order.some((o) => o.startsWith("stake29(") && o !== "stake29(0)"), "tag 29 with the budget ran after the cleanup");
    const ev = r.outcome.events ?? [];
    assert.equal(ev.length, 1);
    assert.equal(ev[0].kind, "terminal-pda-portfolio-closed");
    assert.match(ev[0].message, /EMPTY NFT-escrowed portfolio .* 67000000 lamports of rent went to its PDA owner/);
  });
  it("REAL escrowed portfolio WITH a claim: tag 29 blocked -> terminal-waiting-nft-holder names holder, mint, claim", async () => {
    const w = wconn(1n, { err: { InstructionError: [1, { Custom: 61 }] } }, true, fx("escrowed-claim-portfolio-v18"), AFTER_GRACE.nowSlot, ESCROWED_CLAIM_PF);
    const d = decodePositionNft(new Uint8Array(fx("escrowed-position-nft-record")))!;
    const base = w.conn.getProgramAccounts.bind(w.conn);
    (w.conn as unknown as { getProgramAccounts: (p: PublicKey) => Promise<unknown> }).getProgramAccounts = async (prog: PublicKey) =>
      prog.equals(NFT) ? [{ pubkey: PF(), account: { data: fx("escrowed-position-nft-record"), owner: NFT, lamports: 1, executable: false } }] : base(prog as never);
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.equal(r.outcome.kind, "blocked");
    const o = r.outcome as { alertKind?: string; reason: string };
    assert.equal(o.alertKind, "terminal-waiting-nft-holder");
    assert.ok(o.reason.includes(ESCROW_NFT_HOLDER) && o.reason.includes(ESCROW_NFT_MINT), o.reason);
    void d;
    assert.match(o.reason, /claim capital 498677477/);
    assert.ok(!w.order.includes("SEND"));
  });
  it("EMPTY escrowed WITHIN grace: not closed, tag 29 still blocked (21) -> B12 alert says why", async () => {
    const w = wconn(1n, { err: { InstructionError: [1, { Custom: 61 }] } }, true, emptyPortfolio(nftEscrowAuthority(NFT)), IN_GRACE.nowSlot);
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.equal(r.outcome.kind, "blocked");
    assert.match((r.outcome as { reason: string }).reason, /closed 0.*grace period, 1 slots left/);
    assert.deepEqual(r.outcome.events ?? [], []);
  });

  it("C-08: EMPTY escrowed (no receipt) WITHIN grace, tag 8 would succeed: still not closed (no SEND), B12 says grace", async () => {
    const w = wconn(1n, { err: null }, true, emptyPortfolio(nftEscrowAuthority(NFT)), IN_GRACE.nowSlot);
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.ok(!w.order.includes("SEND"), `nothing sent inside the grace: ${w.order.join(" ")}`);
    assert.equal(r.outcome.kind, "blocked");
    assert.match((r.outcome as { reason: string }).reason, /grace period, 1 slots left/);
    assert.deepEqual(r.outcome.events ?? [], []);
  });

  it("C-7: a chunked close that progressed but is not done -> 'in progress' (skipped), NOT the B12 blocked alert", async () => {
    const w = wconn(1n, { err: { InstructionError: [1, { Custom: 61 }] } }, true);
    const base = w.conn.simulateTransaction.bind(w.conn);
    let n = 0;
    (w.conn as unknown as { simulateTransaction: (tx: VersionedTransaction, o?: { accounts?: { addresses: string[] } }) => Promise<unknown> }).simulateTransaction = async (tx, o) => {
      const tags = tx.message.compiledInstructions.map((ix) => (tx.message.staticAccountKeys[ix.programIdIndex].equals(WRAPPER) ? ix.data[0] : -1));
      if (tags.includes(8)) return { context: { slot: 1 }, value: { err: { InstructionError: [tags.indexOf(8), { Custom: 21 }] }, logs: [] } };
      if (o?.accounts) return { context: { slot: 1 }, value: { err: null, logs: [], accounts: [{ data: [Buffer.alloc(64, ++n).toString("base64"), "base64"] }] } };
      return base(tx as never, o as never);
    };
    const cfg = { ...TCFG, cleanup: { ...TCFG.cleanup!, maxChunkCallsPerCycle: 3 } };
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, cfg, new TerminalInsuranceState());
    assert.equal(r.outcome.kind, "skipped", JSON.stringify(r.outcome));
    assert.match((r.outcome as { reason: string }).reason, /cleanup in progress \(3 chunk call\(s\) this cycle/);
  });

  // C-11: closing portfolios IS progress. A cycle that closes some but leaves others (count still > 0, so tag 29 -> 21)
  // must report 'in progress', not the B12 'terminal-recovery-blocked-portfolios' alert. Only a cycle that closed
  // nothing and progressed nothing is blocked; a holder wait keeps its own alert.
  it("C-11: a cycle that CLOSES a portfolio with others left -> 'in progress' (skipped), NOT the B12 blocked alert", async () => {
    const w = wconn(1n, { err: { InstructionError: [1, { Custom: 61 }] } }, true);
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.ok(w.order.includes("SEND"), `the close was sent: ${w.order.join(" ")}`);
    assert.equal(w.reReads(), 1, "market re-read after the close (count still 1)");
    assert.equal(r.outcome.kind, "skipped", JSON.stringify(r.outcome));
    const reason = (r.outcome as { reason: string }).reason;
    assert.match(reason, /cleanup in progress/);
    assert.match(reason, /1 portfolio\(s\) closed,/);
    assert.match(reason, /1 portfolio\(s\) still materialized/);
  });

  it("C-11: a cycle whose receipt-only tag 8 closes a portfolio with others left -> 'in progress', NOT blocked", async () => {
    const data = emptyPortfolio(WALLET);
    data[RESOLVED_RECEIPT_OFF + 64] = 1;
    data[RESOLVED_RECEIPT_OFF + 65] = 1;
    // receipt-only tag 8 succeeds (first sim); the B12 cleanup then finds nothing else to close (closed 0, progressed 0).
    const w = wconn(1n, { err: null }, true, data);
    let gpa = 0;
    const base = w.conn.getProgramAccounts.bind(w.conn);
    (w.conn as unknown as { getProgramAccounts: (p: PublicKey, o?: unknown) => Promise<unknown> }).getProgramAccounts = async (p, o) =>
      gpa++ === 0 ? base(p as never, o as never) : [];
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.deepEqual(w.order.slice(0, 2), ["wrapper8", "SEND"], `receipt-only tag 8 sent first: ${w.order.join(" ")}`);
    assert.equal(r.outcome.kind, "skipped", JSON.stringify(r.outcome));
    assert.match((r.outcome as { reason: string }).reason, /cleanup in progress.*1 receipt-only/);
  });

  it("C-11: a STUCK cycle (nothing closed, nothing progressed) still raises the B12 blocked alert", async () => {
    const w = wconn(1n, { err: { InstructionError: [1, { Custom: 61 }] } }, true);
    const base = w.conn.simulateTransaction.bind(w.conn);
    let first = true;
    (w.conn as unknown as { simulateTransaction: (tx: VersionedTransaction, o?: unknown) => Promise<unknown> }).simulateTransaction = async (tx, o) => {
      const tags = tx.message.compiledInstructions.map((ix) => (tx.message.staticAccountKeys[ix.programIdIndex].equals(WRAPPER) ? ix.data[0] : -1));
      if (!first && (tags.includes(8) || tags.includes(30))) return { context: { slot: 1 }, value: { err: { InstructionError: [1, { Custom: 21 }] }, logs: [] } };
      first = false;
      return base(tx as never, o as never);
    };
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.ok(!w.order.includes("SEND"), `nothing sent: ${w.order.join(" ")}`);
    assert.equal(r.outcome.kind, "blocked", JSON.stringify(r.outcome));
    const o = r.outcome as { alertKind?: string; reason: string };
    assert.equal(o.alertKind, "terminal-recovery-blocked-portfolios");
    assert.match(o.reason, /Cleanup: support=supported, closed 0, progressed 0, 1 left/);
  });

  it("C-11: a holder wait keeps precedence even when the same cycle closed another portfolio", async () => {
    const w = wconn(1n, { err: { InstructionError: [1, { Custom: 61 }] } }, true, fx("escrowed-claim-portfolio-v18"), AFTER_GRACE.nowSlot, ESCROWED_CLAIM_PF);
    const base = w.conn.getProgramAccounts.bind(w.conn);
    const walletPf = PF();
    (w.conn as unknown as { getProgramAccounts: (p: PublicKey, o?: unknown) => Promise<unknown> }).getProgramAccounts = async (prog, o) => {
      if (prog.equals(NFT)) return [{ pubkey: PF(), account: { data: fx("escrowed-position-nft-record"), owner: NFT, lamports: 1, executable: false } }];
      const rows = (await base(prog as never, o as never)) as unknown as unknown[];
      return [{ pubkey: walletPf, account: { data: withOwner(WALLET), owner: WRAPPER, lamports: 67_000_000, executable: false } }, ...rows];
    };
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.ok(w.order.includes("SEND"), `the wallet portfolio was closed: ${w.order.join(" ")}`);
    assert.equal(r.outcome.kind, "blocked", JSON.stringify(r.outcome));
    const o = r.outcome as { alertKind?: string; reason: string };
    assert.equal(o.alertKind, "terminal-waiting-nft-holder");
    assert.ok(o.reason.includes(ESCROW_NFT_HOLDER), o.reason);
    assert.match(o.reason, /closed 1/);
  });

  it("6377376a: cleanup is a no-op and the B12 alert names the count and the reason", async () => {
    // tag 29(budget) on a market that still has a portfolio answers 21
    const w = wconn(1n, { err: { InstructionError: [1, { Custom: 8 }] } }, true);
    const r = await windDownOnce(w.conn, KEEPER, TEXTIT.toBase58(), false, TCFG, new TerminalInsuranceState());
    assert.equal(r.outcome.kind, "blocked");
    const reason = (r.outcome as { reason: string }).reason;
    assert.match(reason, /1 materialized portfolio\(s\) remain/);
    assert.match(reason, /Cleanup: support=unsupported, closed 0/);
    assert.ok(!w.order.includes("SEND"), "nothing sent on 6377376a");
  });
});

describe("C-7: chunked resolved closes (CloseResolved / tag 101 advance one chunk per call)", () => {
  const onlyCloseRefused = (t: number[]): Sim => (t.includes(8) && t.includes(30) ? { err: { InstructionError: [2, { Custom: 21 }] } } : { err: null });

  it("CloseResolved over 5 chunks, then tag 8: closed in ONE cycle, each chunk a distinct transaction", async () => {
    const pf = PF();
    let chunkDone = 0;
    const c = cconn([{ pubkey: pf, data: withOwner(WALLET) }], p3((t) => {
      if (t.length === 1 && t[0] === 8) return chunkDone >= 5 ? { err: null } : { err: { InstructionError: [1, { Custom: 21 }] } }; // tag 8 only once flat
      return onlyCloseRefused(t);
    }), { chunks: 5 });
    const origSend = c.conn.sendRawTransaction.bind(c.conn);
    const sigs = new Set<string>();
    (c.conn as unknown as { sendRawTransaction: (raw: Buffer) => Promise<string> }).sendRawTransaction = async (raw: Buffer) => {
      sigs.add(Buffer.from(VersionedTransaction.deserialize(raw).signatures[0]).toString("hex"));
      const r = await origSend(raw as never);
      if (c.calls.sent[c.calls.sent.length - 1].join() === "30") chunkDone++;
      return r;
    };
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.equal(r.closed, 1);
    assert.equal(r.progressed, 5);
    assert.deepEqual(c.calls.sent, [[30], [30], [30], [30], [30], [8]]);
    assert.equal(sigs.size, 6, "no duplicate signatures across chunk calls");
  });

  it("per-cycle cap: a close that needs more chunks stops at the cap and reports 'progress, not done' (not a failure)", async () => {
    const c = cconn([{ pubkey: PF(), data: withOwner(WALLET) }], p3((t) => (t.includes(8) ? { err: { InstructionError: [1, { Custom: 21 }] } } : { err: null })), { chunks: 100 });
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, { ...CUCFG, maxChunkCallsPerCycle: 4 }, new CleanupState());
    assert.equal(r.progressed, 4);
    assert.equal(c.calls.sent.filter((t) => t.join() === "30").length, 4);
    assert.equal(r.closed, 0);
    assert.match(r.remaining[0].reason, /made progress \(4 chunk call\(s\)\), not done — continues next cycle \(per-cycle cap/);
  });

  it("no progress: a chunk that would change nothing is never sent (never spins)", async () => {
    const real = withOwner(WALLET);
    const c = cconn([{ pubkey: PF(), data: real }], p3((t) => (t.includes(8) ? { err: { InstructionError: [1, { Custom: 21 }] } } : { err: null })));
    // the chunk simulation reports the portfolio unchanged
    const base = c.conn.simulateTransaction.bind(c.conn);
    (c.conn as unknown as { simulateTransaction: (tx: VersionedTransaction, o?: { accounts?: { addresses: string[] } }) => Promise<unknown> }).simulateTransaction = async (tx, o) => {
      const res = (await base(tx as never, o as never)) as { value: { accounts?: unknown[] } };
      if (o?.accounts) res.value.accounts = [{ data: [real.toString("base64"), "base64"] }];
      return res;
    };
    const out = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    assert.equal(c.calls.sent.length, 0, "nothing sent");
    assert.equal(out.progressed, 0);
    assert.match(out.remaining[0].reason, /would make no progress/);
  });

  it("vault LP: 101(0) over 3 chunks (junior ATA ensured on the first), then 101(1), then tag 8", async () => {
    const reg = deriveLpVaultRegistry(WRAPPER, SOL)[0];
    const lp = PF();
    const state = vaultLpStateBuf(reg, lp, WALLET);
    let settled = 0;
    const c = cconn([{ pubkey: lp, data: withOwner(reg) }], p3((t) => {
      if (t.length === 1 && t[0] === 8) return settled >= 3 ? { err: null } : { err: { InstructionError: [1, { Custom: 21 }] } };
      if (t.includes(1011)) return settled >= 3 ? { err: null } : { err: { InstructionError: [1, { Custom: 21 }] } };
      return { err: null };
    }), { vaultLp: { state, registry: registryBuf() }, chunks: 3 });
    const origSend = c.conn.sendRawTransaction.bind(c.conn);
    (c.conn as unknown as { sendRawTransaction: (raw: Buffer) => Promise<string> }).sendRawTransaction = async (raw: Buffer) => {
      const r = await origSend(raw as never);
      if (c.calls.sent[c.calls.sent.length - 1].includes(101)) settled++;
      return r;
    };
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.deepEqual(c.calls.sent, [[-1, 101], [101], [101], [1011], [8]]);
    assert.equal(r.closed, 1);
  });
});

describe("per-cycle bound: the vault LP and every trader get a turn", () => {
  type P = { pubkey: PublicKey; data: Buffer };
  const R21: Sim = { err: { InstructionError: [1, { Custom: 21 }] } };
  const OK: Sim = { err: null };
  const reg = deriveLpVaultRegistry(WRAPPER, SOL)[0];
  const escrow = nftEscrowAuthority(NFT);
  const traders = (n: number): P[] => Array.from({ length: n }, () => ({ pubkey: PF(), data: withOwner(Keypair.generate().publicKey) }));
  const keysOf = (ps: P[]) => new Set(ps.map((p) => p.pubkey.toBase58()));
  const overBound = (r: { remaining: Array<{ portfolio: string; reason: string }> }) =>
    new Set(r.remaining.filter((x) => /per-cycle bound/.test(x.reason)).map((x) => x.portfolio));
  const b58sort = (ps: P[]) => [...ps].sort((x, y) => (x.pubkey.toBase58() < y.pubkey.toBase58() ? -1 : 1));
  /** Runs `n` cycles on one CleanupState. A portfolio missing from `remaining` was closed and leaves the next scan. */
  async function runCycles(
    n: number, start: P[], reply: (t: number[], keys: string[], sent: number[][]) => Sim,
    opts: Parameters<typeof cconn>[2] = {}, st = new CleanupState(), market = SOL,
  ) {
    let pfs = [...start];
    const out: Array<{ r: Awaited<ReturnType<typeof cleanupResolvedPortfolios>>; calls: ReturnType<typeof cconn>["calls"] }> = [];
    for (let k = 0; k < n; k++) {
      const c = cconn(pfs, (t, keys) => reply(t, keys, c.calls.sent), opts);
      const r = await cleanupResolvedPortfolios(c.conn, KEEPER, market, MINT, false, CUCFG, st, IN_GRACE);
      out.push({ r, calls: c.calls });
      const left = new Set(r.remaining.map((x) => x.portfolio));
      pfs = pfs.filter((p) => left.has(p.pubkey.toBase58()));
    }
    return out;
  }
  const lpOf = () => {
    const lp = PF();
    return { lp, pf: { pubkey: lp, data: withOwner(reg) }, opts: { vaultLp: { state: vaultLpStateBuf(reg, lp, WALLET), registry: registryBuf() } } };
  };
  /** The vault LP settles on 101 and closes on tag 8 once a 101 has landed; `stuck` portfolios are refused everything. */
  const lpCloses = (lp: PublicKey, stuck: Set<string>, other: (t: number[], keys: string[]) => Sim = () => OK) =>
    (t: number[], keys: string[], sent: number[][]): Sim => {
      if (keys.some((k) => stuck.has(k))) return R21;
      if (keys.includes(lp.toBase58())) return t.length === 1 && t[0] === 8 && !sent.some((s) => s.includes(101)) ? R21 : OK;
      return other(t, keys);
    };

  for (const n of [8, 20]) {
    it(`the vault LP is attempted (tag 101) behind ${n} portfolios refused every cycle; only the non-LP excess is over the bound`, async () => {
      const { lp, pf, opts } = lpOf();
      const [{ r, calls }] = await runCycles(1, [pf, ...traders(n)], () => R21, opts);
      assert.ok(!overBound(r).has(lp.toBase58()));
      assert.ok(calls.sims.some((t) => t.includes(101)), "the vault LP's 101 was simulated");
      assert.equal(overBound(r).size, n - 8);
    });
  }

  it("12 traders refused every cycle: each is attempted within 2 cycles, and at most 8 per cycle", async () => {
    const ts = traders(12);
    const [c1, c2] = (await runCycles(2, ts, () => R21)).map((x) => overBound(x.r));
    assert.equal(c1.size, 4);
    assert.equal(c2.size, 4);
    for (const t of ts) assert.ok(!(c1.has(t.pubkey.toBase58()) && c2.has(t.pubkey.toBase58())), "over the bound two cycles running");
  });

  const stuckKinds: Record<string, () => P[]> = {
    "refused every cycle, one with an open receipt": () => traders(8).map((p, i) => {
      if (i === 0) { p.data[RESOLVED_RECEIPT_OFF + 64] = 1; p.data[RESOLVED_RECEIPT_OFF + 65] = 0; }
      return p;
    }),
    "NFT-escrowed with a claim, holder-only, no send": () => Array.from({ length: 8 }, () => ({ pubkey: PF(), data: withOwner(escrow) })),
    "empty NFT-escrowed inside the grace period, no send": () => Array.from({ length: 8 }, () => ({ pubkey: PF(), data: emptyPortfolio(escrow) })),
  };
  for (const [kind, make] of Object.entries(stuckKinds)) {
    it(`the vault LP behind 8 stuck portfolios (${kind}) gets 101 -> 101(1) -> tag 8 and closes in the first cycle`, async () => {
      const { lp, pf, opts } = lpOf();
      const stuck = make();
      const [{ r, calls }] = await runCycles(1, [pf, ...stuck], lpCloses(lp, keysOf(stuck)), opts);
      assert.deepEqual(r.vaultLpClosed, [lp.toBase58()], JSON.stringify(r.remaining.find((x) => x.portfolio === lp.toBase58())));
      assert.equal(overBound(r).size, 0);
      if (kind.startsWith("refused")) assert.ok(calls.sims.some((t) => t.includes(46)), "the receipt revisit runs once the vault LP is closed");
    });
  }

  it("the vault LP behind 8 winners whose CloseResolved makes no progress (account unchanged) closes in the first cycle", async () => {
    const { lp, pf, opts } = lpOf();
    const winners = traders(8);
    const w = keysOf(winners);
    const data = new Map(winners.map((p) => [p.pubkey.toBase58(), p.data]));
    const [{ r, calls }] = await runCycles(1, [pf, ...winners],
      lpCloses(lp, new Set(), (t, keys) => (keys.some((k) => w.has(k)) && t.length === 1 && t[0] === 30 ? OK : R21)),
      { ...opts, postOf: (a) => data.get(a) });
    assert.deepEqual(r.vaultLpClosed, [lp.toBase58()]);
    assert.ok(!calls.sentKeys.some((ks) => ks.some((k) => w.has(k))), "a winner that makes no progress sends nothing");
  });

  it("the vault LP behind 8 winners whose account changes on every call (they send every cycle) closes in the first cycle", async () => {
    const { lp, pf, opts } = lpOf();
    const winners = traders(8);
    const w = keysOf(winners);
    const [{ r, calls }] = await runCycles(1, [pf, ...winners],
      lpCloses(lp, new Set(), (t, keys) => (keys.some((k) => w.has(k)) && t.length === 1 && t[0] === 30 ? OK : R21)),
      { ...opts, postOf: (a) => (w.has(a) ? Keypair.generate().publicKey.toBuffer() : undefined) });
    assert.deepEqual(r.vaultLpClosed, [lp.toBase58()]);
    assert.ok(calls.sentKeys.some((ks) => ks.some((k) => w.has(k))), "the winners did send");
  });

  it("20 closable traders are all closed within 3 cycles; the vault LP is tried every cycle; at most 8 trader sends per cycle", async () => {
    const { lp, pf, opts } = lpOf();
    const ts = traders(20);
    const tk = keysOf(ts);
    const cycles = await runCycles(3, [pf, ...ts], (_t, keys) => (keys.includes(lp.toBase58()) ? R21 : OK), opts);
    assert.equal(cycles.reduce((s, c) => s + c.r.closed, 0), 20);
    for (const c of cycles) {
      assert.ok(c.calls.sims.some((t) => t.includes(101)), "the vault LP was tried this cycle");
      assert.ok(c.calls.sentKeys.filter((ks) => ks.some((k) => tk.has(k))).length <= 8);
    }
  });

  it("2 closable traders sorted last by pubkey, behind 16 refused every cycle, are closed within 3 cycles", async () => {
    const all = b58sort(traders(18));
    const stuck = all.slice(0, 16);
    const sk = keysOf(stuck);
    const cycles = await runCycles(3, [...stuck, ...all.slice(16)], (_t, keys) => (keys.some((k) => sk.has(k)) ? R21 : OK));
    assert.equal(cycles.reduce((s, c) => s + c.r.closed, 0), 2);
  });

  it("a mixed market lists every holder-only escrowed portfolio in waitingOnHolder every cycle (stable alert kind)", async () => {
    const { pf, opts } = lpOf();
    const held = Array.from({ length: 3 }, () => ({ pubkey: PF(), data: withOwner(escrow) }));
    const cycles = await runCycles(4, [pf, ...traders(12), ...held], () => R21, opts);
    for (const c of cycles) assert.deepEqual(new Set(c.r.waitingOnHolder.map((w) => w.portfolio)), keysOf(held));
  });

  it("two markets on one CleanupState keep separate cursors", async () => {
    const all = b58sort(traders(24));
    const a = all.filter((_, i) => i % 2 === 0);
    const b = all.filter((_, i) => i % 2 === 1);
    const other = Keypair.generate().publicKey;
    const st = new CleanupState();
    const seq: Array<[P[], PublicKey]> = [[a, SOL], [b, other], [a, SOL], [b, other]];
    const got: Array<Set<string>> = [];
    for (const [ps, m] of seq) got.push(overBound((await runCycles(1, ps, () => R21, {}, st, m))[0].r));
    assert.deepEqual(got[0], keysOf(a.slice(8)));
    assert.deepEqual(got[1], keysOf(b.slice(8)));
    assert.deepEqual(got[2], keysOf(a.slice(4, 8)));
    assert.deepEqual(got[3], keysOf(b.slice(4, 8)));
  });
});

describe("LockActive (21) on CloseResolved / tag 8 is a wait, not a failure", () => {
  it("formatCleanupWhy labels Custom(21) as retry-next-cycle", () => {
    const err = { InstructionError: [1, { Custom: ENGINE_LOCK_ACTIVE }] };
    assert.equal(isEngineLockActiveError(err), true);
    assert.match(formatCleanupWhy(err, null, { 1: "CloseResolved" }), /EngineLockActive: wait and retry next cycle \(not a failure\)/);
    assert.equal(isEngineLockActiveError({ InstructionError: [1, { Custom: 8 }] }), false);
  });

  it("cleanupResolvedPortfolios puts CloseResolved Custom(21) in remaining, never as a hard stop", async () => {
    const pf = PF();
    const { conn, calls } = cconn(
      [{ pubkey: pf, data: withOwner(WALLET) }],
      p3((t) => (t.includes(30) ? { err: { InstructionError: [1, { Custom: 21 }] } } : { err: { InstructionError: [1, { Custom: 61 }] } })),
    );
    const r = await cleanupResolvedPortfolios(conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.equal(r.closed, 0);
    assert.ok(r.remaining.some((x) => x.portfolio === pf.toBase58() && /EngineLockActive: wait and retry next cycle/.test(x.reason)));
    assert.equal(calls.sent.length, 0);
  });

  it("closeFinalizedReceiptPortfolios routes tag-8 Custom(21) to remaining, not failed", async () => {
    const pf = PF();
    const data = emptyPortfolio(WALLET);
    data[RESOLVED_RECEIPT_OFF + 64] = 1;
    data[RESOLVED_RECEIPT_OFF + 65] = 1;
    const { conn } = cconn(
      [{ pubkey: pf, data }],
      () => ({ err: { InstructionError: [1, { Custom: 21 }] } }),
    );
    const r = await closeFinalizedReceiptPortfolios(conn, KEEPER, SOL, false, CUCFG);
    assert.deepEqual(r.closed, []);
    assert.deepEqual(r.failed, []);
    assert.equal(r.remaining.length, 1);
    assert.equal(r.remaining[0].portfolio, pf.toBase58());
    assert.match(r.remaining[0].reason, /EngineLockActive: wait and retry next cycle \(not a failure\)/);
  });
});

describe("audit-1205 C-13: receipt-only close predicate matches the engine's emptiness check (fee_credits, source domains)", () => {
  /** A finalized-receipt, empty portfolio (receipt present + finalized). */
  const receiptOnly = (): Buffer => {
    const d = emptyPortfolio(WALLET);
    d[RESOLVED_RECEIPT_OFF + 64] = 1;
    d[RESOLVED_RECEIPT_OFF + 65] = 1;
    return d;
  };
  /** fee_credits i128 @ header 16 + provenance 100 + 192 (SDK PF_FEE_CREDITS_OFF). */
  const withFeeCredits = (d: Buffer): Buffer => { d.fill(0, 308, 324); d[308] = 7; assert.equal(parsePortfolioV17(new Uint8Array(d)).feeCredits, 7n); return d; };
  /** source domain 0 occupied: source_lien_fee_last_slot u64 @ +124 (engine is_occupied counts it). */
  const withOccupiedDomain = (d: Buffer): Buffer => {
    const L = LAYOUTS_BY_VERSION.get(new DataView(d.buffer, d.byteOffset).getUint16(8, true))!.portfolio;
    d[L.sourceDomainsOff + 124] = 1;
    assert.equal(parsePortfolioV17(new Uint8Array(d)).sourceDomains[0].sourceLienFeeLastSlot, 1n);
    return d;
  };

  it("an EMPTY NFT-escrowed portfolio after grace with fee_credits != 0: no tag-8 sim each cycle (engine refuses 21)", async () => {
    const escrow = nftEscrowAuthority(NFT);
    const pf = PF();
    const c = cconn([{ pubkey: pf, data: withFeeCredits(emptyPortfolio(escrow)) }], p3(() => ({ err: { InstructionError: [1, { Custom: 21 }] } })));
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    assert.equal(c.calls.sims.length - 1, 0, "no tag-8 simulation beyond the capability probe");
    assert.equal(r.closed, 0);
    assert.match(r.remaining[0].reason, /not engine-empty/);
  });

  for (const [name, mk] of [["fee_credits != 0", withFeeCredits], ["an occupied source domain", withOccupiedDomain]] as const) {
    it(`a receipt-only portfolio with ${name} (engine LockActive 21) takes no sim and no per-cycle slot; the empty one behind it still closes`, async () => {
      const busy = PF();
      const clean = PF();
      let c: ReturnType<typeof cconn>;
      c = cconn(
        [{ pubkey: busy, data: mk(receiptOnly()) }, { pubkey: clean, data: receiptOnly() }],
        () => (c.calls.simKeys[c.calls.simKeys.length - 1].includes(busy.toBase58()) ? { err: { InstructionError: [1, { Custom: 21 }] } } : { err: null }),
      );
      const r = await closeFinalizedReceiptPortfolios(c.conn, KEEPER, SOL, false, { ...CUCFG, maxPerCycle: 1 });
      const wastedSims = c.calls.simKeys.filter((k) => k.includes(busy.toBase58())).length;
      assert.equal(wastedSims, 0, "no tag-8 simulation the engine refuses with 21");
      assert.deepEqual(r.closed, [clean.toBase58()], "the empty portfolio behind it closes this cycle (slot not consumed)");
      assert.ok(!r.closed.includes(busy.toBase58()), "not picked as 'empty, close now'");
    });

    it(`keeper-fu-1206: a receipt-only portfolio with ${name} shows up in remaining with the reason (not silently dropped), no tag 8`, async () => {
      const busy = PF();
      const c = cconn([{ pubkey: busy, data: mk(receiptOnly()) }], () => ({ err: { InstructionError: [1, { Custom: 21 }] } }));
      const r = await closeFinalizedReceiptPortfolios(c.conn, KEEPER, SOL, false, CUCFG);
      assert.equal(c.calls.simKeys.filter((k) => k.includes(busy.toBase58())).length, 0, "no tag-8 simulation");
      assert.equal(c.calls.sent.length, 0, "no tag-8 send");
      assert.deepEqual(r.closed, []);
      assert.deepEqual(r.failed, []);
      const w = r.remaining.filter((x) => x.portfolio === busy.toBase58());
      assert.equal(w.length, 1, "visible in remaining exactly once");
      assert.match(w[0].reason, /receipt-only but not engine-empty/);
      assert.match(w[0].reason, /fee credits|source domain/);
    });
  }
});

describe("audit-1205 C-08: an EMPTY NFT-escrowed portfolio with NO receipt keeps the holder grace (not closed by the receipt-only pass)", () => {
  it("closeFinalizedReceiptPortfolios leaves an escrowed present==0 portfolio to the graced path: no tag-8 sim, not closed", async () => {
    const escrow = nftEscrowAuthority(NFT);
    const pf = PF();
    const data = emptyPortfolio(escrow); // receipt present 0
    assert.equal(data[RESOLVED_RECEIPT_OFF + 64], 0);
    const c = cconn([{ pubkey: pf, data }], () => ({ err: null }));
    const r = await closeFinalizedReceiptPortfolios(c.conn, KEEPER, SOL, false, CUCFG);
    assert.equal(c.calls.simKeys.filter((k) => k.includes(pf.toBase58())).length, 0, "no tag-8 simulation");
    assert.equal(c.calls.sent.length, 0);
    assert.deepEqual(r.closed, []);
    assert.deepEqual(r.failed, []);
  });
  it("still closes an escrowed portfolio whose receipt is present && finalized (holder already paid), and a wallet-owned present==0 one", async () => {
    const escrow = nftEscrowAuthority(NFT);
    const paid = PF();
    const wallet = PF();
    const d = emptyPortfolio(escrow);
    d[RESOLVED_RECEIPT_OFF + 64] = 1;
    d[RESOLVED_RECEIPT_OFF + 65] = 1;
    const c = cconn([{ pubkey: paid, data: d }, { pubkey: wallet, data: emptyPortfolio(WALLET) }], () => ({ err: null }));
    const r = await closeFinalizedReceiptPortfolios(c.conn, KEEPER, SOL, false, CUCFG);
    assert.deepEqual(r.closed.sort(), [paid.toBase58(), wallet.toBase58()].sort());
  });
});

describe("audit-1205 C-12: the pass's blockhash is refreshed, and refetched on BlockhashNotFound", () => {
  it("short TTL: once the hash is older than 15 s, the next portfolio is built on a fresh one (no failed sim needed)", async () => {
    const H1 = Keypair.generate().publicKey.toBase58();
    const H2 = Keypair.generate().publicKey.toBase58();
    const pfs = [PF(), PF()];
    const c = cconn(pfs.map((pubkey) => ({ pubkey, data: withOwner(WALLET) })), p3(() => ({ err: null })));
    let fetches = 0;
    let clock = 0;
    const hashes: string[] = [];
    const conn = c.conn as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
    conn.getLatestBlockhash = async () => ({ blockhash: fetches++ === 0 ? H1 : H2, lastValidBlockHeight: 9 });
    const baseSend = conn.sendRawTransaction.bind(c.conn);
    conn.sendRawTransaction = (async (raw: Buffer) => { hashes.push(VersionedTransaction.deserialize(raw).message.recentBlockhash); clock += 20_000; return baseSend(raw as never); }) as never;
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, { ...CUCFG, now: () => clock }, new CleanupState());
    assert.equal(r.closed, 2);
    assert.deepEqual(hashes, [H1, H2], "second portfolio signed with the refreshed hash");
  });
  it("hash expires mid-pass: later portfolios are not deferred with BlockhashNotFound; they close with a fresh hash", async () => {
    const H1 = Keypair.generate().publicKey.toBase58();
    const H2 = Keypair.generate().publicKey.toBase58();
    const pfs = [PF(), PF(), PF()];
    const c = cconn(pfs.map((pubkey) => ({ pubkey, data: withOwner(WALLET) })), p3(() => ({ err: null })));
    let fetches = 0;
    let sends = 0;
    const conn = c.conn as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
    conn.getLatestBlockhash = async () => ({ blockhash: fetches++ === 0 ? H1 : H2, lastValidBlockHeight: 9 });
    const baseSim = conn.simulateTransaction.bind(c.conn);
    conn.simulateTransaction = (async (tx: VersionedTransaction, o?: unknown) => {
      // H1 expires once the first portfolio's close has landed.
      if (sends >= 1 && tx.message.recentBlockhash === H1) {
        c.calls.sims.push([]);
        return { context: { slot: 1 }, value: { err: "BlockhashNotFound", logs: [], accounts: undefined } };
      }
      return baseSim(tx as never, o as never);
    }) as never;
    const baseSend = conn.sendRawTransaction.bind(c.conn);
    conn.sendRawTransaction = (async (raw: Buffer) => { sends++; return baseSend(raw as never); }) as never;
    const r = await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    const deferred = r.remaining.filter((x) => /BlockhashNotFound/.test(x.reason)).length;
    assert.equal(deferred, 0, "no portfolio deferred with BlockhashNotFound");
    assert.equal(r.closed, 3);
  });
});

describe("audit-1205 C-09: tag 8 uses the position_epoch after a landed tag 30, not the cycle-start one", () => {
  /** Real trader portfolio (1 active leg, epoch 0) with matcher position_epoch = `epoch` (control bits 1..49). */
  const atEpoch = (epoch: bigint): Buffer => {
    const b = withOwner(WALLET);
    const off = LAYOUTS_BY_VERSION.get(b.readUInt16LE(8))!.portfolio.matcherConfigOff + 96;
    b.writeBigUInt64LE((b.readBigUInt64LE(off) & ~(((1n << 49n) - 1n) << 1n)) | (epoch << 1n), off);
    assert.equal(parsePortfolioV17(new Uint8Array(b)).matcherPositionEpoch, epoch);
    return b;
  };

  it("legs detach on the CloseResolved that lands this cycle: the portfolio closes in 1 cycle (was 2)", async () => {
    const pf = PF();
    // Engine model: tag 30 detaches the legs once and bumps position_epoch 0 -> 1; tag 8 needs no legs and the CURRENT epoch (else 19).
    const chain = { epoch: 0n, legs: true, closed: false };
    const tag8Epoch = (tx: VersionedTransaction): bigint | null => {
      for (const ix of tx.message.compiledInstructions) if (ix.data[0] === 8 && ix.data.length === 25) return Buffer.from(ix.data).readBigUInt64LE(17);
      return null;
    };
    const run = (tx: VersionedTransaction, apply: boolean): { err: unknown } => {
      const s = { ...chain };
      const ixs = nonComputeBudgetCompiled(tx.message.compiledInstructions, tx.message.staticAccountKeys);
      for (const [k, ix] of ixs.entries()) {
        if (ix.data[0] === 30) { if (s.legs) { s.legs = false; s.epoch++; } }
        else if (ix.data[0] === 8) {
          if (s.legs) return { err: { InstructionError: [k + 1, { Custom: 21 }] } };
          if (tag8Epoch(tx) !== s.epoch) return { err: { InstructionError: [k + 1, { Custom: 19 }] } };
          s.closed = true;
        }
      }
      if (apply) Object.assign(chain, s);
      return { err: null };
    };
    let cycles = 0;
    for (; cycles < 3 && !chain.closed; ) {
      cycles++;
      const c = cconn([{ pubkey: pf, data: atEpoch(chain.epoch) }], () => ({ err: null }));
      const conn = c.conn as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
      let probed = false;
      conn.simulateTransaction = (async (tx: VersionedTransaction, o?: { accounts?: { addresses: string[] } }) => {
        if (!probed) { probed = true; return { context: { slot: 1 }, value: { err: { InstructionError: [1, { Custom: 61 }] }, logs: [] } }; }
        const before = { ...chain };
        const r = run(tx, true);
        const post = atEpoch(chain.epoch);
        Object.assign(chain, before);
        return { context: { slot: 1 }, value: { err: r.err, logs: [], accounts: o?.accounts ? [{ data: [post.toString("base64"), "base64"] }] : undefined } };
      }) as never;
      conn.sendRawTransaction = (async (raw: Buffer) => { run(VersionedTransaction.deserialize(raw), true); return "5ig1111111111111111111111111111111111111111111111111111111111111"; }) as never;
      await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState());
    }
    assert.equal(chain.closed, true);
    assert.equal(cycles, 1, "closes in the same cycle the legs detach");
  });
  it("vault LP: tag 101(0) detaches its legs (epoch 0 -> 1); finish() tag 8 lands in the same cycle", async () => {
    const reg = deriveLpVaultRegistry(WRAPPER, SOL)[0];
    const lp = PF();
    const lpAt = (epoch: bigint): Buffer => { const b = atEpoch(epoch); reg.toBuffer().copy(b, 80); reg.toBuffer().copy(b, 116); return b; };
    const chain = { epoch: 0n, legs: true, closed: false };
    const run = (tx: VersionedTransaction): { err: unknown; s: typeof chain } => {
      const s = { ...chain };
      for (const [k, ix] of nonComputeBudgetCompiled(tx.message.compiledInstructions, tx.message.staticAccountKeys).entries()) {
        if (ix.data[0] === 101 && ix.data[1] === 0) { if (s.legs) { s.legs = false; s.epoch++; } }
        else if (ix.data[0] === 101) { /* topup: nothing pending, ok */ }
        else if (ix.data[0] === 8) {
          if (s.legs) return { err: { InstructionError: [k + 1, { Custom: 21 }] }, s };
          if (Buffer.from(ix.data).readBigUInt64LE(17) !== s.epoch) return { err: { InstructionError: [k + 1, { Custom: 19 }] }, s };
          s.closed = true;
        }
      }
      return { err: null, s };
    };
    let cycles = 0;
    for (; cycles < 3 && !chain.closed; ) {
      cycles++;
      const c = cconn([{ pubkey: lp, data: lpAt(chain.epoch) }], () => ({ err: null }), { vaultLp: { state: vaultLpStateBuf(reg, lp, WALLET), registry: registryBuf() } });
      const conn = c.conn as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
      let probed = false;
      conn.simulateTransaction = (async (tx: VersionedTransaction, o?: { accounts?: { addresses: string[] } }) => {
        if (!probed) { probed = true; return { context: { slot: 1 }, value: { err: { InstructionError: [1, { Custom: 61 }] }, logs: [] } }; }
        const r = run(tx);
        return { context: { slot: 1 }, value: { err: r.err, logs: [], accounts: o?.accounts ? [{ data: [lpAt(r.s.epoch).toString("base64"), "base64"] }] : undefined } };
      }) as never;
      conn.sendRawTransaction = (async (raw: Buffer) => { const r = run(VersionedTransaction.deserialize(raw)); if (!r.err) Object.assign(chain, r.s); return "5ig1111111111111111111111111111111111111111111111111111111111111"; }) as never;
      await cleanupResolvedPortfolios(c.conn, KEEPER, SOL, MINT, false, CUCFG, new CleanupState(), AFTER_GRACE);
    }
    assert.equal(chain.closed, true);
    assert.equal(cycles, 1, "vault LP closes in the cycle its legs detach");
  });
});
