import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { loadLeanConfig, parseLeanCluster } from "./config.ts";
import { customCode, errLabel } from "./tx.ts";
import { MOCK_PYTH, mockPythBytes, surfnetSetFeed, targetPriceE6, targetsFileSource } from "./mock-feed.ts";
import { LeanLiquidator } from "./liquidation.ts";
import { assertLeanCluster, buildLeanRpc, retryTransient } from "./rpc.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";
import { IX, parsePriceUpdateV2, parseMarket, PYTH_FEED_IDS } from "./vendor/percolator-cli/lean/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-opened.json"), "utf8"));
// captured from a real local run while no crank was running and ETH had fallen 9 %: ben's 17.5x long is bankrupt
const BANK = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-bankrupt.json"), "utf8"));

// ------------------------------------------------------------------ vendoring
test("vendored percolator-cli src/lean is byte-identical to the pin in UPSTREAM.json", () => {
  const out = execFileSync(process.execPath, [path.join(HERE, "../../scripts/sync-lean-upstream.mjs"), "--check"], { encoding: "utf8" });
  assert.match(out, /vendor check ok: \d+ files == percolator-cli e522b980/);
});

// ------------------------------------------------------------------ config
const env = (o: Record<string, string> = {}) => ({ ...o });
test("config: the fixture manifest loads, both markets, takeover mode, own portfolios", () => {
  const c = loadLeanConfig(FIX, env());
  assert.equal(c.cluster, "local");
  assert.deepEqual(c.markets.map((m) => m.symbol), ["BTC", "ETH"]);
  assert.equal(c.liqMode, "takeover");
  assert.equal(c.takeoverPortfolios.length, 1);
  assert.equal(c.priceSource, "pyth");
  assert.equal(c.role, "all");
  assert.ok(c.markets.every((m) => m.adapterCfg && m.feedAccount && m.feedId));
});
test("config: cluster is mandatory and validated", () => {
  assert.throws(() => parseLeanCluster(undefined, undefined), /LEAN_CLUSTER/);
  assert.throws(() => parseLeanCluster("moon", undefined), /local \| devnet \| mainnet/);
  assert.equal(parseLeanCluster(undefined, "devnet"), "devnet");
});
test("config: the mock price source is refused on mainnet", () => {
  assert.throws(() => loadLeanConfig(FIX, env({ LEAN_CLUSTER: "mainnet", LEAN_PRICE_SOURCE: "mock" })), /refused on mainnet/);
});
test("config: LEAN_SYMBOLS restricts, an unknown symbol leaves no market", () => {
  assert.deepEqual(loadLeanConfig(FIX, env({ LEAN_SYMBOLS: "eth" })).markets.map((m) => m.symbol), ["ETH"]);
  assert.throws(() => loadLeanConfig(FIX, env({ LEAN_SYMBOLS: "SOL" })), /no market for LEAN_SYMBOLS=SOL/);
});
test("config: takeover mode needs a takeover portfolio; bankrupt-only does not; bad role/poll rejected", () => {
  const noLiq = { ...FIX, liquidator: undefined };
  assert.equal(loadLeanConfig(noLiq, env()).liqMode, "bankrupt-only");
  assert.throws(() => loadLeanConfig(noLiq, env({ LEAN_LIQ_MODE: "takeover" })), /needs a takeover portfolio/);
  assert.throws(() => loadLeanConfig(FIX, env({ LEAN_ROLE: "boss" })), /LEAN_ROLE/);
  assert.throws(() => loadLeanConfig(FIX, env({ LEAN_POLL_MS: "5" })), /LEAN_POLL_MS/);
});
test("config: a leased keeper refuses the price roles (their vendored signers bypass the lease guard)", () => {
  const leased = { LEAN_LEASE_FILE: "/run/lease.json", LEAN_LEASE_EPOCH: "1" };
  assert.throws(() => loadLeanConfig(FIX, env({ ...leased })), /lease guard does not cover/);
  assert.throws(() => loadLeanConfig(FIX, env({ ...leased, LEAN_ROLE: "price" })), /lease guard does not cover/);
  assert.equal(loadLeanConfig(FIX, env({ ...leased, LEAN_ROLE: "crank" })).role, "crank");
  assert.equal(loadLeanConfig(FIX, env({ LEAN_ROLE: "all" })).role, "all"); // single host: unchanged
});
test("config: a market without adapter/feed is a boot error unless the role is crank", () => {
  const broken = JSON.parse(JSON.stringify(FIX)); delete broken.pythOracle; for (const k of Object.keys(broken.markets)) delete broken.markets[k].adapterCfg;
  assert.throws(() => loadLeanConfig(broken, env()), /no oracle adapter config/);
  assert.equal(loadLeanConfig(broken, env({ LEAN_ROLE: "crank" })).role, "crank");
});

