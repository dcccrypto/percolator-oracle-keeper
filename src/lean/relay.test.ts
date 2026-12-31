import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
const sigOf = (raw: Buffer) => bs58.encode(Transaction.from(raw).signature!);
import { MktOff, parseMarket } from "./vendor/percolator-cli/lean/index.js";
import { RELAY_CFG_SIZE, RELAY_VERSION, RERR, deriveRelayPda, deriveRelayRoot, holdSlots, parseRelayCfg } from "./vendor/companions/feedrelay.ts";
import { RelayCranker, crankOrder } from "./relay.ts";
import { loadLeanConfig } from "./config.ts";
import { MOCK_PYTH, mockPythBytes } from "./mock-feed.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-opened.json"), "utf8"));
type Row = { address: string; owner: string; lamports: number; b64: string };

test("vendored companions clients (FeedRelay v3, Launcher v10, RC v8) are byte-identical to PROVENANCE.json", () => {
  const prov = JSON.parse(fs.readFileSync(path.join(HERE, "vendor/companions/PROVENANCE.json"), "utf8"));
  assert.match(prov.commit, /^[0-9a-f]{40}$/);
  for (const f of ["feedrelay.ts", "launcher.ts", "risk.ts", "risk-keeper.ts", "risk-plan.ts", "risk-exit.ts"]) {
    const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(HERE, "vendor/companions", f))).digest("hex");
    assert.equal(sha, prov.files[f]?.sha256, f);
  }
  assert.equal(RELAY_VERSION, 3, "the vendored relay client is v3 (6-account crank)");
});

// ------------------------------------------------------------------ a fake chain with one relay market
const RP = Keypair.generate().publicKey, PERC = new PublicKey(FIX.percolator), CFG = Keypair.generate().publicKey, MKT = Keypair.generate().publicKey, SRC = Keypair.generate().publicKey;
const [PDA, BUMP] = deriveRelayPda(RP, CFG);
const [ROOT] = deriveRelayRoot(RP);
const FEED_ID = Buffer.alloc(32, 7);

