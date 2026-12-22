// council keeper-stack r3: the r2 finding-1 repros (i) last-attempt may-have-landed, (ii) 502/504/cut body, (iii) RpcFailover re-send hiding #0's outcome,
// plus a 429 storm, as regression tests of ONE invariant: for one liquidation intent the keeper never has two different signed transactions that could
// both land, and the text of a send error never decides whether a send landed (the chain does: status lookup, block height).
// Each chain below is a small model: a send that the node TAKES lands (its signature becomes known to the status lookup), whatever the reply says.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "../rpc-failover.ts";
import { loadLeanConfig } from "./config.ts";
import { LeanLiquidator } from "./liquidation.ts";
import { isTransientInfraError, sendIxs, txDefaults } from "./tx.ts";

// the liquidator calls sendIxs with the defaults: keep its in-call budget short here (rounds of 1 ms, 60 ms), so an unsettled send is handed back quickly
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

// ---- (i) the LAST send of a call has an unknown outcome (r2 convener-last-attempt + attacker t2) ----
test("(i) sendIxs: 429 x3 then a lost answer on a taken send: the error is in-flight (never transient) and carries the one signed tx", async () => {
  const ch = chain({ send: (n) => (n <= 3 ? "refuse:429 Too Many Requests" : n === 4 ? "take-throw:fetch failed: ETIMEDOUT" : "take"), status: () => false });
  let err: any; await sendIxs(ch.conn, Keypair.generate(), [liqIx()], 200_000, [], { pollMs: 1, budgetMs: 30_000, settleChecks: 8 }).catch((e) => (err = e));
  assert.ok(err, "settled although every status lookup failed");
  assert.match(String(err.message), /UNCONFIRMED/);
  assert.equal(isTransientInfraError(err), false, "an unknown outcome is not a transient error (the caller would re-sign in 2 s)");
  assert.equal(err.tx?.sig, sigOf(ch.sent[3]), "the error hands back the signed bytes that may land");
  assert.equal(new Set(ch.sent.map(sigOf)).size, 1, "one signed transaction across every send");
});
test("(i) liquidator: a Liquidate whose outcome stays unknown for several ticks is never re-signed; once the chain shows it, it counts as done", async () => {
  let lookupsOk = false, liq = 0;
  const ch = chain({ send: (_n, raw) => (!isLiq(raw) ? "take" : ++liq <= 3 ? "refuse:429 Too Many Requests" : liq === 4 ? "take-throw:fetch failed: ETIMEDOUT" : "take") });
  const st = ch.conn.getSignatureStatuses; ch.conn.getSignatureStatuses = async (sigs: string[]) => { if (!lookupsOk && ch.sent.filter(isLiq).some((r) => sigOf(r) === sigs[0])) throw new Error("fetch failed"); return st(sigs); };
  const { l, lines, c } = liquidator(ch.conn);
  await ticks(l, c, 4);
  assert.equal(ch.liqSigs().size, 1, `distinct signed Liquidates while the first is unsettled: ${ch.liqSigs().size}\n${lines.join("\n")}`);
  assert.equal(l.stats.inFlight, 1);
  lookupsOk = true;
  // the fixture does not change after a landing, so the same tick re-plans the leg after the settlement: what counts is the number of signed
  // Liquidates at the moment the first one is settled
  let atSettle = -1; const push = lines.push.bind(lines);
  lines.push = (...x: string[]) => { if (x.some((y) => /^LIQUIDATED \(settled late/.test(y))) atSettle = ch.liqSigs().size; return push(...x); };
  await ticks(l, c, 1);
  assert.equal(atSettle, 1, "signed Liquidates when the first one settled");
  assert.ok(l.stats.liquidations.mode0 >= 1, lines.join("\n"));
  assert.ok(lines.some((x) => /^LIQUIDATED \(settled late/.test(x)), lines.join("\n"));
});

// ---- (ii) a gateway 502/504/524 or a cut / non-JSON body after the node took the send (r2 attacker t1, t3) ----
const LOST = ["504 Gateway Timeout: <html>upstream timed out</html>", "502 Bad Gateway: upstream prematurely closed connection", "524: A timeout occurred",
  "invalid json response body at https://rpc.example/ reason: Unexpected end of JSON input", "Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON",
  "503 Service Unavailable", "429 Too Many Requests"];
test("(ii) sendIxs: every lost-answer shape after a TAKEN send settles that one transaction (no second signature)", async () => {
  const broke: string[] = [];
  for (const msg of LOST) {
    const ch = chain({ send: (n) => (n === 1 ? `take-throw:${msg}` : "take") });
    const sig = await sendIxs(ch.conn, Keypair.generate(), [liqIx()], 200_000, [], { pollMs: 1, budgetMs: 30_000 });
    if (new Set(ch.sent.map(sigOf)).size !== 1 || sig !== sigOf(ch.sent[0])) broke.push(msg.slice(0, 30));
  }
  assert.deepEqual(broke, []);
});
test("(ii) liquidator: Liquidate taken by the leader, gateway answers 504: one signed Liquidate, counted once", async () => {
  for (const msg of LOST) {
    let liq = 0;
    const ch = chain({ send: (_n, raw) => (isLiq(raw) && ++liq === 1 ? `take-throw:${msg}` : "take") });
    const { l, c, lines } = liquidator(ch.conn);
    for (let i = 0; i < 3 && l.stats.liquidations.mode0 === 0; i++) await ticks(l, c, 1);
    assert.equal(ch.liqSigs().size, 1, `${msg}: ${ch.liqSigs().size} distinct Liquidates\n${lines.join("\n")}`);
    assert.equal(l.stats.liquidations.mode0, 1, msg);
  }
});

// ---- (iii) the default devnet RpcFailover: #0 takes the send and its answer is lost, the failover hands the SAME bytes to #1 whose reply is a refusal ----
const P0 = "https://primary.example.com", F1 = "https://fallback.example.com";
type Reply = "alreadyProcessed" | "blockhashNotFound" | "503" | "429";
function failoverNet(fallbackReply: Reply) {
  const t0 = Date.now(), landed = new Set<string>(), sentSigs: string[] = [];
  let p0Sends = 0, id: unknown = 1;
  const j = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
  const jerr = (code: number, message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { status: 200 });
  const base: FetchLike = async (input, init) => {
    const url = String(input), body = JSON.parse(String(init?.body)), m = body.method as string; id = body.id;
    const slot = 500_000 + Math.floor(((Date.now() - t0) * 2.5) / 1000);
    switch (m) {
      case "getGenesisHash": return j(GENESIS_HASH.devnet);
      case "getSlot": return j(slot);
      case "getBlockTime": return j(Math.floor(Date.now() / 1000) - 2);
      case "getRecentPerformanceSamples": return j(Array.from({ length: 5 }, (_, i) => ({ slot: slot - i * 150, numSlots: 150, numTransactions: 1000, samplePeriodSecs: 60 })));
      case "getLatestBlockhash": return j({ context: { slot }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000_000 } });
      case "getBlockHeight": return j(1);
      case "getEpochInfo": return j({ absoluteSlot: slot, blockHeight: 1, epoch: 1, slotIndex: 1, slotsInEpoch: 432000, transactionCount: 1 });
      case "getSignatureStatuses": return j({ context: { slot }, value: (body.params[0] as string[]).map((s) => (landed.has(s) ? { slot, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: "confirmed" } : null)) });
      case "sendTransaction": {
        const sig = sigOf(Buffer.from(body.params[0], "base64"));
        if (url.startsWith(P0)) {
          p0Sends++; sentSigs.push(sig); landed.add(sig);
          if (p0Sends === 1) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
          return j(sig);
        }
        if (fallbackReply === "alreadyProcessed") return landed.has(sig) ? jerr(-32002, "Transaction simulation failed: This transaction has already been processed") : j(sig);
        if (fallbackReply === "blockhashNotFound") return jerr(-32002, "Transaction simulation failed: Blockhash not found");
        if (fallbackReply === "503") return new Response("Service Unavailable", { status: 503 });
        return new Response("Too many requests for a specific RPC call", { status: 429 });
      }
      default: return j(null);
    }
  };
  return { base, landed, sentSigs };
}
for (const reply of ["alreadyProcessed", "blockhashNotFound", "503", "429"] as Reply[]) {
  test(`(iii) RpcFailover: #0 took the send and lost the answer, #1 answers ${reply}: one signed transaction, and it is the one reported`, async () => {
    const net = failoverNet(reply);
    const fo = new RpcFailover({ cluster: "devnet", urls: [P0, F1], base: net.base, log: () => {} });
    await fo.fanoutEndpoints().catch(() => undefined);
    const conn = new Connection(P0, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: fo.fetch as typeof fetch });
    const ix = { programId: new PublicKey("11111111111111111111111111111111"), keys: [], data: Buffer.from([7, 0]) } as any;
    let threw: unknown = null;
    const sig = await sendIxs(conn, Keypair.generate(), [ix], 200_000, [], { pollMs: 1, budgetMs: 30_000, settleChecks: 8 }).catch((e) => { threw = e; return null; });
    assert.equal(new Set(net.sentSigs).size, 1, `distinct signed txs reaching the leader: ${new Set(net.sentSigs).size}; threw ${threw ? String((threw as Error).message).slice(0, 100) : "no"}`);
    assert.equal(sig, net.sentSigs[0]);
  });
}

