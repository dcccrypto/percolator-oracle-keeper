// council keeper-stack-r1 round-1 findings 1 and 4 (Risk seat repros R1-R3, kept as regression tests): a transaction that may have landed is never re-signed before it is settled;
// an unclassified simulation error of one leg does not abort the tick.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { loadLeanConfig } from "./config.ts";
import { LeanLiquidator } from "./liquidation.ts";
import { sendIxs } from "./tx.ts";
import { IX, parseMarket } from "./vendor/percolator-cli/lean/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BANK = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-bankrupt.json"), "utf8"));
const env = (e: Record<string, string> = {}) => ({ LEAN_CLUSTER: "local", ...e });
type Row = { address: string; owner: string; lamports: number; b64: string };
function fakeConn(fx: any, over: { sim?: (tx: any, cfg?: any) => any } = {}) {
  const byKey = new Map<string, Row>((fx.accounts as Row[]).map((r) => [r.address, r]));
  const sent: Buffer[] = [];
  const mk = (r: Row | undefined) => (r ? { data: Buffer.from(r.b64, "base64"), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } : null);
  const base = Math.max(...Object.values<any>(fx.markets).map((m) => Number(parseMarket(Buffer.from(byKey.get(m.market)!.b64, "base64")).lastOracleSlot)));
  const conn: any = {
    rpcEndpoint: "http://127.0.0.1:1",
    getSlot: async () => base + 20,
    getAccountInfo: async (k: PublicKey) => mk(byKey.get(k.toBase58())),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map((k) => mk(byKey.get(k.toBase58()))),
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => ({ context: { slot: base + 20 }, value: ks.map((k) => mk(byKey.get(k.toBase58()))) }),
    getProgramAccounts: async () => (fx.accounts as Row[]).filter((r) => r.owner === fx.percolator).map((r) => ({ pubkey: new PublicKey(r.address), account: { data: Buffer.alloc(0), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } })),
    // a fresh blockhash on every call, as a real node gives after ~400 ms
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000_000 }),
    simulateTransaction: async (tx: any, cfg?: any) => (over.sim ? over.sim(tx, cfg) : { value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Buffer) => { sent.push(raw); return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
    getBlockHeight: async () => 1,
  };
  return { conn, sent };
}
const ixOf = (raw: Buffer) => Transaction.from(raw).instructions.filter((i) => i.programId.toBase58() === BANK.percolator);
const isLiq = (raw: Buffer) => ixOf(raw).some((i) => i.data[0] === IX.Liquidate);
function liquidator(conn: any, live: boolean) {
  const cfg = loadLeanConfig(BANK, env());
  const lines: string[] = []; const c = { t: 1_000_000 };
  const l = new LeanLiquidator({ conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer: Keypair.generate(), takeoverPortfolios: [], live, log: (x) => lines.push(x), now: () => c.t });
  return { l, lines, c };
}

// R1: the node ACCEPTED the Liquidate (it can land) but the HTTP response timed out. tx.ts header: "a transaction that may have landed is NEVER rebuilt unless its
// blockhash has provably expired". Expect: ONE signed Liquidate in flight. Observed: sendIxs rebuilds with a new blockhash -> a second, distinct Liquidate tx.
test("R1 a send whose response times out after the node accepted it is settled, not rebuilt: one Liquidate in flight", async () => {
  const f = fakeConn(BANK);
  let liqSends = 0;
  const ok = f.conn.sendRawTransaction;
  f.conn.sendRawTransaction = async (raw: Buffer, o: any) => { if (isLiq(raw)) { liqSends++; f.sent.push(raw); if (liqSends === 1) throw new Error("fetch failed: UND_ERR_HEADERS_TIMEOUT"); return "sig2"; } return ok(raw, o); };
  const { l, lines } = liquidator(f.conn, true);
  await l.tick();
  const liqTxs = f.sent.filter(isLiq);
  const hashes = new Set(liqTxs.map((r) => Transaction.from(r).recentBlockhash));
  assert.equal(liqTxs.length, 1, `expected one Liquidate in flight; got ${liqTxs.length} distinct signed txs (blockhashes ${hashes.size})\n${lines.slice(-3).join("\n")}`);
});