function relayCfgBytes(o: { version?: number; sourceType?: number; mode?: number; halt?: number; minFundDt?: bigint; crankCount?: bigint; cumFundE6?: bigint; market?: PublicKey; bump?: number } = {}): Buffer {
  const b = Buffer.alloc(RELAY_CFG_SIZE);
  b.write("FRLY", 0, "latin1"); b[4] = o.version ?? 3; b[5] = o.sourceType ?? 1; b[6] = o.mode ?? 1; b[7] = o.halt ?? 0;
  PERC.toBuffer().copy(b, 8); SRC.toBuffer().copy(b, 72); MOCK_PYTH.toBuffer().copy(b, 104); FEED_ID.copy(b, 136);
  b.writeBigUInt64LE(60n, 200); b.writeBigUInt64LE(50n, 208);
  (o.market ?? MKT).toBuffer().copy(b, 232); b.writeBigUInt64LE(9n, 264); b[272] = o.bump ?? BUMP;
  b.writeBigUInt64LE(o.minFundDt ?? 10n, 312); b.writeBigUInt64LE(o.crankCount ?? 0n, 320); b.writeBigUInt64LE(o.cumFundE6 ?? 0n, 328);
  return b;
}
function marketBytes(o: { auth?: PublicKey; mark?: bigint; lastOracleSlot: bigint; oiL?: bigint; oiS?: bigint; funding?: bigint; status?: number; maxStaleness?: bigint }): Buffer {
  const src = (FIX.accounts as Row[]).find((r) => r.address === FIX.markets.BTC.market)!;
  const b = Buffer.from(src.b64, "base64");
  (o.auth ?? PDA).toBuffer().copy(b, MktOff.oracleAuth);
  b.writeBigUInt64LE(o.mark ?? 100_000_000n, MktOff.markPrice); b.writeBigUInt64LE(o.lastOracleSlot, MktOff.lastOracleSlot);
  b.writeBigUInt64LE(o.maxStaleness ?? 600n, MktOff.maxStaleness);
  b.writeBigUInt64LE(o.oiL ?? 0n, MktOff.oiLong); b.writeBigUInt64LE(o.oiS ?? 0n, MktOff.oiShort);
  b.writeBigUInt64LE(o.funding ?? 0n, MktOff.fundingCfg); b[MktOff.status] = o.status ?? 0;
  return b;
}
function chain(init: { cfg?: Parameters<typeof relayCfgBytes>[0]; mkt?: Parameters<typeof marketBytes>[0] } = {}) {
  const st = { cfg: relayCfgBytes(init.cfg), mkt: marketBytes(init.mkt ?? { lastOracleSlot: 1000n }), slot: 1100 };
  const sent: Buffer[] = []; let simErr: string | null = null; let simLogs: string[] = []; let onSend: (() => void) | null = null;
  const acct = (k: PublicKey) => k.equals(CFG) ? { data: st.cfg, owner: RP, lamports: 1, executable: false } : k.equals(MKT) ? { data: st.mkt, owner: PERC, lamports: 1, executable: false } : k.equals(SRC) ? { data: Buffer.alloc(200), owner: MOCK_PYTH, lamports: 1, executable: false } : null;
  const conn: any = {
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => ({ context: { slot: st.slot }, value: ks.map(acct) }),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map(acct),
    getSlot: async () => st.slot, getBlockTime: async () => 1_800_000_000,
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }),
    simulateTransaction: async () => ({ value: simErr === null ? { err: null, logs: simLogs } : { err: { InstructionError: [1, { Custom: Number(simErr) }] }, logs: ["Program log: refused"] } }),
    // a node answers with the transaction's own signature (tx.ts reports the signature it signed and tracks, not the reply text)
    sendRawTransaction: async (raw: Buffer) => { sent.push(raw); onSend?.(); return sigOf(raw); },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }), getBlockHeight: async () => 1,
  };
  return { conn, st, sent, setSim: (c: string | null) => { simErr = c; }, setLogs: (l: string[]) => { simLogs = l; }, onSend: (f: () => void) => { onSend = f; } };
}
function cranker(c: ReturnType<typeof chain>, o: Partial<ConstructorParameters<typeof RelayCranker>[0]> = {}, price = 100) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-")); const tf = path.join(dir, "t.json"); fs.writeFileSync(tf, JSON.stringify({ RLY: price }));
  const lines: string[] = []; let t = 1_000_000;
  const payer = Keypair.generate();
  const rc = new RelayCranker({ conn: c.conn, payer, feedKey: payer, percolator: PERC, markets: [{ name: "RLY", symbol: "RLY", relayProgram: RP, cfg: CFG, market: MKT }], priceSource: "mock", targetsFile: tf,
    live: true, log: (l) => lines.push(l), now: () => (t += 1000), ...o });
  return { rc, lines, tf, payer };
}
const ixPrograms = (raw: Buffer) => Transaction.from(raw).instructions.map((i) => i.programId.toBase58());

test("relay: price gap above the threshold -> ONE tx [mock_pyth write, relay Crank (op 3)], logged with the effect on the relay counters", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc, lines } = cranker(c, {}, 100.5);              // mark 100.0, target 100.5 = 50 bps
  c.onSend(() => { c.st.cfg = relayCfgBytes({ crankCount: 1n, cumFundE6: 0n }); });
  assert.equal(await rc.safeTick(), true);
  assert.equal(c.sent.length, 1);
  const tx = Transaction.from(c.sent[0]);
  assert.deepEqual(tx.instructions.map((i) => i.programId.toBase58()).slice(-2), [MOCK_PYTH.toBase58(), RP.toBase58()]);
  const crank = tx.instructions[tx.instructions.length - 1];
  assert.deepEqual([...crank.data], [3], "Crank is op 3");
  assert.deepEqual(crank.keys.map((k) => k.pubkey.toBase58()), [CFG, MKT, SRC, PDA, PERC, ROOT].map((k) => k.toBase58()));
  assert.equal(rc.stats.cranks, 1);
  assert.ok(lines.some((l) => /^CRANKED RELAY RLY crank \[price gap 50 bps\]/.test(l) && /crankCount 1/.test(l) && new RegExp(`\\| ${sigOf(c.sent[0])}$`).test(l)), lines.join("\n"));
});