// ---- 429 storm: most sends and status lookups answer 429; the liquidation still lands, with one signature ----
test("429 storm: 2 of 3 sends and every other status lookup answer 429: the Liquidate lands within a few ticks, one signature", async () => {
  const ch = chain({ send: (n) => (n % 3 === 0 ? "take" : "refuse:429 Too Many Requests"), status: (n) => n % 2 === 0 });
  const { l, c, lines } = liquidator(ch.conn);
  for (let i = 0; i < 10 && l.stats.liquidations.mode0 === 0; i++) await ticks(l, c, 1);
  assert.equal(l.stats.liquidations.mode0, 1, lines.join("\n"));
  assert.equal(ch.liqSigs().size, 1, `${ch.liqSigs().size} distinct signed Liquidates`);
});
test("429 storm, sendIxs alone: 9 of 10 sends refused, status lookups flaky: confirms with one signature inside the budget", async () => {
  const ch = chain({ send: (n) => (n % 10 === 0 ? "take" : "refuse:429 Too Many Requests"), status: (n) => n % 3 !== 0 });
  const sig = await sendIxs(ch.conn, Keypair.generate(), [liqIx()], 200_000, [], { pollMs: 1, budgetMs: 30_000 });
  assert.equal(new Set(ch.sent.map(sigOf)).size, 1); assert.equal(sig, sigOf(ch.sent[0]));
});

