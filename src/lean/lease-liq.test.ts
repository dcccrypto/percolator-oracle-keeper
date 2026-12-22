// keeper#567 council r1 finding 6: a lease refusal (this host is not the leader, or its renewal is behind) says nothing about the leg,
// so it must not put the leg into the 15 s..600 s failure backoff nor count as a failed liquidation.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { loadLeanConfig } from "./config.ts";
import { LeanLiquidator } from "./liquidation.ts";
import { txDefaults } from "./tx.ts";
txDefaults.pollMs = 1; txDefaults.budgetMs = 60;
import { IX, parseMarket } from "./vendor/percolator-cli/lean/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BANK = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-bankrupt.json"), "utf8"));
type Row = { address: string; owner: string; lamports: number; b64: string };
const sigOf = (raw: Buffer) => bs58.encode(Transaction.from(raw).signature!);
const isLiq = (raw: Buffer) => Transaction.from(raw).instructions.some((i) => i.programId.toBase58() === BANK.percolator && i.data[0] === IX.Liquidate);
const liqIx = () => ({ programId: new PublicKey(BANK.percolator), keys: [], data: Buffer.from([IX.Liquidate, 0]) }) as any;

/**
 * A chain + node model under a fake Connection. `send(n, raw)` decides per send: "take" (lands, reply ok), "take-throw:<msg>" (lands, reply lost / wrong),
 * "refuse:<msg>" (not taken). `status(n)` false = the status lookup fails. Block height grows by `heightPerCall` per status lookup.
 */
function chain(o: { send?: (n: number, raw: Buffer) => string; status?: (n: number) => boolean; lastValid?: number; heightPerCall?: number } = {}) {
  const byKey = new Map<string, Row>((BANK.accounts as Row[]).map((r) => [r.address, r]));
  const mk = (r: Row | undefined) => (r ? { data: Buffer.from(r.b64, "base64"), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } : null);
  const base = Math.max(...Object.values<any>(BANK.markets).map((m) => Number(parseMarket(Buffer.from(byKey.get(m.market)!.b64, "base64")).lastOracleSlot)));
  const sent: Buffer[] = [], landed = new Set<string>();
  let sends = 0, statusCalls = 0, height = 1, slot = 10_000;
  const conn: any = {
    rpcEndpoint: "http://127.0.0.1:1",
    getSlot: async () => base + 20,
    getAccountInfo: async (k: PublicKey) => mk(byKey.get(k.toBase58())),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map((k) => mk(byKey.get(k.toBase58()))),
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => ({ context: { slot: base + 20 }, value: ks.map((k) => mk(byKey.get(k.toBase58()))) }),
    getProgramAccounts: async () => (BANK.accounts as Row[]).filter((r) => r.owner === BANK.percolator).map((r) => ({ pubkey: new PublicKey(r.address), account: { data: Buffer.alloc(0), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } })),
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: height + (o.lastValid ?? 1_000_000) }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Buffer) => {
      sent.push(raw); const d = (o.send ?? (() => "take"))(++sends, raw);
      if (d.startsWith("take")) landed.add(sigOf(raw));
      if (d === "take") return sigOf(raw);
      throw new Error(d.slice(d.indexOf(":") + 1));
    },
    getSignatureStatuses: async (sigs: string[]) => {
      statusCalls++; height += o.heightPerCall ?? 0; slot += 2;
      if (o.status && !o.status(statusCalls)) throw new Error("429 Too Many Requests");
      return { context: { slot }, value: sigs.map((s) => (landed.has(s) ? { confirmationStatus: "confirmed", err: null } : null)) };
    },
    getEpochInfo: async () => ({ blockHeight: height, absoluteSlot: slot }),
    getBlockHeight: async () => height,
  };
  return { conn, sent, landed, setHeight: (h: number) => { height = h; }, getHeight: () => height, liqSigs: () => new Set(sent.filter(isLiq).map(sigOf)), landedLiq: () => sent.filter(isLiq).map(sigOf).filter((s, i, a) => landed.has(s) && a.indexOf(s) === i) };
}
function liquidator(conn: any) {
  const cfg = loadLeanConfig(BANK, { LEAN_CLUSTER: "local" });
  const lines: string[] = []; const c = { t: 1_000_000 };
  const l = new LeanLiquidator({ conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer: Keypair.generate(), takeoverPortfolios: [], live: true, log: (x) => lines.push(x), now: () => c.t });
  return { l, lines, c };
}
// like the keeper's loop (run -> safeTick), a tick whose init fee-account create is handed back IN FLIGHT (slow machine vs the 60 ms test budget) is survived and init re-runs next tick; any other thrown error still fails the test
async function ticks(l: LeanLiquidator, c: { t: number }, n: number) { for (let i = 0; i < n; i++) { try { await l.tick(); } catch (e) { if (!/^UNCONFIRMED/.test(String((e as Error)?.message))) throw e; } c.t += 3_000; } }


test("liquidation: a LeaseRefusal is not a liquidation failure; the leg is retried within seconds once the lease allows signing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-liq-"));
  const leaseFile = path.join(dir, "lease.json");
  const save = { f: process.env.LEAN_LEASE_FILE, e: process.env.LEAN_LEASE_EPOCH };
  const allow = () => fs.writeFileSync(leaseFile, JSON.stringify({ epoch: 1, ceiling: 10_000_000, deadlineMs: Date.now() + 3_600_000 }));
  process.env.LEAN_LEASE_FILE = leaseFile; process.env.LEAN_LEASE_EPOCH = "1";
  try {
    const ch = chain();
    const { l, lines, c } = liquidator(ch.conn);
    allow(); await l.init(); // the fee-account setup signs too: done while this host holds the lease
    fs.unlinkSync(leaseFile); // lease lost: every signature from here is refused
    await ticks(l, c, 1);
    assert.ok(lines.some((x) => /^NOT SIGNED \(lease\)/.test(x)), lines.join("\n"));
    assert.equal(l.stats.liquidations.failed, 0, "a lease refusal counted as a failed liquidation");
    assert.equal(ch.liqSigs().size, 0, "nothing signed or sent without the lease");
    allow(); // the lease allows signing again
    await ticks(l, c, 1); // the harness advances 3 s per tick: past the 2 s transient retry, well inside a 15 s failure backoff
    assert.ok(ch.liqSigs().size >= 1, `no Liquidate signed 3 s after the lease allowed it:\n${lines.join("\n")}`);
  } finally {
    if (save.f === undefined) delete process.env.LEAN_LEASE_FILE; else process.env.LEAN_LEASE_FILE = save.f;
    if (save.e === undefined) delete process.env.LEAN_LEASE_EPOCH; else process.env.LEAN_LEASE_EPOCH = save.e;
  }
});