test("relay: nothing due (price within the threshold, fresh oracle, no open interest) -> no transaction", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc } = cranker(c, {}, 100.05);                     // 5 bps
  assert.equal(await rc.safeTick(), true);
  assert.equal(c.sent.length, 0);
});

test("relay: funding is due while both sides are open and fundingCfg is set: a crank at an unchanged price every fundEveryMs, a flat market is not cranked", async () => {
  const open = chain({ mkt: { lastOracleSlot: 1090n, oiL: 5_000_000n, oiS: 5_000_000n, funding: 0x0064000000640000n } });
  const { rc, lines } = cranker(open, { fundEveryMs: 1000 }, 100);
  open.onSend(() => { open.st.cfg = relayCfgBytes({ crankCount: 1n, cumFundE6: 7n }); });
  open.st.slot = 1100; assert.equal(await rc.safeTick(), true);
  assert.equal(open.sent.length, 1);
  assert.ok(lines.some((l) => /\[funding\]/.test(l) && /funding sent 7/.test(l) && /cumFundE6 0 -> 7/.test(l)), lines.join("\n"));
  assert.equal(rc.stats.fundingCranks, 1); assert.equal(rc.stats.fundE6Sent, 7n);
  const flat = chain({ mkt: { lastOracleSlot: 1090n, oiL: 0n, oiS: 0n, funding: 0x0064000000640000n } });
  const f = cranker(flat, { fundEveryMs: 1000 }, 100);
  await f.rc.safeTick(); assert.equal(flat.sent.length, 0);
});

test("relay: halted relay -> no transaction, an ALARM naming the guardian, health 1; unhalting clears it", async () => {
  const c = chain({ cfg: { halt: 1 }, mkt: { lastOracleSlot: 1090n } });
  const { rc, lines } = cranker(c, {}, 120);
  assert.equal(await rc.safeTick(), true);
  assert.equal(c.sent.length, 0);
  assert.ok(lines.some((l) => /ALARM RELAY RLY: the guardian HALTED/.test(l)));
  assert.equal(rc.health(4000).code, 1);
  c.st.cfg = relayCfgBytes({ halt: 0 });
  await rc.safeTick();
  assert.equal(c.sent.length, 1);
  assert.equal(rc.health(4000).code, 0);
});

test("relay: a simulation refusal tooSoon (971) is benign (no send, no failure); any other refusal is counted and alarmed", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n, oiL: 1n, oiS: 1n, funding: 1n << 32n } });
  const { rc, lines } = cranker(c, { fundEveryMs: 1000 }, 100);
  c.setSim(String(RERR.tooSoon)); await rc.safeTick();
  assert.equal(c.sent.length, 0); assert.equal(rc.stats.failed, 0);
  assert.ok(lines.some((l) => /refused tooSoon \(971\)/.test(l)), lines.join("\n"));
  c.setSim("300"); await rc.safeTick();
  assert.equal(rc.stats.failed, 1); assert.equal(c.sent.length, 0);
  assert.ok(rc.alarms.has("RLY:crank"));
});

test("relay: a cfg that is not mode 1, is bound to another market, or whose PDA is not the market's oracleAuth is refused at the first read", async () => {
  for (const [label, init, re] of [
    ["mode 0", { cfg: { mode: 0 } }, /is mode 0, not 1/],
    ["other market", { cfg: { market: Keypair.generate().publicKey } }, /bound to market/],
    ["wrong bump", { cfg: { bump: (BUMP + 1) % 256 } }, /pdaBump/],
    ["market auth is the adapter, not the relay", { mkt: { lastOracleSlot: 1090n, auth: Keypair.generate().publicKey } }, /not the relay PDA/],
  ] as const) {
    const c = chain(init as any); const { rc, lines } = cranker(c, {}, 130);
    assert.equal(await rc.safeTick(), false, label);
    assert.ok(lines.some((l) => re.test(l)), `${label}: ${lines.join("|")}`);
    assert.equal(c.sent.length, 0);
  }
});