// ---- expiry: the only way to a second signature ----
test("expiry: a preflight program refusal holds the leg until the blockhash PROVABLY expires, then the leg is planned again (a new signature)", async () => {
  // the first Liquidate is refused in preflight (another liquidator raced it); nothing lands; the chain's block height then passes lastValid
  let liq = 0;
  const ch = chain({ lastValid: 150, send: (_n, raw) => (isLiq(raw) && ++liq === 1 ? "refuse:failed to send transaction: Transaction simulation failed: Error processing Instruction 1: custom program error: 0x7b" : "take") });
  const { l, c, lines } = liquidator(ch.conn);
  await ticks(l, c, 1);
  assert.equal(ch.liqSigs().size, 1);
  assert.equal(ch.sent.filter(isLiq).length, 1, "a program refusal is not re-sent");
  await ticks(l, c, 3);
  assert.equal(ch.liqSigs().size, 1, "held while its blockhash is live");
  assert.equal(l.stats.inFlight, 1);
  ch.setHeight(ch.getHeight() + 150 + 6); // the cluster passes lastValid + 5
  for (let i = 0; i < 4 && l.stats.liquidations.mode0 === 0; i++) await ticks(l, c, 1);
  assert.ok(lines.some((x) => /^EXPIRED unlanded LIQUIDATE/.test(x)), lines.join("\n"));
  assert.equal(l.stats.liquidations.mode0, 1, lines.join("\n"));
  const order = ch.sent.filter(isLiq).map(sigOf), first = order[0], second = order.find((x) => x !== first)!;
  assert.equal(new Set(order).size, 2);
  assert.ok(order.lastIndexOf(first) < order.indexOf(second));
});
test("expiry proof: a history node BEHIND the bank that showed the expired height does not prove expiry (cross-node residual, r2 note 7)", async () => {
  const ch = chain({ send: () => "take-throw:fetch failed: ETIMEDOUT" });
  ch.landed.clear();
  // the bank that says "past lastValid" is at slot 9e9; every history answer is from an earlier slot
  ch.conn.getEpochInfo = async () => ({ blockHeight: 10_000_000, absoluteSlot: 9_000_000_000 });
  ch.conn.getBlockHeight = async () => 10_000_000; // (what the r1/r2 code asked: a height from one node, then a history lookup from any node)
  ch.conn.sendRawTransaction = async (raw: Buffer) => { ch.sent.push(raw); throw new Error("fetch failed: ETIMEDOUT"); };
  await assert.rejects(() => sendIxs(ch.conn, Keypair.generate(), [liqIx()], 200_000, [], { pollMs: 1, budgetMs: 30_000, settleChecks: 12 }), /UNCONFIRMED/);
  assert.equal(new Set(ch.sent.map(sigOf)).size, 1);
});
test("health: a signed transaction unsettled for longer than one blockhash lifetime is reported, and still not re-signed", async () => {
  const ch = chain({ send: (_n, raw) => (isLiq(raw) ? "refuse:fetch failed: ETIMEDOUT" : "take") });
  const st = ch.conn.getSignatureStatuses; ch.conn.getSignatureStatuses = async (sigs: string[]) => { if (ch.sent.filter(isLiq).some((r) => sigOf(r) === sigs[0])) throw new Error("fetch failed"); return st(sigs); };
  const { l, c } = liquidator(ch.conn);
  await ticks(l, c, 1); c.t += 200_000; await ticks(l, c, 1);
  const h = l.health(2_000);
  assert.ok(h.reasons.some((r) => /in flight/.test(r)), JSON.stringify(h));
  assert.equal(ch.liqSigs().size, 1);
});