// R2: the same at the sendIxs level, with nothing else around it
test("R2 sendIxs alone: a transport timeout on sendRawTransaction does not re-sign before the first copy is settled", async () => {
  const f = fakeConn(BANK); const raws: Buffer[] = [];
  f.conn.sendRawTransaction = async (raw: Buffer) => { raws.push(raw); if (raws.length === 1) throw new Error("ETIMEDOUT"); return "s"; };
  const payer = Keypair.generate();
  const ix = { programId: new PublicKey(BANK.percolator), keys: [], data: Buffer.from([IX.Liquidate, 0]) } as any;
  await sendIxs(f.conn, payer, [ix], 200_000, [], { pollMs: 1, backoffMs: 1 });
  const sigs = new Set(raws.map((r) => Transaction.from(r).signature!.toString("hex")));
  assert.equal(sigs.size, 1, "a possibly-landed tx was rebuilt (different signature) before its blockhash expired");
});

// R3: an error the K-1 classifier does not know, thrown by the SIMULATION of one leg, escapes doLiquidation: the whole tick throws, nothing records a backoff,
// so the same leg is first again next tick and every liquidation/refresh queued behind it in that tick is skipped.
test("R3 an unclassified thrown simulation error on one leg is no verdict: the leg is sent once without one, and the tick is not aborted", async () => {
  let liqSims = 0;
  const f = fakeConn(BANK, { sim: (tx: any) => {
    const has = Transaction.populate(tx.message).instructions.some((i: any) => i.programId.toBase58() === BANK.percolator && i.data[0] === IX.Liquidate);
    if (has) { liqSims++; throw new Error("Transaction too large: 1290 > 1232"); }
    return { value: { err: null, logs: [] } };
  } });
  const { l, lines, c } = liquidator(f.conn, true);
  let threw = 0;
  for (let i = 0; i < 3; i++) { await l.tick().catch(() => threw++); c.t += 3_000; }
  assert.equal(l.stats.liqUnjudged, l.stats.liqSent); assert.ok(l.stats.liqSent >= 1); assert.equal(liqSims, l.stats.liqSent, "one attempt per signature"); assert.equal(l.stats.liquidations.failed, 0); assert.equal(threw, 0, "a per-leg simulation error must not abort the tick (later legs / refreshes are skipped)");
});