test("relay: DRY simulates and logs, sends nothing; a stale oracle raises the stale alarm", async () => {
  const c = chain({ mkt: { lastOracleSlot: 100n, maxStaleness: 600n } });   // age 1000 > 600
  const { rc, lines } = cranker(c, { live: false }, 130);
  await rc.safeTick();
  assert.equal(c.sent.length, 0);
  assert.ok(lines.some((l) => /^DRY would RELAY RLY crank/.test(l)));
  assert.ok(lines.some((l) => /ALARM RELAY RLY: oracle STALE \(1000 > 600/.test(l)));
});

test("config: manifest.feedRelay names the relay program and markets; the liquidator also serves them", () => {
  const km = { ...FIX, feedRelay: { program: RP.toBase58(), markets: [{ name: "RLY", symbol: "rly", cfg: CFG.toBase58(), market: MKT.toBase58() }] } };
  const cfg = loadLeanConfig(km, { LEAN_CLUSTER: "local", LEAN_PRICE_SOURCE: "mock" });
  assert.equal(cfg.relay!.program.toBase58(), RP.toBase58());
  assert.deepEqual(cfg.relay!.markets.map((m) => [m.name, m.symbol]), [["RLY", "RLY"]]);
  assert.equal(loadLeanConfig(FIX, { LEAN_CLUSTER: "local", LEAN_PRICE_SOURCE: "mock" }).relay, null);
  assert.throws(() => loadLeanConfig({ ...FIX, feedRelay: { program: RP.toBase58(), markets: [] } }, { LEAN_CLUSTER: "local" }), /names no markets/);
});

test("relay: ONE getMultipleAccounts call per tick however many markets (cfg + market [+ source] each); the slot is the call's context slot", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  let calls = 0, keysSeen = 0; const orig = c.conn.getMultipleAccountsInfoAndContext;
  c.conn.getMultipleAccountsInfoAndContext = async (ks: PublicKey[]) => { calls++; keysSeen = ks.length; return orig(ks); };
  const { rc } = cranker(c, {}, 100.01);
  await rc.safeTick(); assert.equal(calls, 1); assert.equal(keysSeen, 2);          // first read: source not known yet
  await rc.safeTick(); assert.equal(calls, 2); assert.equal(keysSeen, 3);          // then cfg, market, source
  assert.equal(c.sent.length, 0);
});

// ------------------------------------------------------------------ FeedRelay v3
const evt = (tag: number, ...a: number[]) => [`Program ${RP.toBase58()} invoke [1]`, `Program log: 0x${tag.toString(16)}, ${[0, 1, 2, 3].map((i) => "0x" + (a[i] ?? 0).toString(16)).join(", ")}`, `Program ${RP.toBase58()} success`];

test("relay v3: the crank is built with SIX accounts, the 6th being the relay root PDA [frrt]", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc } = cranker(c, {}, 100.5);
  c.onSend(() => { c.st.cfg = relayCfgBytes({ crankCount: 1n }); });
  await rc.safeTick();
  const crank = Transaction.from(c.sent[0]).instructions.at(-1)!;
  assert.equal(crank.keys.length, 6);
  assert.equal(crank.keys[5].pubkey.toBase58(), ROOT.toBase58());
  assert.equal(crank.keys[5].isWritable, false);
});

test("relay v3: a simulation that SUCCEEDS with EVT_HOLD (127) is a hold: nothing is sent, no crank is counted", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc, lines } = cranker(c, { live: true }, 100.5);   // 50 bps gap: due
  c.setLogs(evt(127, 100_500_000, 3, 5, 0));
  assert.equal(await rc.safeTick(), true);
  assert.equal(c.sent.length, 0);
  assert.equal(rc.stats.cranks, 0);
  assert.equal(rc.stats.holds, 1);
  assert.ok(lines.some((l) => /HOLD/.test(l)), lines.join("\n"));
  assert.equal(rc.alarms.size, 0, "a hold is the protocol working, not an alarm");
});