// ------------------------------------------------------------------ tx helpers
test("customCode / errLabel read both error shapes and name the core's error", () => {
  assert.equal(customCode("Transaction simulation failed: custom program error: 0x7a"), 122);
  assert.equal(customCode(JSON.stringify({ InstructionError: [1, { Custom: 106 }] })), 106);
  assert.equal(customCode("nothing"), null);
  assert.match(errLabel(new Error('{"InstructionError":[0,{"Custom":122}]}')), /^122 \w+/);
});

// ------------------------------------------------------------------ mock feed
test("mockPythBytes parse back as a fully verified PriceUpdateV2 with the exact price", () => {
  const auth = Keypair.generate().publicKey;
  const b = mockPythBytes({ authority: auth, feedId: PYTH_FEED_IDS.BTC, priceE6: 49_500_123_456n, confE6: 19_800_000n, publishTime: 1_800_000_000n, postedSlot: 777n });
  const p = parsePriceUpdateV2(b);
  assert.equal(p.full, true); assert.equal(p.priceE6, 49_500_123_456n); assert.equal(p.publishTime, 1_800_000_000n); assert.equal(p.postedSlot, 777n);
  assert.equal(b.length, 133);
});
test("targets file: source + exact E6 price; missing / unreadable / non-positive = null", async () => {
  const f = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "lk-")), "t.json");
  fs.writeFileSync(f, JSON.stringify({ BTC: 50123.45, ETH: -1, SOL: "x" }));
  assert.equal(targetPriceE6(f, "BTC"), 50_123_450_000n);
  assert.equal(targetPriceE6(f, "ETH"), null); assert.equal(targetPriceE6(f, "SOL"), null); assert.equal(targetPriceE6(f, "DOGE"), null);
  const s = targetsFileSource("mockA", "BTC", f);
  assert.equal((await s.read(5))?.price, 50123.45);
  assert.equal(await targetsFileSource("x", "BTC", f + ".missing").read(5), null);
});
test("surfnetSetFeed writes a mock_pyth-owned account via the cheatcode and surfaces an RPC error", async () => {
  let seen: any = null;
  const ok = (async (_u: string, init: any) => { seen = JSON.parse(init.body); return { json: async () => ({ result: {} }) } as Response; }) as unknown as typeof fetch;
  const feed = Keypair.generate().publicKey;
  await surfnetSetFeed("http://127.0.0.1:1", feed, Buffer.alloc(133, 7), ok);
  assert.equal(seen.method, "surfnet_setAccount"); assert.equal(seen.params[0], feed.toBase58()); assert.equal(seen.params[1].owner, MOCK_PYTH.toBase58());
  assert.equal(seen.params[1].data.length, 200 * 2);
  const bad = (async () => ({ json: async () => ({ error: { message: "no" } }) }) as Response) as unknown as typeof fetch;
  await assert.rejects(() => surfnetSetFeed("http://127.0.0.1:1", feed, Buffer.alloc(1), bad), /surfnet_setAccount/);
});

