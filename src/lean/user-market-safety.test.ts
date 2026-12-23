/** What a stranger's market must not be able to do to the keeper: stop the liquidator, hold a serving place after it is gone, take our capital, or be cranked for ever for nothing */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as K from "./vendor/percolator-cli/lean/index.js";
import { LegOff, MAGIC, MktOff, PflOff, PORTFOLIO_SIZE, SIDE, parseMarket } from "./vendor/percolator-cli/lean/index.js";
import { loadLeanConfig } from "./config.ts";
import { LeanLiquidator } from "./liquidation.ts";
import { HOLD_MISSING_MS, selectUserMarkets, userEntry } from "./user-market.ts";
import { coreMarketBytes, key } from "./fastpath-test-helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
function bankConn(extraRows: Map<string, Buffer>, fx: any) {
  const by = new Map<string, any>(fx.accounts.map((r: any) => [r.address, r])), P = new PublicKey(fx.percolator), sent: unknown[] = [];
  const get = (k: PublicKey) => { const e = extraRows.get(k.toBase58()); if (e) return { data: e, owner: P, lamports: 1, executable: false }; const r = by.get(k.toBase58()); return r ? { data: Buffer.from(r.b64, "base64"), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } : null; };
  const slot = Math.max(...Object.values<any>(fx.markets).map((m) => Number(parseMarket(Buffer.from(by.get(m.market).b64, "base64")).lastOracleSlot))) + 20;
  const conn: any = { getSlot: async () => slot, getAccountInfo: async (k: PublicKey) => get(k), getMultipleAccountsInfoAndContext: async (ks: PublicKey[]) => ({ context: { slot }, value: ks.map(get) }),
    getProgramAccounts: async () => [...fx.accounts.filter((r: any) => r.owner === fx.percolator).map((r: any) => ({ pubkey: new PublicKey(r.address) })), ...[...extraRows].filter(([, b]) => b.length === PORTFOLIO_SIZE).map(([k]) => ({ pubkey: new PublicKey(k) }))],
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }), simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async (r: Buffer) => { sent.push(r); return "s"; }, getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }) };
  return { conn, sent, slot };
}

test("a user market that was closed on chain does not stop the liquidator, not even when it is the only one", async () => {
  const fx = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-bankrupt.json"), "utf8"));
  const cfg = loadLeanConfig(fx, { LEAN_CLUSTER: "local", LEAN_PRICE_SOURCE: "mock", LIQ_MODE: "bankrupt-only", LEAN_ROLE: "all" } as any);
  const u = key(), c = bankConn(new Map(), fx), lines: string[] = []; let t = 1e6;
  const make = (targets: { symbol: string; key: PublicKey }[], userMarkets = true) => new LeanLiquidator({ conn: c.conn, percolator: cfg.percolator, dex: cfg.dex, targets, payer: Keypair.generate(), takeoverPortfolios: [], live: true, log: (x) => lines.push(x), now: () => (t += 1_000), discovery: "dex", ...(userMarkets ? { userMarkets } : {}) });
  const l = make([...cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), { symbol: "user-x", key: u }]);
  for (let i = 0; i < 8 && !l.stats.liquidations.mode0; i++) { assert.equal(await l.safeTick(), true, lines.join("\n")); await new Promise((r) => setTimeout(r, 20)); } // the verdict of the first tick's transaction comes in between
  assert.ok(l.stats.liquidations.mode0 >= 1);
  assert.ok(l.health(2_000).reasons.some((r) => /user-x.*is not a Market/.test(r)));
  assert.equal(await make([{ symbol: "user-x", key: u }]).safeTick(), true, "creators may close every user market");
  assert.equal(await make([{ symbol: "relay-x", key: u }], false).safeTick(), false, "no relay market readable at all = a wrong program or a broken node");
});