test("relay v3: a hold of a market that is not ACTIVE (EVT_HOLD with target 0) raises the status alarm, sends nothing", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc } = cranker(c, {}, 100.5);
  c.setLogs(evt(127, 0, 0, 0, 2));
  await rc.safeTick();
  assert.equal(c.sent.length, 0);
  assert.ok(rc.alarms.has("RLY:status"));
});

test("relay v3: a transaction that confirms but did not grow crankCount is NOT counted as a crank (read-back decides)", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc, lines } = cranker(c, {}, 100.5);               // onSend does not change the cfg: crankCount stays 0
  await rc.safeTick();
  assert.equal(c.sent.length, 1);
  assert.equal(rc.stats.cranks, 0);
  assert.equal(rc.stats.notLanded, 1);
  assert.ok(lines.some((l) => /NOT LANDED/.test(l)), lines.join("\n"));
});

test("relay v3: a cfg of version 1 or 2, or a source type the relay refuses (Chainlink), is refused at bind and never cranked", async () => {
  for (const [label, init, re] of [
    ["version 2", { cfg: { version: 2 } }, /version 2/],
    ["version 1", { cfg: { version: 1 } }, /version 1/],
    ["chainlink source", { cfg: { sourceType: 2 } }, /source type 2/],
  ] as const) {
    const c = chain(init as any); const { rc, lines } = cranker(c, {}, 130);
    assert.equal(await rc.safeTick(), false, label);
    assert.ok(lines.some((l) => re.test(l)), `${label}: ${lines.join("|")}`);
    assert.equal(c.sent.length, 0);
  }
});

test("relay v3: the liveness heartbeat is holdSlots(maxStaleness), not 0.4 x maxStaleness: age 299 of 300 is not due, age 300 is", async () => {
  assert.equal(holdSlots(600n), 300n);
  const c = chain({ mkt: { lastOracleSlot: 801n, maxStaleness: 600n } });   // slot 1100: age 299
  const { rc } = cranker(c, {}, 100);
  await rc.safeTick(); assert.equal(c.sent.length, 0);
  c.st.mkt = marketBytes({ lastOracleSlot: 800n, maxStaleness: 600n });      // age 300
  await rc.safeTick(); assert.equal(c.sent.length, 1);
});

test("relay v3: the heartbeat stays under the launcher's relay markAgeLimit for every canonical maxStaleness (300..1500)", async () => {
  const { heartbeatSlots } = await import("./relay.ts");
  const { markAgeLimit, ORACLE_CLASS } = await import("./vendor/companions/launcher.ts");
  assert.equal(heartbeatSlots(600n), 300n);
  assert.equal(heartbeatSlots(1500n), 1200n);
  for (let ms = 300n; ms <= 1500n; ms++) assert.ok(heartbeatSlots(ms) < markAgeLimit(ORACLE_CLASS.feedRelay, ms), `ms ${ms}`);
});

test("relay v3: errors 974-981 (source identity) are TERMINAL alarms, 300 / 965 / 114 are retryable", async () => {
  for (const code of [974, 975, 976, 977, 978, 979, 980, 981]) {
    const c = chain({ mkt: { lastOracleSlot: 1090n } }); const { rc } = cranker(c, {}, 100.5);
    c.setSim(String(code)); await rc.safeTick();
    assert.equal(c.sent.length, 0, String(code));
    assert.ok(rc.alarms.get("RLY:terminal")?.includes(String(code)), `${code}: ${[...rc.alarms.entries()]}`);
    assert.equal(rc.stats.terminal, 1);
    assert.equal(rc.stats.retryable, 0);
  }
  for (const code of [300, 965, 114]) {
    const c = chain({ mkt: { lastOracleSlot: 1090n } }); const { rc } = cranker(c, {}, 100.5);
    c.setSim(String(code)); await rc.safeTick();
    assert.equal(rc.stats.retryable, 1, String(code));
    assert.equal(rc.stats.terminal, 0);
    assert.ok(!rc.alarms.has("RLY:terminal"));
  }
});