// ------------------------------------------------------------------ rpc layer
test("buildLeanRpc: local needs a loopback RPC; a public genesis is refused as local", async () => {
  await assert.rejects(() => buildLeanRpc({ cluster: "local", primary: "https://example.com", env: {} }), /loopback/);
  const devnetNode = (async () => ({ json: async () => ({ result: GENESIS_HASH.devnet }) }) as Response) as unknown as typeof fetch;
  await assert.rejects(() => buildLeanRpc({ cluster: "local", primary: "http://127.0.0.1:1", env: {}, base: devnetNode as any }), /devnet\/mainnet/);
});
test("assertLeanCluster: genesis must match the cluster; local must be neither public cluster", async () => {
  const conn = (g: string) => ({ getGenesisHash: async () => g, rpcEndpoint: "http://127.0.0.1:1" });
  await assertLeanCluster(conn(GENESIS_HASH.devnet), "devnet");
  await assertLeanCluster(conn("LocalGenesis11111111111111111111111111111111"), "local");
  await assert.rejects(() => assertLeanCluster(conn(GENESIS_HASH.mainnet), "devnet"), /not devnet/);
  await assert.rejects(() => assertLeanCluster(conn(GENESIS_HASH.mainnet), "local"), /public cluster/);
});

test("retryTransient: retries 429 / network errors, gives up on a real error, and after `tries`", async () => {
  let n = 0;
  assert.equal(await retryTransient(async () => { if (++n < 3) throw new Error("429 Too Many Requests"); return "ok"; }, { baseMs: 1 }), "ok");
  assert.equal(n, 3);
  let m = 0;
  await assert.rejects(() => retryTransient(async () => { m++; throw new Error("custom program error: 0x7a"); }, { baseMs: 1 }), /0x7a/);
  assert.equal(m, 1);
  let k = 0;
  await assert.rejects(() => retryTransient(async () => { k++; throw new Error("fetch failed"); }, { tries: 3, baseMs: 1 }), /fetch failed/);
  assert.equal(k, 3);
});

// ------------------------------------------------------------------ liquidator on a captured real snapshot
type Row = { address: string; owner: string; lamports: number; b64: string };
function fakeConn(over: { fix?: any;  slot?: () => number; failGetSlot?: () => boolean; sim?: (tx: unknown, cfg?: any) => any } = {}) {
  const fx = over.fix ?? FIX;
  const byKey = new Map<string, Row>((fx.accounts as Row[]).map((r) => [r.address, r]));
  const sent: unknown[] = [];
  const mk = (r: Row | undefined) => (r ? { data: Buffer.from(r.b64, "base64"), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } : null);
  const base = Math.max(...Object.values<any>(fx.markets).map((m) => Number(parseMarket(Buffer.from(byKey.get(m.market)!.b64, "base64")).lastOracleSlot)));
  const conn: any = {
    rpcEndpoint: "http://127.0.0.1:1",
    getSlot: async () => { if (over.failGetSlot?.()) throw new Error("fetch failed: ECONNRESET"); return over.slot ? over.slot() : base + 20; },
    getAccountInfo: async (k: PublicKey) => mk(byKey.get(k.toBase58())),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map((k) => mk(byKey.get(k.toBase58()))),
    // the snapshot's one call per tick: accounts + the slot they were read at (here the fake slot clock; fails with it)
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => { const slot = await conn.getSlot(); return { context: { slot }, value: ks.map((k) => mk(byKey.get(k.toBase58()))) }; },
    getProgramAccounts: async (_p: PublicKey, o: any) => (fx.accounts as Row[]).filter((r) => r.owner === fx.percolator).map((r) => ({ pubkey: new PublicKey(r.address), account: { data: Buffer.alloc(0), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } })).slice(0, o?.filters ? 1000 : 1000),
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1_000_000 }),
    simulateTransaction: async (tx: unknown, cfg?: unknown) => (over.sim ? over.sim(tx, cfg) : { value: { err: null, logs: [] } }),
    sendRawTransaction: async (raw: Buffer) => { sent.push(raw); return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
    getBlockHeight: async () => 1,
  };
  return { conn, sent, base };
}
function liquidator(conn: any, extra: Record<string, unknown> = {}, fix: any = FIX) {
  const cfg = loadLeanConfig(fix, env());
  const lines: string[] = [];
  let t = 1_000_000;
  const l = new LeanLiquidator({ conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer: Keypair.generate(), takeoverPortfolios: [],
    live: false, log: (x) => lines.push(x), now: () => (t += 1000), ...extra });
  return { l, lines };
}