/** a dex with one real relay market, one user market, and portfolios with one or more long legs that are under-margined (or bankrupt) after the mark fell from 5.0 to 4.5 */
function riskRig() {
  const fx = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-opened.json"), "utf8")), P = new PublicKey(fx.percolator), dex = new PublicKey(fx.dex);
  const extra = new Map<string, Buffer>(), c = bankConn(extra, { ...fx, accounts: fx.accounts.filter((x: any) => x.owner !== fx.percolator || Buffer.from(x.b64, "base64").length !== PORTFOLIO_SIZE) }), payer = Keypair.generate(), relay = key(), user = key(), take = Array.from({ length: 6 }, key);
  const w = (b: Buffer, o: number, v: bigint) => b.writeBigUInt64LE(v, o), k0 = (K as any).K_ZERO ?? 1n << 63n, one = (K as any).ADL_ONE ?? 1_000_000_000n;
  for (const mk of [relay, user]) {
    const m = coreMarketBytes({ dex, mark: 4_500_000n, maxMoveBps: 100n, maxStaleness: 1500n, lastOracleSlot: BigInt(c.slot), oiLong: 100_000_000_000n, oiShort: 100_000_000_000n });
    for (const [o, v] of [[MktOff.imBps, 2000n], [MktOff.mmBps, 1000n], [MktOff.liqFeeBps, 50n], [MktOff.maxOi, 10n ** 14n], [MktOff.rawBasisLong, 10n ** 11n], [MktOff.rawBasisShort, 10n ** 11n], [MktOff.adlLong, one], [MktOff.adlShort, one], [MktOff.kLong, k0], [MktOff.kShort, k0]] as const) w(m, o, v);
    extra.set(mk.toBase58(), m);
  }
  const pfl = (owner: PublicKey, capital: bigint, legs: { mk: PublicKey; units: bigint; /** loss per unit since entry, E6 */ loss?: bigint }[] = []) => {
    const b = Buffer.alloc(PORTFOLIO_SIZE); b.writeUInt32LE(MAGIC.PORTFOLIO, 0); dex.toBuffer().copy(b, PflOff.dex); owner.toBuffer().copy(b, PflOff.owner); w(b, PflOff.capital, capital);
    legs.forEach(({ mk, units, loss }, i) => { const L = PflOff.headerSize + i * PflOff.legStride; b[L + LegOff.active] = 1; b[L + LegOff.side] = SIDE.LONG; w(b, L + LegOff.marketId, 777n); mk.toBuffer().copy(b, L + LegOff.market); w(b, L + LegOff.rawBasis, units * 1_000_000n); w(b, L + LegOff.entryK, k0 + (loss ?? 0n) * one); });
    return b;
  };
  for (const t of take) extra.set(t.toBase58(), pfl(payer.publicKey, 1_000_000_000_000n));
  const add = (capital: bigint, ...legs: { mk: PublicKey; units: bigint; loss?: bigint }[]) => { const k = key(); extra.set(k.toBase58(), pfl(key(), capital, legs)); return k.toBase58(); };
  /** one tick of a keeper of this kind */
  const run = async (kind: "relay" | "user") => {
    const lines: string[] = [], user1 = kind === "user", l = new LeanLiquidator({ conn: c.conn, percolator: P, dex, targets: [user1 ? { symbol: "user-x", key: user } : { symbol: "relay-x", key: relay }], payer, takeoverPortfolios: user1 ? [] : take, live: true, log: (x) => lines.push(x), discovery: "dex", ...(user1 ? { userMarkets: true } : {}) });
    assert.equal(await l.safeTick(), true, lines.join("\n"));
    return { l, lines, sent: lines.filter((x) => x.startsWith("SENT LIQUIDATE")) };
  };
  return { relay, user, add, run };
}

test("our capital never takes over a leg on a user market; on a relay market the same leg is taken", async () => {
  const r = riskRig(); r.add(400_000_000n, { mk: r.relay, units: 1_000n }); r.add(400_000_000n, { mk: r.user, units: 1_000n });
  const on = await r.run("relay"); assert.equal(on.sent.length, 1, "the fixture leg is one a takeover would take"); assert.match(on.sent[0]!, /mode 1/);
  const off = await r.run("user"); assert.deepEqual([off.sent.length, off.l.stats.unserved, off.l.stats.left, off.l.stats.atRisk], [0, 0, 1, 0]);
  assert.deepEqual(off.l.health(2_000), { code: 0, reasons: [] }, "a leg we leave by design is a count, not an alarm");
});

test("legs we leave alone, however many and however large, take no place from the bankrupt ones", async () => {
  for (const n of [0, 4, 40]) {
    const r = riskRig(); for (let i = 0; i < n; i++) r.add(4_000_000_000n, { mk: r.user, units: 10_000n });
    const bad = r.add(1_000_000n, { mk: r.user, units: 1_000n, loss: 500_000n }), x = await r.run("user");
    assert.deepEqual([x.sent.length, x.l.stats.left], [1, n]); assert.ok(x.sent[0]!.includes(bad) && /mode 0/.test(x.sent[0]!));
  }
});

test("selectUserMarkets: open interest first, then served markets that were not shown, then empty ones; a market missing for 10 minutes is closed, unless no user market at all was shown", () => {
  const e = () => userEntry(key(), key(), key()), oi = [e(), e()], empty = [e(), e()], lost = [e(), e()], T = 1_000_000_000, keys = (l: { market: string }[]) => l.map((x) => x.market).sort();
  const base = { ranked: [...oi, ...empty], withOi: 2, missing: lost, seen: 1, since: {}, nowMs: T };
  let r = selectUserMarkets({ ...base, max: 3 });
  assert.deepEqual(keys(r.markets), keys([...oi, lost[0]!]));
  r = selectUserMarkets({ ...base, max: 5 });
  assert.deepEqual(keys(r.markets), keys([...oi, ...lost, empty[0]!]));
  assert.deepEqual(r.since, Object.fromEntries(lost.map((x) => [x.market, T])));
  const later = selectUserMarkets({ ...base, max: 5, since: r.since, nowMs: T + HOLD_MISSING_MS - 1 });
  assert.equal(later.closed.length, 0);
  const done = selectUserMarkets({ ...base, max: 5, since: { [lost[0]!.market]: T, [lost[1]!.market]: T + 5 }, nowMs: T + HOLD_MISSING_MS });
  assert.deepEqual(keys(done.closed), [lost[0]!.market]);
  assert.deepEqual(keys(done.markets), keys([...oi, lost[1]!, ...empty]));
  const blind = selectUserMarkets({ ...base, ranked: [], withOi: 0, seen: 0, max: 5, since: r.since, nowMs: T + 10 * HOLD_MISSING_MS });
  assert.deepEqual([keys(blind.markets), blind.closed.length], [keys(lost), 0]);
  assert.deepEqual(blind.since, Object.fromEntries(lost.map((x) => [x.market, T + 10 * HOLD_MISSING_MS])));
  // seen again: its clock is forgotten
  assert.deepEqual(selectUserMarkets({ ...base, missing: [], max: 5, since: r.since }).since, {});
});