test("relay v3: fast catch-up poll while the gap to the source is at or above the threshold, normal poll once closed", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc } = cranker(c, { pollMs: 4000, fastPollMs: 800 }, 101);   // 100 bps
  c.setLogs(evt(127, 101_000_000, 3, 5, 0));                            // held: the gap stays
  await rc.safeTick();
  assert.equal(rc.nextPollMs(), 800);
  const c2 = chain({ mkt: { lastOracleSlot: 1090n } });
  const r2 = cranker(c2, { pollMs: 4000, fastPollMs: 800 }, 100.01);
  await r2.rc.safeTick();
  assert.equal(r2.rc.nextPollMs(), 4000);
});

test("relay (external source): the FIRST tick reads the source too, so a healthy Pyth feed raises no 'not a verified PriceUpdateV2' alarm at startup", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const pyth = Buffer.concat([mockPythBytes({ authority: SRC, feedId: FEED_ID.toString("hex"), priceE6: 100_000_000n, confE6: 40_000n, publishTime: 1_800_000_000n, postedSlot: 1099n }), Buffer.alloc(1)]);
  const wrap = (f: (ks: PublicKey[]) => any) => async (ks: PublicKey[]) => f(ks);
  const orig = c.conn.getMultipleAccountsInfoAndContext;
  c.conn.getMultipleAccountsInfoAndContext = wrap(async (ks: PublicKey[]) => { const r = await orig(ks); r.value = r.value.map((v: any, i: number) => (ks[i].equals(SRC) ? { data: pyth, owner: MOCK_PYTH, lamports: 1, executable: false } : v)); return r; });
  c.conn.getAccountInfo = async (k: PublicKey) => (k.equals(SRC) ? { data: pyth, owner: MOCK_PYTH, lamports: 1, executable: false } : null);
  const { rc, lines } = cranker(c, { priceSource: "external" }, 100);
  assert.equal(await rc.safeTick(), true);
  assert.ok(!lines.some((l) => /ALARM/.test(l)), lines.join("\n"));
  assert.equal(c.sent.length, 0);
});

test("relay: more markets than one getMultipleAccounts allows -> the read is split (<= 100 keys per call) and every market is read", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const sizes: number[] = []; const orig = c.conn.getMultipleAccountsInfoAndContext;
  c.conn.getMultipleAccountsInfoAndContext = async (ks: PublicKey[], cm: unknown) => { sizes.push(ks.length); if (ks.length > 100) throw new Error("too many keys"); return orig(ks, cm); };
  const markets = Array.from({ length: 80 }, (_, i) => ({ name: `RLY${i}`, symbol: "RLY", relayProgram: RP, cfg: CFG, market: MKT }));
  const { rc } = cranker(c, { markets }, 100.05);
  assert.equal(await rc.safeTick(), true);
  assert.ok(sizes.length >= 2 && Math.max(...sizes) <= 100, `call sizes ${sizes.join(",")}`);
  assert.equal(sizes.reduce((a, b) => a + b, 0), 160, "every cfg+market read once (no source key before the first bind)");
});