// ---- restart: the in-flight set survives a keeper restart (journal written BEFORE the first send) ----
test("restart: an unsettled Liquidate is journaled before its first send; a restarted keeper settles it and signs nothing new for that leg meanwhile", async () => {
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kr3-journal-")), file = path.join(dir, "health-crank.inflight.json");
  let lookupsOk = false, journaledAtFirstSend = false, liq = 0;
  const ch = chain({ send: (_n, raw) => {
    if (!isLiq(raw)) return "take";
    if (++liq === 1) journaledAtFirstSend = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).entries.some((e: any) => e.sig === sigOf(raw));
    return "take-throw:fetch failed: ETIMEDOUT";
  } });
  const st = ch.conn.getSignatureStatuses; ch.conn.getSignatureStatuses = async (sigs: string[]) => { if (!lookupsOk && ch.sent.filter(isLiq).some((r) => sigOf(r) === sigs[0])) throw new Error("fetch failed"); return st(sigs); };
  const cfg = loadLeanConfig(BANK, { LEAN_CLUSTER: "local" }), payer = Keypair.generate(), c = { t: 1_000_000 };
  const mkL = (lines: string[]) => new LeanLiquidator({ conn: ch.conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer, takeoverPortfolios: [], live: true, log: (x) => lines.push(x), now: () => c.t, inflightFile: file });
  const l1lines: string[] = [], l1 = mkL(l1lines);
  await ticks(l1, c, 2);
  assert.ok(journaledAtFirstSend, "the signed Liquidate was journaled before it was first sent");
  assert.equal(ch.liqSigs().size, 1);
  // restart: a new process (new liquidator object) with the same journal
  const l2lines: string[] = [], l2 = mkL(l2lines);
  await ticks(l2, c, 3);
  assert.ok(l2lines.some((x) => /^restored 1 unsettled transaction/.test(x)), l2lines.join("\n"));
  assert.equal(ch.liqSigs().size, 1, `a restarted keeper signed a new Liquidate while the first was unsettled\n${l2lines.join("\n")}`);
  lookupsOk = true;
  let atSettle = -1; const push = l2lines.push.bind(l2lines);
  l2lines.push = (...x: string[]) => { if (x.some((y) => /^LIQUIDATED \(settled late/.test(y))) atSettle = ch.liqSigs().size; return push(...x); };
  await ticks(l2, c, 1);
  assert.equal(atSettle, 1);
  // a journal of another payer is ignored
  const other = new LeanLiquidator({ conn: ch.conn, percolator: cfg.percolator, dex: cfg.dex, targets: [], payer: Keypair.generate(), takeoverPortfolios: [], live: true, log: () => {}, now: () => c.t, inflightFile: file });
  await other.init(); assert.equal(other.stats.inFlight, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- r2 LOW/NOTE items closed in r3 ----
test("r2 note 7: a THROWN simulation of a refresh batch backs that refresh off and does not abort the tick", async () => {
  const ch = chain();
  ch.conn.simulateTransaction = async (tx: any) => {
    const hasLiq = (tx.instructions ?? []).some((i: any) => i.programId.toBase58() === BANK.percolator && i.data[0] === IX.Liquidate);
    if (!hasLiq) throw new Error("Transaction too large: 1290 > 1232");
    return { value: { err: null, logs: [] } };
  };
  const { l, c, lines } = liquidator(ch.conn);
  let threw: unknown = null;
  await l.tick().catch((e) => { threw = e; }); c.t += 3_000;
  assert.equal(threw, null, `the tick threw: ${String((threw as Error | null)?.message)}`);
  assert.ok(lines.some((x) => /^FAILED \(simulation\) REFRESH .*simulation threw/.test(x)), lines.join("\n"));
  assert.ok(l.health(2_000).reasons.some((r) => /backing off/.test(r)));
});
test("r2 LOW 3/4: the devnet pyth pusher is opt-in (--live or LEAN_LIVE=1, dry-run switch wins) and says DRY before anything else", async () => {
  const { spawnSync } = await import("node:child_process");
  const ROOT = path.join(HERE, "../..");
  const run = (args: string[], env: Record<string, string>) => { const r = spawnSync(process.execPath, ["--import", "tsx/esm", path.join(ROOT, "src/lean-pyth-pusher.ts"), ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", ...env }, encoding: "utf8", timeout: 30_000 }); return { out: `${r.stdout}\n${r.stderr}`, code: r.status }; };
  const cases: [string[], Record<string, string>, RegExp][] = [
    [[], {}, /pyth pusher mode: DRY \(no --live/], [["--live"], {}, /pyth pusher mode: LIVE/], [[], { LEAN_LIVE: "1" }, /pyth pusher mode: LIVE/],
    [["--live"], { DRY_RUN: "true" }, /pyth pusher mode: DRY/], [["--live", "--dry-run"], {}, /pyth pusher mode: DRY/], [[], { LEAN_LIVE: "1", KEEPER_DRY_RUN: "1" }, /pyth pusher mode: DRY/],
  ];
  for (const [args, env, want] of cases) {
    const r = run(args, env);
    assert.match(r.out, want, JSON.stringify({ args, env }) + r.out);
    assert.match(r.out, /LEAN_STACK_MANIFEST is required/, "the mode is decided before any file or network is touched"); assert.equal(r.code, 2);
  }
});

// ---- r3 localnet finding: the blockhash fetch BEFORE signing is retried inside the call (nothing is signed yet, so a retry cannot duplicate) ----
test("r3 regression: 429s on getLatestBlockhash before signing are retried in the same call; one signature, no error", async () => {
  const ch = chain(); let bh = 0; const real = ch.conn.getLatestBlockhash;
  ch.conn.getLatestBlockhash = async (...a: any[]) => { if (++bh <= 2) throw new Error("failed to get recent blockhash: Error: 429 Too Many Requests: rate limited"); return real(...a); };
  const sig = await sendIxs(ch.conn, Keypair.generate(), [liqIx()], 200_000, [], { pollMs: 1, budgetMs: 30_000, backoffMs: 1 });
  assert.equal(bh, 3); assert.equal(new Set(ch.sent.map(sigOf)).size, 1); assert.equal(sig, sigOf(ch.sent[0]));
  // a non-transient error before signing (e.g. a bad signer set) is not retried
  let n = 0; ch.conn.getLatestBlockhash = async () => { n++; throw new Error("invalid params: something structural"); };
  await assert.rejects(() => sendIxs(ch.conn, Keypair.generate(), [liqIx()], 200_000, [], { pollMs: 1, budgetMs: 30_000, backoffMs: 1 }), /structural/); assert.equal(n, 1);
});

// ---- r3 localnet run 3 finding: under a status outage every send waited the full in-call budget, serially: refreshes held the liquidation tick for minutes ----
test("r3 regression: status outage: a liquidation send is handed back in flight within the SHORT liquidator budget (not 12 s) and the tick's remaining refreshes are deferred", async () => {
  const saved = { ...txDefaults };
  txDefaults.pollMs = 400; txDefaults.budgetMs = 12_000; // production defaults (local cluster)
  try {
    const ch = chain();
    const { l, c, lines } = liquidator(ch.conn);
    await l.init(); // (fee token account created while statuses still answer)
    ch.conn.getSignatureStatuses = async () => { throw new Error("503 Service Unavailable"); }; // from now nothing can be confirmed; sends still land
    const t0 = Date.now(); await l.tick(); const ms = Date.now() - t0; c.t += 3_000;
    assert.equal(l.stats.inFlight, 1, lines.join("\n"));
    assert.ok(lines.some((x) => /^IN FLIGHT LIQUIDATE/.test(x)), lines.join("\n"));
    assert.ok(lines.some((x) => /^DEFERRED refreshes/.test(x)), lines.join("\n"));
    assert.equal(ch.sent.filter((r) => !isLiq(r)).length, 1, "only the init's fee-account create; no refresh was signed in a tick whose send outcome cannot be read");
    assert.ok(ms < 6_000, `one liquidation tick under a status outage took ${ms} ms (budget max(3 s, 3 polls))`);
  } finally { Object.assign(txDefaults, saved); }
});

test("init: a fee-account create whose outcome is unknown makes init run again next tick (re-read, create only if still missing)", async () => {
  const ch = chain(); let ataSends = 0;
  const st = ch.conn.getSignatureStatuses;
  ch.conn.getSignatureStatuses = async (sigs: string[]) => { if (ch.sent.some((r) => !isLiq(r) && sigOf(r) === sigs[0]) && ataSends < 2) throw new Error("503"); return st(sigs); };
  const send = ch.conn.sendRawTransaction; ch.conn.sendRawTransaction = async (raw: Buffer, o: any) => { if (!isLiq(raw)) ataSends = new Set(ch.sent.filter((r) => !isLiq(r)).map(sigOf).concat(sigOf(raw))).size; return send(raw, o); };
  const { l, c, lines } = liquidator(ch.conn);
  await l.tick().catch(() => undefined); c.t += 3_000;
  await l.tick().catch(() => undefined); c.t += 3_000;
  assert.ok(lines.some((x) => /created the liquidator's fee token account/.test(x)), lines.join("\n"));
});

test("r3 localnet run 4: a 429 (plain-text body) or 503 on the boot-time local genesis read is retried, not FATAL; a non-JSON 200 still fails", async () => {
  const { buildLeanRpc } = await import("./rpc.ts");
  const G = "LocalGenesis11111111111111111111111111111111";
  const answers: Array<() => Response> = [
    () => new Response("rate limited", { status: 429, headers: { "retry-after": "1" } }),
    () => new Response("unavailable", { status: 503 }),
    () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: G }), { status: 200 }),
  ];
  let calls = 0; const logs: string[] = [];
  const node = (async () => answers[Math.min(calls++, answers.length - 1)]()) as any;
  const rpc = await buildLeanRpc({ cluster: "local", primary: "http://127.0.0.1:1", env: {}, base: node, log: (l) => logs.push(l) });
  assert.equal(rpc.genesis, G); assert.equal(calls, 3);
  assert.equal(logs.filter((l) => /local genesis read failed transiently/.test(l)).length, 2);
  const html = (async () => new Response("<html>not an rpc</html>", { status: 200 })) as any;
  await assert.rejects(() => buildLeanRpc({ cluster: "local", primary: "http://127.0.0.1:1", env: {}, base: html }), /getGenesisHash: HTTP 200 \(no JSON answer\)/);
});
