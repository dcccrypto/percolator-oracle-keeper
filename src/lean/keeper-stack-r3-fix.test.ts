// keeper-stack r3 follow-up (PROC-054): council r3 findings F1 and F2, as the seats reproduced them (risk-r3-break R3/R5, attacker-r3-break B2/B2b;
// ~/percolator-ops/ledger/council/2026-12-21-keeper-stack-r3/seats/), plus the entry-point refusal and the liveness counterparts.
// F1: a status that carries an error at `processed`/`confirmed` is NOT final (its fork can be dropped and the same bytes land elsewhere); only `finalized`,
//     or any error once the blockhash is provably expired, settles it as failed. F2: a signed transaction that cannot be written to the restart journal
//     is not sent; a LIVE entry point without a journal refuses to start.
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
import { IX, parseMarket } from "./vendor/percolator-cli/lean/index.js";

const saved = { ...txDefaults };
txDefaults.pollMs = 1; txDefaults.budgetMs = 60;
test.after(() => { Object.assign(txDefaults, saved); });
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, "../..");
const BANK = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-bankrupt.json"), "utf8"));
type Row = { address: string; owner: string; lamports: number; b64: string };
const sigOf = (raw: Buffer) => bs58.encode(Transaction.from(raw).signature!);
const isLiq = (raw: Buffer) => Transaction.from(raw).instructions.some((i) => i.programId.toBase58() === BANK.percolator && i.data[0] === IX.Liquidate);
// the keeper's own loop (run -> safeTick): a thrown tick is counted and the next tick runs
async function ticks(l: LeanLiquidator, c: { t: number }, n: number, stepMs = 3_000) { for (let i = 0; i < n; i++) { await l.safeTick(); c.t += stepMs; } }

// ---- chain model of the Risk seat (statusOf decides the status of each Liquidate signature) ----
function chain(o: { statusOf?: (sig: string, landed: Set<string>) => any; lastValid?: number } = {}) {
  const byKey = new Map<string, Row>((BANK.accounts as Row[]).map((r) => [r.address, r]));
  const mk = (r: Row | undefined) => (r ? { data: Buffer.from(r.b64, "base64"), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } : null);
  const base = Math.max(...Object.values<any>(BANK.markets).map((m) => Number(parseMarket(Buffer.from(byKey.get(m.market)!.b64, "base64")).lastOracleSlot)));
  const sent: Buffer[] = [], landed = new Set<string>(), liqSet = new Set<string>(), calls: string[] = [];
  let height = 1, slot = 10_000;
  const conn: any = {
    rpcEndpoint: "http://127.0.0.1:1",
    getSlot: async () => base + 20,
    getAccountInfo: async (k: PublicKey) => mk(byKey.get(k.toBase58())),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map((k) => mk(byKey.get(k.toBase58()))),
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => { calls.push("snapshot"); return { context: { slot: base + 20 }, value: ks.map((k) => mk(byKey.get(k.toBase58()))) }; },
    getProgramAccounts: async () => (BANK.accounts as Row[]).filter((r) => r.owner === BANK.percolator).map((r) => ({ pubkey: new PublicKey(r.address), account: { data: Buffer.alloc(0), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } })),
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: height + (o.lastValid ?? 1_000_000) }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Buffer) => { sent.push(raw); if (!isLiq(raw)) landed.add(sigOf(raw)); else liqSet.add(sigOf(raw)); return sigOf(raw); },
    getSignatureStatuses: async (sigs: string[]) => { calls.push("status"); slot += 2; return { context: { slot }, value: sigs.map((s) => (o.statusOf && !landed.has(s) ? o.statusOf(s, landed) : landed.has(s) ? { confirmationStatus: "confirmed", err: null } : null)) }; },
    getEpochInfo: async () => ({ blockHeight: height, absoluteSlot: slot }),
  };
  return { conn, sent, landed, calls, setHeight: (h: number) => { height = h; }, liqSigs: () => new Set(sent.filter(isLiq).map(sigOf)) };
}
function mkLiq(conn: any, extra: { inflightFile?: string; payer?: Keypair } = {}) {
  const cfg = loadLeanConfig(BANK, { LEAN_CLUSTER: "local" });
  const lines: string[] = []; const c = { t: 1_000_000 };
  const l = new LeanLiquidator({ conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer: extra.payer ?? Keypair.generate(), takeoverPortfolios: [], live: true, log: (x) => lines.push(x), now: () => c.t, ...(extra.inflightFile ? { inflightFile: extra.inflightFile } : {}) });
  return { l, lines, c, cfg };
}