test("relay (external source): a source older than maxSourceAge costs NO simulation (the relay would refuse it, feedStale); a fresh one is simulated", async () => {
  for (const [publishTime, expectSim] of [[1_799_999_000n, false], [1_799_999_990n, true]] as const) {
    const c = chain({ mkt: { lastOracleSlot: 100n } });                         // oracle age 1000 slots: a heartbeat crank is due
    const pyth = Buffer.concat([mockPythBytes({ authority: SRC, feedId: FEED_ID.toString("hex"), priceE6: 100_000_000n, confE6: 40_000n, publishTime, postedSlot: 1099n }), Buffer.alloc(1)]);
    const orig = c.conn.getMultipleAccountsInfoAndContext;
    c.conn.getMultipleAccountsInfoAndContext = async (ks: PublicKey[]) => { const r = await orig(ks); r.value = r.value.map((v: any, i: number) => (ks[i].equals(SRC) ? { data: pyth, owner: MOCK_PYTH, lamports: 1, executable: false } : v)); return r; };
    c.conn.getAccountInfo = async (k: PublicKey) => (k.equals(SRC) ? { data: pyth, owner: MOCK_PYTH, lamports: 1, executable: false } : null);
    let sims = 0; const osim = c.conn.simulateTransaction; c.conn.simulateTransaction = async (...a: unknown[]) => { sims++; return osim(...a); };
    const { rc } = cranker(c, { priceSource: "external" }, 100);
    await rc.safeTick();
    assert.equal(sims > 0, expectSim, `publishTime ${publishTime}: simulations ${sims}`);
    if (!expectSim) assert.equal(rc.nextPollMs(), 800, "due but the source is too old: poll fast to catch the next post");
  }
});

test("crankOrder: OI first, then alive markets longest-waiting first (rotation), then long-dead most recent first, unreadable last", () => {
  const order = crankOrder([
    { hasOi: false, age: 5_000_000n },   // 0 dead for days
    { hasOi: false, age: 300n },         // 1 alive, cranked recently
    { hasOi: true, age: 9_000n },        // 2 users hold positions, waited longest
    { hasOi: true, age: 40n },           // 3 users hold positions, just cranked
    { hasOi: false, age: null },         // 4 unreadable
    { hasOi: false, age: 900n },         // 5 alive, waited longer than 1 (a user's new market): before 1
    { hasOi: false, age: 4_000n },       // 6 dead (> 3000 slots) but less dead than 0
  ]);
  assert.deepEqual(order, [2, 3, 5, 1, 6, 0, 4]);
  // rotation: after market 5 is cranked its age drops and it goes behind market 1
  assert.deepEqual(crankOrder([{ hasOi: false, age: 20n }, { hasOi: false, age: 300n }]), [1, 0]);
});

test("relay: due markets are cranked up to `concurrency` at a time (several markets use one short source window), never more", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  let inflight = 0, peak = 0; const osim = c.conn.simulateTransaction;
  c.conn.simulateTransaction = async (...a: unknown[]) => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 15)); try { return await osim(...a); } finally { inflight--; } };
  const markets = Array.from({ length: 9 }, (_, i) => ({ name: `RLY${i}`, symbol: "RLY", relayProgram: RP, cfg: CFG, market: MKT }));
  const { rc } = cranker(c, { markets, concurrency: 3 }, 100.5);   // 50 bps gap: every market is due
  assert.equal(await rc.safeTick(), true);
  assert.equal(peak, 3, "three at a time");
  assert.equal(c.sent.length, 9, "all nine cranked");
});

test("relay health: a tick that is slow (running, no error) is code 1 'slow', a stalled loop with no tick running is code 2, 3 errors in a row is code 2", async () => {
  const c = chain({ mkt: { lastOracleSlot: 1090n } });
  const { rc } = cranker(c, {}, 100);
  const now = (rc as any).now as () => number;
  rc.stats.lastOkMs = now() - 90_000;                       // last completed tick 90 s ago, no error
  rc.tickStartMs = now() - 85_000;                          // and a tick has been running for 85 s (paced RPC, many markets)
  let h = rc.health(6000);
  assert.equal(h.code, 1); assert.match(h.reasons[0], /tick slow: running 8\ds, last completed 9\ds ago/); assert.doesNotMatch(h.reasons[0], /failing/);
  rc.tickStartMs = now() - 400_000;                          // running for 400 s (> 3x the 60 s limit): stuck
  h = rc.health(6000); assert.equal(h.code, 2); assert.match(h.reasons[0], /no tick completed for/);
  rc.tickStartMs = null;                                     // nothing running and nothing completed for 90 s
  h = rc.health(6000); assert.equal(h.code, 2);
  rc.stats.lastOkMs = now(); rc.stats.consecutiveErrors = 3;
  h = rc.health(6000); assert.equal(h.code, 2); assert.match(h.reasons[0], /ticks failing \(3 in a row\)/);
});

