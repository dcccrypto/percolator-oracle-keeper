import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { MktOff, parseMarket } from "./vendor/percolator-cli/lean/index.js";
import { RELAY_CFG_SIZE, RELAY_VERSION, RERR, deriveRelayPda, parseRelayCfg } from "./vendor/companions/feedrelay.ts";
import { RelayCranker } from "./relay.ts";
import { loadLeanConfig } from "./config.ts";
import { MOCK_PYTH } from "./mock-feed.ts";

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
const FEED_ID = Buffer.alloc(32, 7);

function relayCfgBytes(o: { mode?: number; halt?: number; minFundDt?: bigint; crankCount?: bigint; cumFundE6?: bigint; market?: PublicKey; bump?: number } = {}): Buffer {
  const b = Buffer.alloc(RELAY_CFG_SIZE);
  b.write("FRLY", 0, "latin1"); b[4] = 2; b[5] = 1; b[6] = o.mode ?? 1; b[7] = o.halt ?? 0;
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
  const sent: Buffer[] = []; let simErr: string | null = null; let onSend: (() => void) | null = null;
  const acct = (k: PublicKey) => k.equals(CFG) ? { data: st.cfg, owner: RP, lamports: 1, executable: false } : k.equals(MKT) ? { data: st.mkt, owner: PERC, lamports: 1, executable: false } : k.equals(SRC) ? { data: Buffer.alloc(200), owner: MOCK_PYTH, lamports: 1, executable: false } : null;
  const conn: any = {
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => ({ context: { slot: st.slot }, value: ks.map(acct) }),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map(acct),
    getSlot: async () => st.slot, getBlockTime: async () => 1_800_000_000,
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }),
    simulateTransaction: async () => ({ value: simErr === null ? { err: null, logs: [] } : { err: { InstructionError: [1, { Custom: Number(simErr) }] }, logs: ["Program log: refused"] } }),
    sendRawTransaction: async (raw: Buffer) => { sent.push(raw); onSend?.(); return "sig1"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }), getBlockHeight: async () => 1,
  };
  return { conn, st, sent, setSim: (c: string | null) => { simErr = c; }, onSend: (f: () => void) => { onSend = f; } };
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
  assert.deepEqual(crank.keys.map((k) => k.pubkey.toBase58()), [CFG, MKT, SRC, PDA, PERC].map((k) => k.toBase58()));
  assert.equal(rc.stats.cranks, 1);
  assert.ok(lines.some((l) => /^CRANKED RELAY RLY crank \[price gap 50 bps\]/.test(l) && /crankCount 1/.test(l) && /\| sig1$/.test(l)), lines.join("\n"));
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