test("liquidator on a captured snapshot of two open positions: healthy tick, no transaction, health ok", async () => {
  const { conn, sent } = fakeConn();
  const { l } = liquidator(conn);
  assert.equal(await l.safeTick(), true);
  assert.equal(l.stats.portfolios >= 2, true);
  assert.ok(l.stats.legs >= 2);
  assert.equal(l.stats.atRisk, 0);
  assert.equal(sent.length, 0);
  assert.equal(l.health(2000).code, 0);
});
test("liquidator: an ACTIVE market whose oracle age passes maxStaleness is reported stale (health 1), and clears when fresh", async () => {
  let slot = 0; const f = fakeConn({ slot: () => slot }); slot = f.base + 20;
  const { l, lines } = liquidator(f.conn);
  await l.safeTick(); assert.equal(l.staleAlarms.size, 0);
  const maxSt = Number(parseMarket(Buffer.from((FIX.accounts as Row[]).find((r) => r.address === FIX.markets.BTC.market)!.b64, "base64")).maxStaleness);
  slot = f.base + maxSt + 50;
  await l.safeTick();
  assert.ok(l.staleAlarms.has("BTC") || l.staleAlarms.has("ETH"));
  assert.ok(lines.some((x) => /ALARM \w+ oracle STALE/.test(x)));
  assert.equal(l.health(2000).code, 1);
  slot = f.base + 30; await l.safeTick();
  assert.equal(l.staleAlarms.size, 0);
  assert.ok(lines.some((x) => /oracle is fresh again/.test(x)));
});
test("liquidator: RPC failures are counted, never thrown; 3 in a row = health 2; the next good tick recovers", async () => {
  let fail = false; const f = fakeConn({ failGetSlot: () => fail });
  const { l, lines } = liquidator(f.conn);
  assert.equal(await l.safeTick(), true);
  fail = true;
  for (let i = 0; i < 3; i++) assert.equal(await l.safeTick(), false);
  assert.equal(l.stats.consecutiveErrors, 3); assert.equal(l.stats.tickErrors, 3);
  assert.equal(l.health(2000).code, 2);
  assert.ok(lines.some((x) => /liquidation tick failed \(3 in a row\)/.test(x)));
  fail = false;
  assert.equal(await l.safeTick(), true);
  assert.equal(l.stats.consecutiveErrors, 0);
  assert.equal(l.health(2000).code, 0);
});
test("liquidator: health is 3 until the first successful tick", () => {
  const { conn } = fakeConn(); const { l } = liquidator(conn);
  assert.equal(l.health(2000).code, 3);
});

// the first live tick also creates the fee token account (init): look at the percolator instructions only
const ixOf = (raw: Buffer) => Transaction.from(raw).instructions.filter((i) => i.programId.toBase58() === BANK.percolator);
test("bankrupt leg (captured): dry run simulates the mode-0 Liquidate and sends nothing", async () => {
  let simulated = 0;
  const f = fakeConn({ fix: BANK, sim: () => { simulated++; return { value: { err: null, logs: [] } }; } });
  const { l, lines } = liquidator(f.conn, { live: false }, BANK);
  await l.tick();
  assert.equal(f.sent.length, 0); assert.ok(simulated >= 1);
  assert.ok(lines.some((x) => /DRY would LIQUIDATE mode 0 \[bankrupt\] ETH long/.test(x)), lines.join("\n"));
  assert.equal(l.stats.atRisk >= 1, true);
});
test("bankrupt leg (captured): live sends exactly one mode-0 Liquidate (+ sibling refreshes) and counts it", async () => {
  const f = fakeConn({ fix: BANK });
  const { l } = liquidator(f.conn, { live: true }, BANK);
  await l.tick();
  const liq = f.sent.flatMap((r) => ixOf(r as Buffer)).filter((i) => i.data[0] === IX.Liquidate);
  assert.equal(liq.length, 1, "one Liquidate");
  assert.equal(liq[0].data[1], 0, "mode 0");
  assert.equal(l.stats.liquidations.mode0, 1); assert.equal(l.stats.liquidations.mode1, 0);
});
test("bankrupt leg: a failing simulation is not sent, is counted and backs off", async () => {
  const f = fakeConn({ fix: BANK, sim: () => ({ value: { err: { InstructionError: [1, { Custom: 106 }] }, logs: ["x"] } }) });
  const { l, lines } = liquidator(f.conn, { live: true }, BANK);
  await l.tick(); await l.tick();
  assert.equal(f.sent.flatMap((r) => ixOf(r as Buffer)).length, 0, "nothing of the core was sent");
  assert.equal(l.stats.liquidations.failed >= 1, true);
  assert.ok(lines.some((x) => /FAILED \(simulation\) LIQUIDATE mode 0/.test(x)));
  assert.ok(lines.some((x) => /BLOCKED liquidation/.test(x)), "second tick backs off");
});