// ---- chain model of the Attacker seat (send decides per send: take / take-throw:<msg> / refuse:<msg>) ----
function sendChain(o: { send?: (n: number, raw: Buffer) => string; status?: (n: number) => boolean; lastValid?: number; heightPerCall?: number } = {}) {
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

const FORK_ERR = { InstructionError: [1, { Custom: 6 }] };
const liqLines = (lines: string[]) => lines.filter((x) => /LIQUID|FAILED|IN FLIGHT|EXPIRED|NOT SENT/.test(x)).map((x) => x.slice(0, 220)).join("\n");

// ================= F1 =================
test("F1 (risk R3): a status `processed` + err (its fork may be dropped) does NOT release the leg: no 2nd Liquidate while the 1st's blockhash is live", async () => {
  let first: string | null = null;
  const ch = chain({ statusOf: (s) => { if (first === null) first = s; return s === first ? { confirmationStatus: "processed", err: FORK_ERR } : null; } });
  const { l, lines, c } = mkLiq(ch.conn);
  await ticks(l, c, 12); // 36 s of keeper time; chain height stays 1, lastValid = 1_000_001
  assert.equal(ch.liqSigs().size, 1, `distinct signed Liquidates while the first's blockhash is live: ${ch.liqSigs().size}\n${liqLines(lines)}`);
});
test("F1: the same at `confirmed` + err: still held (only finalized is final)", async () => {
  let first: string | null = null;
  const ch = chain({ statusOf: (s) => { if (first === null) first = s; return s === first ? { confirmationStatus: "confirmed", err: FORK_ERR } : null; } });
  const { l, lines, c } = mkLiq(ch.conn);
  await ticks(l, c, 8);
  assert.equal(ch.liqSigs().size, 1, liqLines(lines));
});
test("F1 liveness: once the error is FINALIZED the leg is released as failed (backoff, then planned again)", async () => {
  let first: string | null = null, fin = false;
  const ch = chain({ statusOf: (s) => { if (first === null) first = s; return s === first ? { confirmationStatus: fin ? "finalized" : "processed", err: FORK_ERR } : null; } });
  const { l, lines, c } = mkLiq(ch.conn);
  await ticks(l, c, 3);
  assert.equal(ch.liqSigs().size, 1, liqLines(lines));
  fin = true;
  await ticks(l, c, 10); // the failure backoff of a mode-0 leg is 15 s
  assert.ok(lines.some((x) => /FAILED/.test(x)), liqLines(lines));
  assert.ok(ch.liqSigs().size >= 2, `after a finalized failure the leg is planned and signed again\n${liqLines(lines)}`);
});
test("F1 liveness: an error status that never finalizes is released once the blockhash PROVABLY expired (it can never land again)", async () => {
  let first: string | null = null;
  const ch = chain({ lastValid: 20, statusOf: (s) => { if (first === null) first = s; return s === first ? { confirmationStatus: "processed", err: FORK_ERR } : null; } });
  const { l, lines, c } = mkLiq(ch.conn);
  await ticks(l, c, 3);
  assert.equal(ch.liqSigs().size, 1, liqLines(lines));
  ch.setHeight(1_000); // far past lastValid + 5
  await ticks(l, c, 4);
  assert.ok(lines.some((x) => /FAILED \(on chain, settled late\)/.test(x)), liqLines(lines));
});

// ================= F2 =================
test("F2 (risk R5): the journal cannot be written -> the Liquidate is NOT sent; a restart signs nothing that could land twice", async () => {
  const file = path.join(os.tmpdir(), `no-such-dir-${process.pid}-${Date.now()}`, "health.inflight.json"); // parent dir missing: every write fails
  const ch = chain({ statusOf: () => { throw new Error("fetch failed"); } }); // status outage: nothing settles
  const payer = Keypair.generate();
  const a = mkLiq(ch.conn, { inflightFile: file, payer });
  await ticks(a.l, a.c, 2);
  const b = mkLiq(ch.conn, { inflightFile: file, payer }); // restart
  b.c.t = a.c.t;
  await ticks(b.l, b.c, 2);
  assert.ok(ch.liqSigs().size <= 1, `distinct SENT Liquidates across a restart with an unwritable journal: ${ch.liqSigs().size}\n${liqLines(a.lines)}\n--\n${liqLines(b.lines)}`);
  assert.ok(a.lines.some((x) => /NOT SENT .*in-flight journal/.test(x)), liqLines(a.lines));
  assert.ok(a.l.health(2_000).reasons.some((r) => /journal/.test(r)));
});
test("F2 (attacker B2): journal not writable + lost answers + restart: no 2nd Liquidate for the leg", async () => {
  const file = path.join(os.tmpdir(), `nonexistent-dir-att-${process.pid}-${Date.now()}`, "health.inflight.json");
  const ch = sendChain({ send: (_n, raw) => (isLiq(raw) ? "take-throw:fetch failed: ETIMEDOUT" : "take") });
  const st = ch.conn.getSignatureStatuses; ch.conn.getSignatureStatuses = async (sigs: string[]) => { if (ch.sent.filter(isLiq).some((r) => sigOf(r) === sigs[0])) throw new Error("fetch failed"); return st(sigs); };
  const cfg = loadLeanConfig(BANK, { LEAN_CLUSTER: "local" }), payer = Keypair.generate(), c = { t: 1_000_000 };
  const mkL = (lines: string[]) => new LeanLiquidator({ conn: ch.conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer, takeoverPortfolios: [], live: true, log: (x) => lines.push(x), now: () => c.t, inflightFile: file });
  const l1lines: string[] = [], l1 = mkL(l1lines);
  await ticks(l1, c, 1);
  const l2lines: string[] = [], l2 = mkL(l2lines);
  await ticks(l2, c, 1);
  assert.ok(ch.liqSigs().size <= 1, `restarted keeper re-signed the leg: ${ch.liqSigs().size} distinct Liquidates sent\n${liqLines(l1lines)}\n--\n${liqLines(l2lines)}`);
});
test("F2 (attacker B2b): a live liquidator with NO journal configured says so", async () => {
  const ch = sendChain({ send: (_n, raw) => (isLiq(raw) ? "take-throw:fetch failed: ETIMEDOUT" : "take") });
  const cfg = loadLeanConfig(BANK, { LEAN_CLUSTER: "local" }), lines: string[] = [], c = { t: 1_000_000 };
  const l = new LeanLiquidator({ conn: ch.conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer: Keypair.generate(), takeoverPortfolios: [], live: true, log: (x) => lines.push(x), now: () => c.t });
  await ticks(l, c, 1);
  assert.ok(l.health(2_000).reasons.some((r) => /journal/.test(r)) || lines.some((x) => /journal/.test(x)), "no journal and no alarm");
});
test("F2 (attacker B2b): a LIVE keeper process refuses to start without a journal; a health file (service path) or LEAN_INFLIGHT_FILE satisfies it; DRY needs none", async () => {
  const { inflightJournalFile } = await import("./liquidation.ts");
  assert.equal(typeof inflightJournalFile, "function", "liquidation.ts exports inflightJournalFile");
  assert.throws(() => inflightJournalFile({}, true), /refusing to run LIVE without an in-flight journal/);
  assert.throws(() => inflightJournalFile({ LEAN_HEALTH_FILE: "  ", LEAN_INFLIGHT_FILE: "" }, true), /refusing to run LIVE/);
  assert.equal(inflightJournalFile({ LEAN_HEALTH_FILE: "/run/A/health-relay.json" }, true), "/run/A/health-relay.inflight.json");
  assert.equal(inflightJournalFile({ LEAN_HEALTH_FILE: "/run/A/h", LEAN_INFLIGHT_FILE: "/j/x.json" }, true), "/j/x.json");
  assert.equal(inflightJournalFile({}, false), "");
  // the entry point calls it after the cluster/key guards and BEFORE the keeper (and anything that signs) is built
  const src = fs.readFileSync(path.join(ROOT, "src/lean-keeper.ts"), "utf8");
  const at = src.indexOf("inflightJournalFile(env, live)"), key = src.indexOf('loadKeypairFile(need("LEAN_KEYPAIR")'), build = src.indexOf("new LeanKeeper(");
  assert.ok(at > 0 && key > 0 && build > 0 && key < at && at < build, `order in lean-keeper.ts: key ${key}, journal ${at}, keeper ${build}`);
});