test("relay: an alarm, a hold and a refusal whose numbers move with every tick are written once in their time, not at every tick; health keeps the numbers of now; another error, or one that is back, is said at once", async () => {
  const ticks = async (rc: RelayCranker, c: ReturnType<typeof chain>, n: number) => { for (let i = 0; i < n; i++) { c.st.slot += 3; await rc.safeTick(); } };
  const count = (lines: string[], re: RegExp) => lines.filter((l) => re.test(l)).length;
  // the source and the oracle grow old together (31 Dec: 12,881 lines in 18 minutes from 20 relays)
  const c = chain({ mkt: { lastOracleSlot: 100n } }); let t = 1_000_000, posted = 1_800_000_000n - 100n;
  const src = () => ({ data: Buffer.concat([mockPythBytes({ authority: SRC, feedId: FEED_ID.toString("hex"), priceE6: 100_000_000n, confE6: 40_000n, publishTime: posted, postedSlot: 1n }), Buffer.alloc(1)]), owner: MOCK_PYTH, lamports: 1, executable: false }), orig = c.conn.getMultipleAccountsInfoAndContext;
  c.conn.getMultipleAccountsInfoAndContext = async (ks: PublicKey[]) => { const r = await orig(ks); r.value = r.value.map((v: any, i: number) => (ks[i].equals(SRC) ? src() : v)); return r; };
  c.conn.getAccountInfo = async () => src();
  const { rc, lines } = cranker(c, { priceSource: "external", now: () => t }, 100), second = async () => { t += 1_000; posted -= 1n; await ticks(rc, c, 1); }; // (the cluster's clock is this machine's: the price grows old instead)
  for (let i = 0; i < 110; i++) await second();
  assert.equal(count(lines, /ALARM RELAY RLY: source price is/), 1); assert.equal(count(lines, /ALARM RELAY RLY: oracle STALE/), 1); const seen = rc.alarms.get("RLY:source"); await second(); assert.notEqual(rc.alarms.get("RLY:source"), seen, "health says the age of now");
  for (let i = 0; i < 100; i++) await second();
  assert.equal(count(lines, /source price is/), 2, "again after two minutes"); assert.equal(count(lines, /oracle STALE/), 2);
  // it comes back for a moment: cleared, and the next time it is said again at once
  posted = 1_800_000_000n; await second(); assert.equal(count(lines, /source alarm cleared/), 1); posted -= 200n; await second(); assert.equal(count(lines, /source price is/), 3);
  // taken off and served again within two minutes: said for the new one
  const m = { name: "RLY", symbol: "RLY", relayProgram: RP, cfg: CFG, market: MKT }; rc.setMarkets([]); rc.setMarkets([m]); await second(); assert.equal(count(lines, /source price is/), 4);

  const h = chain({ mkt: { lastOracleSlot: 1090n } }), held = cranker(h, { now: () => 5_000_000 }, 100.5);
  for (let i = 0; i < 5; i++) { h.setLogs(evt(127, 100_500_000 + i, 3 + i, 5, 0)); h.st.mkt.writeBigUInt64LE(100_000_000n + BigInt(i), MktOff.markPrice); await ticks(held.rc, h, 1); }
  assert.equal(count(held.lines, /^HOLD/), 1); assert.equal(held.rc.stats.holds, 5);
  h.setLogs([]); h.setSim("300"); await ticks(held.rc, h, 3); h.setSim("965"); await ticks(held.rc, h, 3);
  assert.equal(count(held.lines, /ALARM RELAY RLY: crank fails/), 2, "one for each error"); assert.match(held.rc.alarms.get("RLY:crank")!, /965/);
  h.setSim(String(RERR.tooSoon)); for (let i = 0; i < 4; i++) { h.st.mkt.writeBigUInt64LE(100_000_000n + BigInt(i), MktOff.markPrice); await ticks(held.rc, h, 1); }
  assert.equal(count(held.lines, /refused tooSoon/), 1);
});