test("liquidator snapshot (dex discovery): ticks between discoveries read only portfolios with an open leg, in ONE getMultipleAccounts call that also carries the slot", async () => {
  const { conn } = fakeConn();
  const dust = Array.from({ length: 150 }, () => Keypair.generate().publicKey); // discovered, not (or no longer) portfolios with open legs
  const origGpa = conn.getProgramAccounts;
  conn.getProgramAccounts = async (...a: unknown[]) => [...(await origGpa(...a)), ...dust.map((pubkey) => ({ pubkey, account: { data: Buffer.alloc(0), owner: PublicKey.default, lamports: 1, executable: false } }))];
  const reads: number[] = []; let slotCalls = 0;
  const origCtx = conn.getMultipleAccountsInfoAndContext; const origSlot = conn.getSlot;
  conn.getMultipleAccountsInfoAndContext = async (ks: PublicKey[]) => { reads.push(ks.length); return origCtx(ks); };
  conn.getSlot = async () => { slotCalls++; return origSlot(); };
  const { l } = liquidator(conn, { discovery: "dex", discoverMs: 100_000, pollMs: 1000 });
  assert.equal(await l.safeTick(), true);   // full read: every discovered portfolio (>150 keys = 2 calls)
  const first = reads.slice(); reads.length = 0;
  assert.ok(first.reduce((a, b) => a + b, 0) > 150 && first.length >= 2, `first tick reads everything: ${first}`);
  assert.equal(await l.safeTick(), true);   // active only
  assert.equal(await l.safeTick(), true);
  assert.equal(reads.length, 2, `one call per tick, got ${reads}`);
  assert.ok(reads.every((n) => n < 20), `only the portfolios with open legs + markets + payer: ${reads}`);
  assert.equal(l.stats.portfolios >= 2, true);
  assert.ok(slotCalls >= 3); // fakeConn serves the context slot from getSlot; the production path makes no separate getSlot call
});
test("liquidator snapshot: LEAN_SNAPSHOT=full keeps reading every portfolio each tick", async () => {
  const { conn } = fakeConn();
  const dust = Array.from({ length: 40 }, () => Keypair.generate().publicKey);
  const origGpa = conn.getProgramAccounts;
  conn.getProgramAccounts = async (...a: unknown[]) => [...(await origGpa(...a)), ...dust.map((pubkey) => ({ pubkey, account: { data: Buffer.alloc(0), owner: PublicKey.default, lamports: 1, executable: false } }))];
  const reads: number[] = []; const origCtx = conn.getMultipleAccountsInfoAndContext;
  conn.getMultipleAccountsInfoAndContext = async (ks: PublicKey[]) => { reads.push(ks.length); return origCtx(ks); };
  const { l } = liquidator(conn, { discovery: "dex", snapshot: "full", discoverMs: 100_000 });
  await l.safeTick(); await l.safeTick();
  assert.equal(reads.length, 2); assert.ok(reads[1] >= 40);
});