// R4: the blockhash of the first copy PROVABLY expires (a confirmed bank past lastValid + 5, then a history lookup from a node at least that far that does not
// know the signature): only then is a second copy signed. (r3: the first copy's bytes may be re-sent meanwhile; they are the same transaction.)
test("R4 a copy whose blockhash provably expired is rebuilt once (a new signature), not before", async () => {
  const f = fakeConn(BANK); const raws: Buffer[] = []; const ok = new Set<string>();
  const sigOf = (r: Buffer) => Transaction.from(r).signature!.toString("hex");
  let height = 1; f.conn.getBlockHeight = async () => height; f.conn.getEpochInfo = async () => ({ blockHeight: height, absoluteSlot: 1_000 });
  f.conn.getLatestBlockhash = async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 });
  f.conn.sendRawTransaction = async (raw: Buffer) => { raws.push(raw); if (raws.length === 1) { height = 200; throw new Error("ETIMEDOUT"); } if (new Set(raws.map(sigOf)).size > 1) ok.add(sigOf(raw)); return "s"; };
  f.conn.getSignatureStatuses = async (sigs: string[]) => ({ context: { slot: 1_000 }, value: sigs.map((s) => ([...ok].some((h) => Buffer.from(h, "hex").equals(Buffer.from(bs58.decode(s)))) ? { confirmationStatus: "confirmed", err: null } : null)) });
  const ix = { programId: new PublicKey(BANK.percolator), keys: [], data: Buffer.from([IX.Liquidate, 0]) } as any;
  await sendIxs(f.conn, Keypair.generate(), [ix], 200_000, [], { pollMs: 1, backoffMs: 1 });
  const order = raws.map(sigOf), first = order[0], second = order.find((x) => x !== first);
  assert.equal(new Set(order).size, 2, "exactly one rebuild after the proven expiry");
  assert.ok(order.lastIndexOf(first) < order.indexOf(second!), "no send of copy 1 after copy 2 was signed");
});
// R5: the first copy may have landed and its status cannot be established: nothing more is signed; the outcome is UNCONFIRMED (in flight)
test("R5 a status/height lookup that keeps failing after a send timeout never signs a second copy", async () => {
  const f = fakeConn(BANK); const raws: Buffer[] = [];
  f.conn.sendRawTransaction = async (raw: Buffer) => { raws.push(raw); throw new Error("ETIMEDOUT"); };
  f.conn.getSignatureStatuses = async () => { throw new Error("fetch failed"); };
  const ix = { programId: new PublicKey(BANK.percolator), keys: [], data: Buffer.from([IX.Liquidate, 0]) } as any;
  await assert.rejects(() => sendIxs(f.conn, Keypair.generate(), [ix], 200_000, [], { pollMs: 1, backoffMs: 1, settleChecks: 5 }), /UNCONFIRMED/);
  // r3: the same bytes are re-sent (one transaction); before r3 this asserted raws.length === 1, i.e. no re-send at all
  assert.equal(new Set(raws.map((r) => Transaction.from(r).signature!.toString("hex"))).size, 1, "a second signed copy");
});
// R6: a throwing history lookup in the confirmation loop is not an expiry and not a reason to rebuild
test("R6 a history lookup that throws after the blockhash expired keeps polling and does not rebuild", async () => {
  const f = fakeConn(BANK); const raws: Buffer[] = [];
  let calls = 0; f.conn.getBlockHeight = async () => 10_000_000;
  f.conn.sendRawTransaction = async (raw: Buffer) => { raws.push(raw); return "s"; };
  f.conn.getSignatureStatuses = async (_s: string[], o?: any) => { calls++; if (o?.searchTransactionHistory) { if (calls < 12) throw new Error("fetch failed"); return { value: [{ confirmationStatus: "confirmed", err: null }] }; } return { value: [null] }; };
  const ix = { programId: new PublicKey(BANK.percolator), keys: [], data: Buffer.from([IX.Liquidate, 0]) } as any;
  const sig = await sendIxs(f.conn, Keypair.generate(), [ix], 200_000, [], { pollMs: 1, backoffMs: 1 });
  assert.equal(raws.length, 1); assert.equal(sig, bs58.encode(Transaction.from(raws[0]).signature!)); // r3: the signature tx.ts signed (the fake node replies "s")
});

// R7: a send the node REFUSED (429 / 5xx gateway / preflight failure) is re-sent at once, no settling wait. r3: re-sent as the SAME bytes (before r3: a new
// copy, which was safe only if the refusal text was true; a 5xx / failover reply can hide a send that was taken, council r2 finding 1 (ii)/(iii)).
test("R7 a refused send (HTTP 429, 503, BlockhashNotFound preflight) is retried at once with the same bytes, no settling wait", async () => {
  for (const refusal of ["429 Too Many Requests: slow down", "503 Service Unavailable", "failed to send transaction: Transaction simulation failed: Blockhash not found"]) {
    const f = fakeConn(BANK); const raws: Buffer[] = []; let taken = false;
    f.conn.sendRawTransaction = async (raw: Buffer) => { raws.push(raw); if (raws.length === 1) throw new Error(refusal); taken = true; return "s"; };
    f.conn.getSignatureStatuses = async () => ({ value: [taken ? { confirmationStatus: "confirmed", err: null } : null] });
    const ix = { programId: new PublicKey(BANK.percolator), keys: [], data: Buffer.from([IX.Liquidate, 0]) } as any;
    const t0 = Date.now();
    await sendIxs(f.conn, Keypair.generate(), [ix], 200_000, [], { pollMs: 1, backoffMs: 1 });
    assert.equal(raws.length, 2, refusal);
    assert.equal(new Set(raws.map((r) => Transaction.from(r).signature!.toString("hex"))).size, 1, `${refusal}: the retry is the same transaction`);
    assert.ok(Date.now() - t0 < 2_000);
  }
});