test("sendIxs signs only with keys an instruction needs: an offered extra signer nobody asks for does not break the send (devnet: feed writer != liquidator key)", async () => {
  const { conn, sent } = fakeConn();
  const payer = Keypair.generate(), unused = Keypair.generate(), needed = Keypair.generate();
  const noop = (extra: Keypair[]) => new TransactionInstruction({ programId: PublicKey.default, keys: extra.map((k) => ({ pubkey: k.publicKey, isSigner: true, isWritable: false })), data: Buffer.alloc(0) });
  const { sendIxs } = await import("./tx.ts");
  await sendIxs(conn, payer, [noop([])], 100_000, [unused], { pollMs: 1 });
  assert.equal(sent.length, 1);
  await sendIxs(conn, payer, [noop([needed])], 100_000, [unused, needed], { pollMs: 1 });
  assert.equal(sent.length, 2);
  const tx = Transaction.from(sent[1] as Buffer);
  assert.deepEqual(tx.signatures.map((s) => s.publicKey.toBase58()).sort(), [payer.publicKey.toBase58(), needed.publicKey.toBase58()].sort());
  assert.ok(tx.signatures.every((s) => s.signature !== null), "every required signature present");
});

// ------------------------------------------------------------------ companion error map (keyed by the failing program)
import { COMPANION_BANDS, describeCompanionError, failingProgramOf, registerCompanionPrograms } from "./tx.ts";
test("companion errors 900-1135 are named per program: 980/981 differ between FeedRelay and PositionCustody", () => {
  assert.equal(describeCompanionError(980, "feedRelay")!.name, "notUpgradeAuth");
  assert.equal(describeCompanionError(981, "feedRelay")!.name, "notPinnable");
  assert.match(describeCompanionError(980, "positionCustody")!.name, /^unvendored|PositionCustody/);
  assert.equal(describeCompanionError(980)!.companion, null);
  assert.match(describeCompanionError(980)!.name, /ambiguous: feedRelay\.notUpgradeAuth/);
  assert.equal(describeCompanionError(1029, "riskController")!.name, "oiLock");
  assert.equal(describeCompanionError(909, "launcher")!.name, "nothingAccrued");
  assert.equal(describeCompanionError(1135)!.name, "markStale");
  assert.equal(describeCompanionError(1135)!.companion, "launcher");
  assert.equal(describeCompanionError(131), null, "Core codes are not companion codes");
  assert.ok(Object.keys(COMPANION_BANDS).includes("feedRelay"));
});
test("errLabel names the companion error of the program that failed, taken from the logs; unregistered programs stay ambiguous", () => {
  const relay = Keypair.generate().publicKey, cust = Keypair.generate().publicKey;
  registerCompanionPrograms({ feedRelay: relay, positionCustody: cust });
  const logs = (p: PublicKey) => [`Program ${p.toBase58()} invoke [1]`, `Program ${p.toBase58()} failed: custom program error: 0x3d4`];
  const e = (p: PublicKey) => Object.assign(new Error('{"InstructionError":[1,{"Custom":980}]}'), { logs: logs(p) });
  assert.equal(failingProgramOf(e(relay)), relay.toBase58());
  assert.match(errLabel(e(relay)), /^980 feedRelay\.notUpgradeAuth/);
  assert.match(errLabel(e(cust)), /^980 positionCustody\./);
  assert.match(errLabel(new Error('{"InstructionError":[1,{"Custom":980}]}')), /ambiguous/);
  assert.match(errLabel(new Error('{"InstructionError":[1,{"Custom":1029}]}')), /riskController\.oiLock/);
});
test("errLabel: a CPI chain logs the origin first and every caller after it with the same code: the origin is the failing program", () => {
  const relay = Keypair.generate().publicKey, cust = Keypair.generate().publicKey;
  registerCompanionPrograms({ feedRelay: relay, positionCustody: cust });
  const logs = [`Program ${cust.toBase58()} invoke [1]`, `Program ${relay.toBase58()} invoke [2]`, `Program ${relay.toBase58()} failed: custom program error: 0x3d4`, `Program ${cust.toBase58()} failed: custom program error: 0x3d4`];
  const e = Object.assign(new Error('{"InstructionError":[1,{"Custom":980}]}'), { logs });
  assert.equal(failingProgramOf(e), relay.toBase58());
  assert.match(errLabel(e), /^980 feedRelay\.notUpgradeAuth/);
  // a caller that returns its own code after an inner failure (0x6b = 107) is named for the code it returned (0x3d4 = 980 here)
  const own = Object.assign(new Error('{"InstructionError":[1,{"Custom":980}]}'), { logs: [`Program ${relay.toBase58()} failed: custom program error: 0x6b`, `Program ${cust.toBase58()} failed: custom program error: 0x3d4`] });
  assert.equal(failingProgramOf(own), cust.toBase58());
});

// ------------------------------------------------------------------ K-1: an infrastructure error is not a failed liquidation
const liqIxs = (f: { sent: unknown[] }) => f.sent.flatMap((r) => ixOf(r as Buffer)).filter((i) => i.data[0] === IX.Liquidate);
const clocked = (conn: any, live = true) => { const c = { t: 1_000_000 }; const r = liquidator(conn, { live, now: () => c.t }, BANK); return { ...r, c }; };
/** does a simulated tx (legacy Transaction, or a VersionedTransaction when the retry asks for replaceRecentBlockhash) carry the core Liquidate */
const simHasLiquidate = (tx: any) => tx.instructions
  ? (tx.instructions as TransactionInstruction[]).some((i) => i.programId.toBase58() === BANK.percolator && i.data[0] === IX.Liquidate)
  : (tx.message.compiledInstructions as { programIdIndex: number; data: Uint8Array }[]).some((i) => tx.message.staticAccountKeys[i.programIdIndex].toBase58() === BANK.percolator && i.data[0] === IX.Liquidate);
const simErr = (e: unknown) => ({ value: { err: e, logs: [] as string[] } });
test("K-1: BlockhashNotFound in the simulation is retried at once (replaceRecentBlockhash) and the mode-0 liquidation is sent in the same tick", async () => {
  const cfgs: any[] = []; let n = 0;
  const f = fakeConn({ fix: BANK, sim: (tx: unknown, cfg?: any) => { if (!simHasLiquidate(tx)) return simErr(null); cfgs.push(cfg); return ++n === 1 ? simErr("BlockhashNotFound") : simErr(null); } });
  const { l, lines } = clocked(f.conn);
  await l.tick();
  assert.equal(liqIxs(f).length, 1, "the Liquidate was sent despite the first simulation answering BlockhashNotFound\n" + lines.join("\n"));
  assert.equal(l.stats.liquidations.mode0, 1); assert.equal(l.stats.liquidations.failed, 0);
  assert.equal(cfgs[1]?.replaceRecentBlockhash, true, "the retry asks the node to substitute a blockhash it knows");
  assert.equal(cfgs[1]?.sigVerify, false);
});
test("K-1: an account-lock error and a thrown transport error in the simulation are retried at once too", async () => {
  for (const first of [() => simErr("AccountInUse"), () => { throw new Error("failed to simulate transaction: fetch failed"); }]) {
    let n = 0;
    const f = fakeConn({ fix: BANK, sim: (tx: unknown) => (!simHasLiquidate(tx) ? simErr(null) : ++n === 1 ? first() : simErr(null)) });
    const { l } = clocked(f.conn);
    await l.tick();
    assert.equal(liqIxs(f).length, 1);
    assert.equal(l.stats.liquidations.failed, 0);
  }
});
test("K-1: while the infrastructure keeps failing the leg is retried after a short FIXED delay, never the exponential 15 s .. 600 s backoff", async () => {
  let sims = 0;
  const f = fakeConn({ fix: BANK, sim: (tx: unknown) => { if (simHasLiquidate(tx)) sims++; return simErr("BlockhashNotFound"); } });
  const { l, lines, c } = clocked(f.conn);
  for (let i = 0; i < 8; i++) {
    const before = sims;
    await l.tick();
    assert.ok(sims > before, `tick ${i}: the leg was simulated again (not blocked)\n${lines.slice(-3).join("\n")}`);
    c.t += 3_000;
  }
  assert.equal(liqIxs(f).length, 0, "nothing is sent while no simulation succeeded");
  assert.ok(!lines.some((x) => /BLOCKED liquidation/.test(x)));
  assert.ok(lines.some((x) => /TRANSIENT/.test(x)), "the log says it is an infrastructure error");
});
test("K-1: a program error still backs off exponentially (15 s, then 30 s ...) and is never retried", async () => {
  let sims = 0;
  const f = fakeConn({ fix: BANK, sim: (tx: unknown) => { if (simHasLiquidate(tx)) sims++; return simErr({ InstructionError: [1, { Custom: 106 }] }); } });
  const { l, lines, c } = clocked(f.conn);
  await l.tick(); assert.equal(sims, 1, "a program error is simulated once, not retried");
  c.t += 3_000; await l.tick(); assert.equal(sims, 1); assert.ok(lines.some((x) => /BLOCKED liquidation/.test(x)));
  c.t += 13_000; await l.tick(); assert.equal(sims, 2, "after the 15 s base the leg is tried again");
  c.t += 20_000; await l.tick(); assert.equal(sims, 2, "the second failure doubled the delay to 30 s");
  assert.equal(liqIxs(f).length, 0); assert.equal(l.stats.liquidations.failed, 2);
});
test("K-1: a send that fails on transport (no program error) is retried on the next tick, not backed off", async () => {
  const f = fakeConn({ fix: BANK }); let sends = 0;
  const okSend = f.conn.sendRawTransaction;
  f.conn.sendRawTransaction = async (raw: Buffer) => { if (!ixOf(raw).some((i) => i.data[0] === IX.Liquidate)) return okSend(raw); sends++; throw new Error("fetch failed"); };
  const { l, c } = clocked(f.conn);
  await l.tick(); const first = sends; assert.ok(first >= 1);
  c.t += 3_000; await l.tick();
  assert.ok(sends > first, "the second tick sent again instead of BLOCKED");
});

test("lean-keeper boot: a leased keeper refuses to start without the lease agent's genesis, and starts past the check with a matching one", async () => {
  const http = await import("node:http");
  const { spawn } = await import("node:child_process");
  const GEN = "LocaLGenesis1111111111111111111111111111111";
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    let id = 1, m = ""; try { const j = JSON.parse(b); id = j.id; m = j.method; } catch { /* none */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(m === "getGenesisHash" ? { jsonrpc: "2.0", id, result: GEN } : { jsonrpc: "2.0", id, error: { code: -32601, message: "stub: " + m } }));
  }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  const run = (extra: Record<string, string>) => new Promise<string>((resolve) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LEAN_MANIFEST: path.join(HERE, "__fixtures__/local-opened.json"), LEAN_CLUSTER: "local", LEAN_ROLE: "crank",
      LEAN_RPC_URL: `http://127.0.0.1:${port}`, LEAN_RPC_FALLBACKS: "off", LEAN_LOCAL_GENESIS: GEN, LEAN_KEYPAIR: "/nonexistent/keeper.json", LEAN_LEASE_FILE: "/tmp/lease-boot-test.json", LEAN_LEASE_EPOCH: "1", ...extra };
    const c = spawn(process.execPath, ["--import", "tsx/esm", path.join(HERE, "../lean-keeper.ts")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => c.kill("SIGKILL"), 60_000);
    c.on("exit", () => { clearTimeout(t); resolve(out); });
  });
  try {
    const missing = await run({});
    assert.match(missing, /LEAN_LEASE_GENESIS missing/, missing.slice(-600));
    const other = await run({ LEAN_LEASE_GENESIS: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
    assert.match(other, /lease agent measures block heights on genesis/, other.slice(-600));
    const same = await run({ LEAN_LEASE_GENESIS: GEN });
    assert.doesNotMatch(same, /LEAN_LEASE_GENESIS|lease agent measures/, same.slice(-600)); // gets past the check (fails later on the missing keypair)
  } finally { srv.close(); }
});
