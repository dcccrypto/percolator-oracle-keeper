// keeper-takeover-1222: an at-risk SOLVENT leg must stay liquidatable whatever the keeper already holds.
//
// Core (Percolator/Core/TradeAndLiqOps.lean:324, coreRev a653dcf; Program.lean:1852 at 1e0f0e7): Liquidate mode 1 credits the VICTIM's side to the takeover portfolio and requires
// `liqSide == FLAT || liqSide == side`, so a takeover portfolio that holds a SHORT on market M can never take over a LONG on M (invalidSide; mode 0 is for bankrupt legs only).
// Live (devnet 22 Dec): the only takeover portfolio took a short slice of relay-Hhc999 at 23:51Z and never unloads it, so the long of 7ATmsw stayed "ALARM UNSERVED ... liquidator-leg".
//
// The model here: the real LeanLiquidator.tick (planTick, planTakeoverSlice = the program's own arithmetic, simulate, sign, send, in-flight journal) on a snapshot that the test owns
// (state parsed from the local-bankrupt fixture, victims patched under maintenance margin but solvent). Only the chain read is replaced; every decision is the keeper's.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { loadLeanConfig } from "./config.ts";
import { LeanLiquidator } from "./liquidation.ts";
import { txDefaults } from "./tx.ts";
import {
  DEFAULT_LIQUIDATOR_POLICY, IX, MARKET_SIZE, PORTFOLIO_SIZE, SIDE, evaluatePortfolio, marketState, planTakeoverSlice, planTick, portfolioState,
  type MktState, type PflState,
} from "./vendor/percolator-cli/lean/index.js";

txDefaults.pollMs = 1; txDefaults.budgetMs = 60;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BANK = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-bankrupt.json"), "utf8"));
const payer = Keypair.generate();
type Row = { address: string; owner: string; lamports: number; b64: string };

// ---- fixture state ----
const PF = new Map<string, PflState>(), MK = new Map<string, MktState>();
for (const r of BANK.accounts as Row[]) {
  const d = Buffer.from(r.b64, "base64");
  if (d.length === PORTFOLIO_SIZE) PF.set(r.address.slice(0, 6), portfolioState(new PublicKey(r.address), d));
  else if (d.length === MARKET_SIZE) MK.set(r.address.slice(0, 6), marketState(new PublicKey(r.address), d));
}
const BTC = MK.get(BANK.markets.BTC.market.slice(0, 6))!;
const clone = <T,>(x: T): T => structuredClone(x);
/** a second market with the same numbers as BTC (the fixture's ETH leg state is not a solvent one): several markets, same arithmetic */
const M2: MktState = { ...clone(BTC), key: new Keypair().publicKey.toBase58(), marketId: BTC.marketId + 1000n };
const SLOT = BTC.lastOracleSlot + 5n;
const mkts = () => new Map<string, MktState>([[BTC.key, clone(BTC)], [M2.key, clone(M2)]]);
const served = new Set([BTC.key, M2.key]);
const policy = () => ({ ...DEFAULT_LIQUIDATOR_POLICY, takeover: true, exclude: new Set<string>(), ownPortfolios: new Set<string>() });
const ordered = (vs: PflState[]) => { const m = mkts(); return planTick(vs.flatMap((p) => evaluatePortfolio(p, m, SLOT + 1n, served)), m, policy()).liquidations; };

/** a victim: the fixture's BTC leg of `src` (long 8ZrirQ / short DY4Y7K) on `market`, no free capital, its lock shrunk until the leg is solvent but under maintenance margin
 *  (`deeper` more 10 % steps: a larger deficit, so the leg is planned earlier) */
function victim(src: string, market: MktState, side: number, deeper = 0): PflState {
  const base = PF.get(src)!, leg = base.legs.find((l) => l.market === BTC.key && l.side === side)!;
  const relabel = (lock: bigint): PflState => ({ ...clone(base), key: new Keypair().publicKey.toBase58(), capital: 0n, totalLockedMm: lock, legs: [{ ...clone(leg), index: 0, market: market.key, marketId: market.marketId, lockedMm: lock }] });
  const ok = (p: PflState) => { const o = ordered([p]); return o.length === 1 && o[0].decision.mode === 1 && o[0].eval.liq.settle.badDebt === 0n; };
  let lock = leg.lockedMm, first: bigint | null = null;
  for (; lock > 1_000n; lock = (lock * 9n) / 10n) if (ok(relabel(lock))) { first = lock; break; }
  if (first === null) throw new Error("no at-risk solvent patch for " + src);
  let cur = first;
  for (let i = 0; i < deeper; i++) { const n = (cur * 9n) / 10n; if (!ok(relabel(n))) break; cur = n; }
  return relabel(cur);
}
const vLong = (m: MktState = BTC, deeper = 0) => victim("8ZrirQ", m, SIDE.LONG, deeper), vShort = (m: MktState = BTC, deeper = 0) => victim("DY4Y7K", m, SIDE.SHORT, deeper);

/** a flat takeover portfolio of the keeper's key with plenty of capital for a whole leg */
function takeoverPfl(capital = 2_000_000_000n): PflState {
  return { ...clone(PF.get("CU5gs5")!), key: new Keypair().publicKey.toBase58(), owner: payer.publicKey.toBase58(), dex: BANK.dex, capital, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n, legs: [] };
}
/** the takeover portfolio after it took `v` over: the program's own arithmetic (planTakeoverSlice), as the chain would show it */
function holding(p: PflState, v: PflState): PflState {
  const markets = mkts();
  const plan = planTakeoverSlice(v, 0, markets, p, SLOT + 1n, { slice: true, safetyBps: 100n });
  assert.ok(plan.feasible, `setup: ${plan.reason} ${plan.detail}`);
  return { ...plan.liqAfter, key: p.key, owner: p.owner, dex: p.dex };
}

/** a takeover portfolio that holds `v` and has just enough capital left that no further slice of that side fits (the pool of that side is exhausted by capital) */
function drained(v: PflState, p: PflState = takeoverPfl()): PflState {
  const need = holding(p, v).totalIm;
  const d = holding({ ...p, capital: (need * 105n) / 100n }, v);
  const more = planTakeoverSlice(v.legs[0].side === SIDE.LONG ? vLong(BTC, 6) : vShort(BTC, 6), 0, mkts(), d, SLOT + 1n, { slice: true, safetyBps: 100n });
  assert.ok(!more.feasible, `setup: a further slice must not fit (${more.reason})`);
  return d;
}

type Snap = { targets: { symbol: string; key: PublicKey }[]; slot: bigint; pfls: PflState[]; markets: Map<string, MktState>; liqPfls: PflState[]; solLamports: bigint | null };

/** what the fake node answers and what it was asked (read at call time: a test flips `nodeSlot` to make the node catch up).
 *  A request that carries a minContextSlot above `nodeSlot` is answered -32016, as the RPC contract says; `reads`/`sims`/`pushes` record the floor each call carried. */
interface Ctl { statusThrows?: boolean; nodeSlot: number; landSlot?: number; simSlot?: number; reads: (number | undefined)[]; sims: (number | undefined)[]; pushes: (number | undefined)[] }
const behindErr = () => Object.assign(new Error("failed to get info about account: Minimum context slot has not been reached"), { code: -32016 });
const floorOf = (cfg: unknown): number | undefined => (cfg && typeof cfg === "object" ? (cfg as { minContextSlot?: number }).minContextSlot : undefined);
function fakeConn(o: Ctl) {
  const byKey = new Map<string, Row>((BANK.accounts as Row[]).map((r) => [r.address, r]));
  const mk = (r: Row | undefined) => (r ? { data: Buffer.from(r.b64, "base64"), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } : null);
  const sent: Buffer[] = [];
  const feeAta = getAssociatedTokenAddressSync(new PublicKey(BANK.usdc), payer.publicKey, false, new PublicKey(byKey.get(BANK.usdc)!.owner)).toBase58();
  const conn: any = {
    rpcEndpoint: "http://127.0.0.1:1",
    getSlot: async () => o.nodeSlot,
    getAccountInfo: async (k: PublicKey) => (k.toBase58() === feeAta ? { data: Buffer.alloc(165), owner: new PublicKey(byKey.get(BANK.usdc)!.owner), lamports: 1, executable: false } : mk(byKey.get(k.toBase58()))),
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map((k) => mk(byKey.get(k.toBase58()))),
    getMultipleAccountsInfoAndContext: async (ks: PublicKey[], cfg?: unknown) => { const f = floorOf(cfg); o.reads.push(f); if (f !== undefined && f > o.nodeSlot) throw behindErr(); return { context: { slot: o.nodeSlot }, value: ks.map((k) => mk(byKey.get(k.toBase58()))) }; },
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1_000_000 }),
    simulateTransaction: async (_tx: unknown, cfg?: unknown) => { const f = floorOf(cfg); o.sims.push(f); if (f !== undefined && f > (o.simSlot ?? o.nodeSlot)) throw behindErr(); return { value: { err: null, logs: [] } }; },
    sendRawTransaction: async (raw: Buffer, opts?: unknown) => { o.pushes.push(floorOf(opts)); sent.push(raw); return "sig"; },
    getSignatureStatuses: async (sigs: string[]) => {
      if (o.statusThrows) throw new Error("429 Too Many Requests");
      return { context: { slot: o.nodeSlot }, value: sigs.map(() => ({ confirmationStatus: "confirmed", err: null, slot: o.landSlot ?? o.nodeSlot })) };
    },
    getEpochInfo: async () => ({ blockHeight: 1, absoluteSlot: o.nodeSlot }),
    getBlockHeight: async () => 1,
  };
  return { conn, sent };
}
const liqIxs = (raw: Buffer) => Transaction.from(raw).instructions.filter((i) => i.programId.toBase58() === BANK.percolator && i.data[0] === IX.Liquidate);
/** [victim portfolio key, takeover portfolio key] of every Liquidate mode-1 sent (keys 2 and 7 of the instruction) */
const uniq = (sent: Buffer[]) => [...new Map(sent.map((raw) => [Transaction.from(raw).signature!.toString("base64"), raw])).values()];
const takeovers = (sent: Buffer[]) => uniq(sent).flatMap((raw) => liqIxs(raw).map((i) => [i.keys[2].pubkey.toBase58(), i.keys[7]?.pubkey.toBase58() ?? ""] as const));

function make(opts: { statusThrows?: boolean; sides?: Record<string, "long" | "short">; journal?: string; takeover: string[]; gated?: boolean; behindWaitMs?: number } ) {
  const cfg = loadLeanConfig(BANK, { LEAN_CLUSTER: "local" });
  const ctl: Ctl = { statusThrows: opts.statusThrows, nodeSlot: Number(SLOT), reads: [], sims: [], pushes: [] }, { conn, sent } = fakeConn(ctl);
  const lines: string[] = []; const c = { t: 1_000_000 };
  const l = new LeanLiquidator({
    conn, percolator: cfg.percolator, dex: cfg.dex, targets: cfg.markets.map((m) => ({ symbol: m.symbol, key: m.market })), payer,
    takeoverPortfolios: opts.takeover.map((k) => new PublicKey(k)), takeoverSides: new Map(Object.entries(opts.sides ?? {})), live: true, log: (x: string) => lines.push(x), now: () => c.t,
    ...(opts.journal ? { inflightFile: opts.journal } : {}), ...(opts.behindWaitMs !== undefined ? { behindWaitMs: opts.behindWaitMs } : {}),
  } as any);
  const realSnapshot = (l as any).snapshot.bind(l) as () => Promise<unknown>;
  const targets = [{ symbol: "BTC", key: new PublicKey(BTC.key) }, { symbol: "M2", key: new PublicKey(M2.key) }];
  const world = (pfls: PflState[], liqPfls: PflState[]) => {
    const snap: Snap = { targets, slot: SLOT, pfls, markets: mkts(), liqPfls, solLamports: 10_000_000_000n };
    // gated: the REAL snapshot() runs its read (floor, -32016 wait) and its answer decides: a null (no node has reached our own last landed transaction) skips the tick, else the world below is planned on
    (l as any).snapshot = opts.gated ? async () => ((await realSnapshot()) ? { ...snap, slot: BigInt(ctl.nodeSlot) } : null) : async () => snap;
    return snap;
  };
  const tick = async () => { for (let i = 0; i < 3; i++) { try { await l.tick(); return; } catch (e) { if (!/^UNCONFIRMED/.test(String((e as Error)?.message))) throw e; } c.t += 3_000; } };
  return { l, lines, sent, c, world, tick, ctl };
}
const side = (s: number) => (s === SIDE.LONG ? "long" : "short");
/** what each sent Liquidate did, by name: "<victim name> -> <takeover portfolio name>" */
const did = (sent: Buffer[], names: Map<string, string>) => takeovers(sent).map(([v, p]) => `${names.get(v) ?? v} -> ${names.get(p) ?? p}`);
const nm = (...xs: [PflState, string][]) => new Map(xs.map(([p, n]) => [p.key, n]));
const log = (t: { lines: string[] }, re: RegExp) => t.lines.filter((x: string) => re.test(x)).join(" // ").slice(0, 1500);

test("model: the at-risk legs are solvent under-margined mode-1 legs; a deeper short is planned before a long", () => {
  const vs = [vLong(), vShort(BTC, 6), vLong(M2), vShort(M2, 6)];
  const o = ordered(vs);
  assert.equal(o.length, 4);
  for (const x of o) { assert.equal(x.decision.mode, 1); assert.equal(x.eval.liq.settle.badDebt, 0n); }
  assert.equal(o[0].eval.side, SIDE.SHORT, "the short is the most urgent");
});

test("(1) live state, in sequence: A took a short on M, then a second short and a long are at risk on M. The long goes to B (A cannot take it: the program refuses the opposite side on M); the second short STACKS into A", async () => {
  const s1 = vShort(BTC, 6), s2 = vShort(BTC, 6), lv = vLong();
  const a = takeoverPfl(), b = takeoverPfl();
  const t = make({ takeover: [a.key, b.key], sides: { [a.key]: "short", [b.key]: "long" } });
  const names = nm([s1, "short1"], [s2, "short2"], [lv, "long"], [a, "A"], [b, "B"]);
  const w0 = t.world([s1], [a, b]);
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["short1 -> A"], log(t, /LIQUID|UNSERVED|FAILED/));
  const aNow = w0.liqPfls.find((p) => p.key === a.key)!;
  assert.ok(aNow.legs.some((l) => l.market === BTC.key && l.side === SIDE.SHORT), "A holds the short, as on the chain after the takeover");
  t.sent.length = 0;
  t.world([s2, lv], [aNow, w0.liqPfls.find((p) => p.key === b.key)!]);
  await t.tick();
  assert.deepEqual(did(t.sent, names).sort(), ["long -> B", "short2 -> A"], `sent: ${did(t.sent, names)}; ${log(t, /LIQUID|UNSERVED|FAILED/)}`);
  assert.equal(t.l.stats.unserved, 0);
});

test("(2) both sides at risk at once on two markets, one long and one short portfolio: all four legs are served, each side by its own portfolio", async () => {
  const vs = [vLong(BTC), vShort(BTC, 6), vLong(M2), vShort(M2, 6)];
  const a = takeoverPfl(), b = takeoverPfl();
  const t = make({ takeover: [a.key, b.key], sides: { [a.key]: "short", [b.key]: "long" } });
  const names = nm([vs[0], "longBTC"], [vs[1], "shortBTC"], [vs[2], "longM2"], [vs[3], "shortM2"], [a, "A"], [b, "B"]);
  t.world(vs, [a, b]);
  await t.tick();
  assert.deepEqual(did(t.sent, names).sort(), ["longBTC -> B", "longM2 -> B", "shortBTC -> A", "shortM2 -> A"], log(t, /LIQUID|UNSERVED|FAILED/));
  assert.equal(t.l.stats.unserved, 0);
});

test("(3) pool exhausted on one side (the short portfolio has no capital left for another slice): that side is reported (side, market, what to add), the other side is still served in the same tick, health says degraded", async () => {
  const s2 = vShort(BTC, 6), lv = vLong();
  const a = takeoverPfl(), b = takeoverPfl();
  const ah = drained(vShort(BTC, 6), a);
  const t = make({ takeover: [a.key, b.key], sides: { [a.key]: "short", [b.key]: "long" } });
  const names = nm([s2, "short2"], [lv, "long"], [a, "A"], [b, "B"]);
  t.world([s2, lv], [ah, b]);
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["long -> B"], log(t, /LIQUID|UNSERVED|FAILED/));
  assert.equal(t.l.stats.unserved, 1);
  const alarm = log(t, /UNSERVED/);
  assert.match(alarm, /no short takeover portfolio can take/i, alarm);
  assert.match(alarm, /LIQ_PORTFOLIOS?_SHORT/, "the alarm names what to add");
  assert.match(alarm, /add capital/);
  const h = t.l.health(2_000);
  assert.equal(h.code, 1); assert.ok(h.reasons.some((r) => /1 at-risk leg\(s\) unserved/.test(r)), h.reasons.join("|"));
});

test("(4) restart: a keeper that has just started sees a held slice on the chain; a second slice of the same side stacks into it while the capital lasts (it used to be refused for good)", async () => {
  const s = vShort(BTC, 6), a = takeoverPfl();
  const ah = holding(a, vShort(BTC, 6));
  const t = make({ takeover: [a.key] }); // the live configuration: one plain (untagged) portfolio
  t.world([s], [ah]);
  await t.tick();
  assert.deepEqual(did(t.sent, nm([s, "S"], [a, "A"])), ["S -> A"], log(t, /LIQUID|UNSERVED|FAILED/));
  assert.equal(t.l.stats.unserved, 0);
  assert.equal(t.l.stats.held, 1, "HOLDING is true after a restart too (the chain says so)");
  assert.match(t.l.health(2_000).reasons.join("|"), /HOLDING 1/);
});

test("(5) an untagged portfolio that holds a short on BTC still serves a long on ANOTHER market (the program only refuses the opposite side on the same market); the long on BTC itself is reported as an exhausted pool", async () => {
  const lm2 = vLong(M2), lbtc = vLong(BTC), a = takeoverPfl();
  const ah = holding(a, vShort(BTC, 6));
  const t = make({ takeover: [a.key] });
  const names = nm([lm2, "longM2"], [lbtc, "longBTC"], [ah, "A"]);
  t.world([lm2, lbtc], [ah]);
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["longM2 -> A"], log(t, /LIQUID|UNSERVED|FAILED/));
  assert.equal(t.l.stats.unserved, 1);
  assert.match(log(t, /UNSERVED/), /no long takeover portfolio can take this .* leg \(the long pool is exhausted/);
});

test("(6) crash between sign and landing: after a restart from the journal the signed slice's own victim leg is not signed again, its bytes are re-sent unchanged, and another victim is still served", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tk-")), journal = path.join(dir, "inflight.json");
  const s1 = vShort(BTC, 6), s2 = vShort(BTC, 6), b = takeoverPfl();
  const t1 = make({ takeover: [b.key], journal, statusThrows: true });
  t1.world([s1], [b]);
  await t1.tick();
  assert.equal(takeovers(t1.sent).length, 1, log(t1, /LIQUID|UNSERVED|FAILED|FLIGHT/));
  assert.ok(fs.existsSync(journal) && JSON.parse(fs.readFileSync(journal, "utf8")).entries.some((e: any) => e.liqPfl === b.key), "the signed slice is journaled with its takeover portfolio");
  // process dies here. The new process: the chain does not show the slice yet (it may still land); s1 is still read at its old size
  const t2 = make({ takeover: [b.key], journal, statusThrows: true });
  t2.world([s1, s2], [b]);
  await t2.tick();
  // the restored in-flight transaction is re-sent with its identical bytes (the first short's); nothing NEW is signed for s1, the program arbitrates the stacked s2
  assert.deepEqual(takeovers(t2.sent).filter(([v]) => v === s1.key).length, 1, "s1: only the journaled transaction is on the wire, once per process: " + t2.lines.slice(-12).join(" // ").slice(0, 2000));
  assert.deepEqual(takeovers(t2.sent).filter(([v]) => v === s2.key).map(([, to]) => to), [b.key], "the other victim is not held by the first slice: " + log(t2, /LIQUID|UNSERVED|FLIGHT/));
  assert.match(log(t2, /restored 1 unsettled/), /restored 1/);
  fs.rmSync(dir, { recursive: true });
});

test("(7) config: LIQ_PORTFOLIO_LONG / _SHORT (and the plural lists) tag portfolios; a key tagged both ways is refused; a plain duplicate of a tagged key keeps the tag; the 64 cap counts the union", () => {
  const ks = Array.from({ length: 4 }, () => new Keypair().publicKey.toBase58());
  const c = loadLeanConfig(BANK, { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0], LIQ_PORTFOLIO_LONG: ks[1], LIQ_PORTFOLIOS_SHORT: `${ks[2]},${ks[3]}`, LIQ_PORTFOLIOS_LONG: ks[0] } as any) as any;
  assert.equal(c.takeoverPortfolios.length, 4);
  assert.deepEqual([...c.takeoverSides.entries()].sort(), [[ks[0], "long"], [ks[1], "long"], [ks[2], "short"], [ks[3], "short"]].sort(), "a plain duplicate of a tagged key keeps the tag");
  assert.throws(() => loadLeanConfig(BANK, { LEAN_CLUSTER: "local", LIQ_PORTFOLIO_LONG: ks[0], LIQ_PORTFOLIOS_SHORT: ks[0] } as any), /both long and short/);
  const plain = loadLeanConfig(BANK, { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0] } as any) as any;
  assert.equal(plain.takeoverSides.size, 0, "untagged stays untagged");
  const many = Array.from({ length: 33 }, () => new Keypair().publicKey.toBase58()), more = Array.from({ length: 32 }, () => new Keypair().publicKey.toBase58());
  assert.throws(() => loadLeanConfig(BANK, { LEAN_CLUSTER: "local", LIQ_PORTFOLIOS_LONG: many.join(","), LIQ_PORTFOLIOS_SHORT: more.join(",") } as any), /at most 64/);
});

test("(8) order of use: the portfolio tagged for the side first, then an untagged one that already holds the side, a flat untagged one last", async () => {
  const lv = vLong(), flat = takeoverPfl(), tagged = takeoverPfl();
  // the flat untagged portfolio is listed FIRST: only the rank (not the list order, not the size of the slice) may pick the tagged one
  const t = make({ takeover: [flat.key, tagged.key], sides: { [tagged.key]: "long" } });
  const names = nm([lv, "long"], [flat, "U"], [tagged, "B"]);
  t.world([lv], [flat, tagged]);
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["long -> B"], log(t, /LIQUID|UNSERVED|FAILED/));
  // and an untagged portfolio that already holds longs on another market comes before a flat one
  const lockedLong = holding(takeoverPfl(), vLong(M2)), flat2 = takeoverPfl();
  const t2 = make({ takeover: [flat2.key, lockedLong.key] });
  const lv2 = vLong();
  t2.world([lv2], [flat2, lockedLong]);
  await t2.tick();
  assert.deepEqual(did(t2.sent, nm([lv2, "long"], [flat2, "flat"], [lockedLong, "locked"])), ["long -> locked"], log(t2, /LIQUID|UNSERVED|FAILED/));
  // an untagged portfolio that holds the OTHER side elsewhere is the last resort: a flat one is used first, and it is still used when it is the only one
  const heldShort = holding(takeoverPfl(), vShort(M2, 6)), flat3 = takeoverPfl(), lv3 = vLong();
  const t3 = make({ takeover: [heldShort.key, flat3.key] });
  t3.world([lv3], [heldShort, flat3]);
  await t3.tick();
  assert.deepEqual(did(t3.sent, nm([lv3, "long"], [heldShort, "otherSide"], [flat3, "flat"])), ["long -> flat"], log(t3, /LIQUID|UNSERVED|FAILED/));
  const lv4 = vLong(), heldShort4 = holding(takeoverPfl(), vShort(M2, 6)), t4 = make({ takeover: [heldShort4.key] });
  t4.world([lv4], [heldShort4]);
  await t4.tick();
  assert.deepEqual(did(t4.sent, nm([lv4, "long"], [heldShort4, "otherSide"])), ["long -> otherSide"], "served when it is the only one: the program accepts it");
});

test("(9) the keeper keeps no memory of a landed slice: the plan follows whatever read it is given (the read contract keeps that read at or after our own landed slot: rows 19, 28, 31); an older read offers the other side the portfolio (the program refuses it) and the next read decides", async () => {
  const s1 = vShort(BTC, 6), l1 = vLong(), a = takeoverPfl(), b = takeoverPfl();
  const t = make({ takeover: [a.key, b.key] }); // both untagged and flat: A is listed first and ranks level with B
  const names = nm([s1, "short1"], [l1, "long1"], [a, "A"], [b, "B"]);
  const w = t.world([s1], [a, b]);
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["short1 -> A"]);
  const [aShort, bFlat] = w.liqPfls;
  t.sent.length = 0; t.c.t += 2_000;
  t.world([l1], [a, b]); // a node that has not seen the slice: A is flat in this read
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["long1 -> A"], `nothing remembers the slice: ${log(t, /LIQUID|UNSERVED|FAILED/)}`);
  t.sent.length = 0; t.c.t += 20_000; // past the failed send's backoff (1 s)
  t.world([l1], [aShort, bFlat]); // the read has caught up: A holds a short on BTC, B is free
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["long1 -> B"], "the chain decides from the first read that shows the slice");
});

test("(10) a portfolio tagged for one side that holds a leg of the other (misconfiguration, an old slice) is reported in the log and in health; the market stays blocked for that side only", async () => {
  const lv = vLong(), a = takeoverPfl(), b = takeoverPfl();
  const aShort = holding(a, vShort(BTC, 6));
  const t = make({ takeover: [a.key, b.key], sides: { [a.key]: "long", [b.key]: "long" } }); // A is tagged LONG but holds a SHORT on BTC
  t.world([lv], [aShort, b]);
  await t.tick();
  assert.match(log(t, /ALARM .* is a long takeover portfolio but holds a short leg/), /holds a short leg/);
  assert.ok(t.l.health(2_000).reasons.some((r) => /is a long takeover portfolio but holds a short leg/.test(r)), t.l.health(2_000).reasons.join("|"));
  const names = nm([lv, "long"], [aShort, "A"], [b, "B"]);
  assert.deepEqual(did(t.sent, names), ["long -> B"], "the long goes to the clean long portfolio");
});

test("(11) a takeover portfolio with all 8 leg slots in use is an exhausted pool (add a portfolio), not a capital problem", async () => {
  const lv = vLong(), first = holding(takeoverPfl(), vLong(M2));
  const extra = Array.from({ length: 7 }, (_, i) => ({ ...clone(M2), key: new Keypair().publicKey.toBase58(), marketId: M2.marketId + BigInt(i + 1) }));
  const leg = first.legs.find((l) => l.market === M2.key)!;
  const legs = [leg, ...extra.map((m, i) => ({ ...clone(leg), index: i + 1, market: m.key, marketId: m.marketId }))];
  const full: PflState = { ...first, legs, totalLockedMm: first.totalLockedMm * 8n, totalMm: first.totalMm * 8n, totalIm: first.totalIm * 8n, capital: 2_000_000_000n };
  const t = make({ takeover: [full.key] });
  const w = t.world([lv], [full]);
  for (const m of extra) w.markets.set(m.key, clone(m));
  await t.tick();
  assert.deepEqual(takeovers(t.sent), [], log(t, /LIQUID|UNSERVED|FAILED/));
  assert.match(log(t, /UNSERVED/), /no long takeover portfolio can take this .* leg \(the long pool is exhausted.*no free leg slot/);
});

/** a victim holding the BTC leg of `a` and the M2 leg of `b` (two legs of one portfolio, both at risk) */
function twoLegs(a: PflState, b: PflState): PflState {
  return { ...a, totalLockedMm: a.totalLockedMm + b.totalLockedMm, totalMm: a.legs[0].cachedMm + b.legs[0].cachedMm, totalIm: a.legs[0].cachedIm + b.legs[0].cachedIm, legs: [a.legs[0], { ...b.legs[0], index: 1 }] };
}

test("(12) legs nobody can serve do not use up the per-tick slots: 4 shorts the short pool has no capital for, and a long (B) behind them, are all handled in ONE tick", async () => {
  const shorts = Array.from({ length: 4 }, () => vShort(BTC, 6)), lv = vLong();
  const a = takeoverPfl(), b = takeoverPfl(), ah = drained(vShort(BTC, 6), a);
  const t = make({ takeover: [a.key, b.key], sides: { [a.key]: "short", [b.key]: "long" } });
  t.world([...shorts, lv], [ah, b]);
  await t.tick();
  assert.deepEqual(did(t.sent, nm([lv, "long"], [b, "B"])), ["long -> B"], log(t, /UNSERVED|LIQUID/));
  assert.equal(t.l.stats.unserved, 4, "the four shorts are counted and alarmed");
  assert.ok(t.lines.some((x) => /ALARM UNSERVED/.test(x)));
});

test("(13) one victim, two legs: the long leg cannot be served (the long portfolio has no capital left), the short leg on M2 can: the short is served, the long is alarmed, in one tick", async () => {
  const v = twoLegs(vLong(BTC, 6), vShort(M2, 0)), l = takeoverPfl(), s = takeoverPfl(), lh = drained(vLong(BTC), l);
  const t = make({ takeover: [l.key, s.key], sides: { [l.key]: "long", [s.key]: "short" } });
  t.world([v], [lh, s]);
  await t.tick();
  assert.deepEqual(did(t.sent, nm([v, "V"], [s, "S"], [l, "L"])), ["V -> S"], log(t, /UNSERVED|LIQUID/));
  assert.equal(liqIxs(uniq(t.sent)[0])[0].keys[1].pubkey.toBase58(), M2.key, "the M2 short");
  assert.match(log(t, /UNSERVED/), /no long takeover portfolio can take this .* leg \(the long pool is exhausted/);
  assert.equal(t.l.stats.unserved, 1);
});

test("(14) five longs on BTC plus a short on M2; the long portfolio has no capital left, the short one is flat: the short is served in the first tick (it used to sit behind four unservable longs)", async () => {
  const longs = Array.from({ length: 5 }, () => vLong(BTC, 6)), sv = vShort(M2, 0), l = takeoverPfl(), s = takeoverPfl(), lh = drained(vLong(BTC), l);
  const t = make({ takeover: [l.key, s.key], sides: { [l.key]: "long", [s.key]: "short" } });
  t.world([...longs, sv], [lh, s]);
  await t.tick();
  assert.deepEqual(did(t.sent, nm([sv, "SHORT-M2"], [s, "S"])), ["SHORT-M2 -> S"], log(t, /UNSERVED|LIQUID/));
  assert.equal(t.l.stats.unserved, 5);
});

test("(15) a blocked (backing off) leg does not hide a servable leg of the same victim or of another", async () => {
  const v = twoLegs(vLong(BTC, 6), vShort(M2, 0)), l = takeoverPfl(), s = takeoverPfl();
  const t = make({ takeover: [l.key, s.key], sides: { [l.key]: "long", [s.key]: "short" } });
  t.world([v], [l, s]);
  (t.l as any).backoff.set(`liq:${v.key}:0`, { fails: 1, untilMs: t.c.t + 60_000, why: "test" });
  await t.tick();
  assert.deepEqual(did(t.sent, nm([v, "V"], [s, "S"])), ["V -> S"], log(t, /BLOCKED|LIQUID/));
});

test("(16) a takeover portfolio of another dex is skipped (and said so), it never ranks ahead of a usable one nor blocks it", async () => {
  const lv = vLong(), x = { ...takeoverPfl(), dex: new Keypair().publicKey.toBase58() }, u = takeoverPfl();
  const t = make({ takeover: [x.key, u.key], sides: { [x.key]: "long" } });
  t.world([lv], [x, u]);
  await t.tick();
  assert.deepEqual(did(t.sent, nm([lv, "long"], [u, "U"], [x, "X"])), ["long -> U"], log(t, /UNSERVED|LIQUID|FAILED/));
  const t2 = make({ takeover: [x.key], sides: { [x.key]: "long" } });
  t2.world([lv], [x]);
  await t2.tick();
  assert.deepEqual(takeovers(t2.sent), []);
  assert.match(log(t2, /UNSERVED/), /a Portfolio of another dex/);
});

test("(17) replanning never sends more than the per-tick cap, nor two legs of one victim, and leaves a victim liquidated in a later round alone in the refresher", async () => {
  // 3 unservable longs (the long portfolio has no capital) + 6 servable shorts on two markets: exactly 4 sends in the tick (maxLiquidationsPerTick), one per victim
  const lh = drained(vLong(BTC), takeoverPfl()), s = takeoverPfl();
  const longs = Array.from({ length: 3 }, () => vLong(BTC, 8)), shorts = [vShort(BTC, 4), vShort(BTC, 3), vShort(BTC, 2), vShort(M2, 3), vShort(M2, 2), vShort(M2, 1)];
  const t = make({ takeover: [lh.key, s.key], sides: { [lh.key]: "long", [s.key]: "short" } });
  t.world([...longs, ...shorts], [lh, s]);
  await t.tick();
  const sent = takeovers(t.sent);
  assert.equal(sent.length, DEFAULT_LIQUIDATOR_POLICY.maxLiquidationsPerTick, log(t, /UNSERVED|LIQUID/));
  assert.equal(new Set(sent.map(([v]) => v)).size, sent.length, "one send per victim");
  // one victim with two servable legs (a short on BTC and a short on M2) plus idle longs forcing a second round: still one send for it
  const two = twoLegs(vShort(BTC, 4), vShort(M2, 1)), t2 = make({ takeover: [lh.key, s.key], sides: { [lh.key]: "long", [s.key]: "short" } });
  t2.world([...longs, two], [lh, s]);
  await t2.tick();
  assert.equal(takeovers(t2.sent).filter(([v]) => v === two.key).length, 1, log(t2, /UNSERVED|LIQUID/));
});
test("(18) a victim liquidated in a later planning round is not refreshed in the same tick (its leg was just taken over; the refresher plan was made before)", async () => {
  const lh = drained(vLong(BTC), takeoverPfl()), s = takeoverPfl();
  const idleLongs = Array.from({ length: 4 }, () => vLong(BTC, 8)); // larger deficits: they fill the first round and nobody can serve them
  const a = vShort(BTC, 4), b = vLong(M2, 0);
  // V: a short on BTC (served by S in round 2) and a losing long on M2 (a refresh candidate: its loss is above the refresh threshold)
  const v: PflState = { ...a, legs: [a.legs[0], { ...b.legs[0], index: 1, entryK: b.legs[0].entryK + 300_000_000_000n }] };
  const e = evaluatePortfolio(v, mkts(), SLOT + 1n, served).find((x) => x.legIndex === 1)!;
  assert.ok(e.pnl < 0n && e.refreshOk && -e.pnl >= DEFAULT_LIQUIDATOR_POLICY.refreshMinLoss, "setup: leg 1 of V is a refresh candidate");
  const t = make({ takeover: [lh.key, s.key], sides: { [lh.key]: "long", [s.key]: "short" } });
  t.world([...idleLongs, v], [lh, s]);
  await t.tick();
  assert.deepEqual(did(t.sent, nm([v, "V"], [s, "S"])), ["V -> S"], log(t, /UNSERVED|LIQUID/));
  assert.equal(t.l.stats.refreshLegs + t.l.stats.refreshTxs, 0, "V is not refreshed after its takeover: " + log(t, /REFRESH/));
});


test("(20) legs whose earlier send is still in flight (outcome unknown) do not use per-tick slots: a servable leg with a smaller deficit is sent in the next tick", async () => {
  // 4 shorts with the largest deficits, 4 flat short portfolios: tick 1 signs all four, none can be confirmed (status reads fail), so they stay in flight for the next ticks
  const shorts = Array.from({ length: 4 }, () => vShort(BTC, 6)), pfls = Array.from({ length: 4 }, () => takeoverPfl()), lv = vLong(M2, 0);
  const l = takeoverPfl();
  const t = make({ takeover: [...pfls.map((p) => p.key), l.key], sides: { ...Object.fromEntries(pfls.map((p) => [p.key, "short"])), [l.key]: "long" }, statusThrows: true });
  t.world(shorts, [...pfls, l]);
  await t.tick();
  assert.equal(uniq(t.sent).length, 4, log(t, /LIQUID|UNSERVED|FLIGHT/));
  t.sent.length = 0; t.c.t += 5_000;
  t.world([...shorts, lv], [...pfls, l]); // the same four victims (their sends unknown), and one more at risk with a smaller deficit
  await t.tick();
  assert.deepEqual(takeovers(t.sent).filter(([v]) => v === lv.key).map(([, to]) => to), [l.key], "the new leg is served in this tick: " + log(t, /LIQUID|UNSERVED|FLIGHT|per-tick/));
});




test("(23) a takeover portfolio owned by another key is never used (the program would refuse it), and a usable one is", async () => {
  const lv = vLong(), x = { ...takeoverPfl(), owner: new Keypair().publicKey.toBase58() }, u = takeoverPfl();
  const t = make({ takeover: [x.key, u.key] });
  t.world([lv], [x, u]);
  await t.tick();
  assert.deepEqual(did(t.sent, nm([lv, "long"], [u, "U"], [x, "X"])), ["long -> U"]);
  const t2 = make({ takeover: [x.key] });
  t2.world([lv], [x]);
  await t2.tick();
  assert.deepEqual(takeovers(t2.sent), []);
  assert.match(log(t2, /UNSERVED/), /not owned by the liquidator key/);
});

test("(24) a slice whose fate is unknown holds only its own victim leg: another victim on the same market and one on another market are served into the same portfolio", async () => {
  const s1 = vShort(BTC, 6), s2 = vShort(BTC, 6), m2 = vShort(M2, 0), a = takeoverPfl();
  const t = make({ takeover: [a.key], statusThrows: true });
  t.world([s1], [a]);
  await t.tick();
  assert.equal(takeovers(t.sent).length, 1, "setup: the first slice is signed and its outcome is unknown");
  t.sent.length = 0; t.c.t += 5_000;
  t.world([s1, s2, m2], [a]);
  await t.tick();
  assert.deepEqual(takeovers(t.sent).filter(([v]) => v === s1.key).length, 1, "s1 itself is only re-sent with its identical bytes, never signed again");
  assert.deepEqual(takeovers(t.sent).filter(([v]) => v === s2.key).map(([, to]) => to), [a.key], "s2 is not held by s1's slice: " + log(t, /LIQUID|UNSERVED|FLIGHT/));
  assert.deepEqual(takeovers(t.sent).filter(([v]) => v === m2.key).map(([, to]) => to), [a.key], "M2 is not held either");
  assert.doesNotMatch(log(t, /UNSERVED/), /exhausted/, "no leg is told the pool is exhausted");
});

test("(25) a leg whose earlier send is in flight holds back the other legs of the same victim for this tick (its state is not known)", async () => {
  const v = twoLegs(vShort(BTC, 6), vShort(M2, 0)), a = takeoverPfl();
  const t = make({ takeover: [a.key], statusThrows: true });
  t.world([v], [a]);
  await t.tick();
  const sig = (raws: Buffer[]) => uniq(raws).map((r) => Transaction.from(r).signature!.toString("base64"));
  const first = sig(t.sent);
  assert.equal(first.length, 1, "setup: one leg signed (one liquidation per victim per tick)");
  t.sent.length = 0; t.c.t += 5_000;
  t.world([v], [a]);
  await t.tick();
  assert.deepEqual(sig(t.sent), first, "only the first signature is on the wire (its bytes are re-sent); nothing new for this victim while it is unknown: " + log(t, /LIQUID|UNSERVED|FLIGHT/));
});

/** V1-V4 / C6 of council round 3: A took a short, a read SHOWED A holding it, then the slice left A outside this keeper (someone's Liquidate or A's owner's Trade), then a solvent long on that market falls at risk.
 *  The long is served at once, by mode 1 (no bad debt, the buffer pays 0): the keeper keeps no memory of a slice beyond what the chain shows. On 44b03a6 V1 waited 54 s and C6 ended in mode 0. */
for (const [name, o] of [
  ["V1 one untagged portfolio", { two: false, tagged: false, market: "BTC" }],
  ["V2 the long is on another market", { two: false, tagged: false, market: "M2" }],
  ["V3 two untagged portfolios", { two: true, tagged: false, market: "BTC" }],
  ["V4 A tagged short, B tagged long", { two: true, tagged: true, market: "BTC" }],
] as const) test(`(27) ${name}: the slice is gone, the long is served in the first tick it is at risk, by mode 1`, async () => {
  const s1 = vShort(BTC, 6), lv = vLong(o.market === "BTC" ? BTC : M2), a = takeoverPfl(), b = takeoverPfl();
  const all = o.two ? [a, b] : [a];
  const t = make({ takeover: all.map((x) => x.key), sides: o.tagged ? { [a.key]: "short", [b.key]: "long" } : {} });
  const names = nm([s1, "short"], [lv, "long"], [a, "A"], [b, "B"]);
  const w = t.world([s1], [...all]); // the keeper updates the array it is given in place
  await t.tick();
  assert.deepEqual(did(t.sent, names), ["short -> A"], "setup: A took the short");
  const aShort = w.liqPfls[0];
  t.sent.length = 0; t.c.t += 2_000;
  t.world([], [aShort, ...all.slice(1)]); await t.tick(); // a read shows the slice
  t.c.t += 4_000;
  t.world([lv], [...all]); // the slice left A: A is flat again, the long falls under margin
  const o1 = ordered([lv]); assert.ok(o1.length === 1 && o1[0].decision.mode === 1 && o1[0].eval.liq.settle.badDebt === 0n, "setup: the long is at risk and solvent");
  await t.tick();
  assert.deepEqual(did(t.sent, names), [o.tagged ? "long -> B" : "long -> A"] /* untagged: A is flat again and listed first */, log(t, /UNSERVED|LIQUID|WAIT/));
  assert.equal(t.l.stats.unserved, 0);
  assert.equal(t.l.stats.liquidations.mode0, 0, "mode 1, not a bankruptcy close: the buffer pays nothing");
});

const S_LAND = Number(SLOT) + 4; // the slot a status reply says our first transaction landed in
test("(19) a read that no node has brought up to our own last landed transaction is not planned on: nothing is sent, the skip is counted and shown in health, the floor rides on the read, the leg is served on the first caught-up read", async () => {
  const s1 = vShort(BTC, 6), lv = vLong(), a = takeoverPfl(), b = takeoverPfl();
  const t = make({ takeover: [a.key, b.key], gated: true, behindWaitMs: 250 });
  t.ctl.landSlot = S_LAND; // the status of our transaction says it landed in S_LAND, a slot the read node (at SLOT) has not reached
  t.world([s1], [a, b]);
  await t.tick(); // the first read has no floor yet
  assert.equal(takeovers(t.sent).length, 1, "setup: the first slice");
  assert.equal(t.l.minSlot, S_LAND, "the floor is the landing slot of the confirmed status");
  t.sent.length = 0; t.ctl.reads.length = 0; t.c.t += 2_000;
  t.world([lv], [a, b]);
  await t.tick();
  assert.deepEqual(t.sent, [], "no node has reached S_LAND: nothing is planned, nothing is signed");
  assert.equal(t.l.stats.behindSkips, 1); assert.ok(t.l.stats.behindRetries >= 1, "the -32016 answers were waited out first");
  assert.ok(t.ctl.reads.length >= 2 && t.ctl.reads.every((f) => f === S_LAND), `every read carried the floor: ${JSON.stringify(t.ctl.reads)}`);
  assert.match(t.l.health(2_000).reasons.join(" "), /no node has reached slot/);
  t.ctl.nodeSlot = S_LAND; t.c.t += 2_000;
  await t.tick();
  assert.equal(t.l.stats.behindStreak, 0);
  assert.deepEqual(did(t.sent, nm([lv, "long"], [a, "A"], [b, "B"])).length, 1, "the long is served in the first tick the read has caught up: " + log(t, /LIQUID|UNSERVED|BEHIND/));
});

test("(26) K4: a read that shows the victim's slot empty, then a new leg in it: nothing is signed for the empty read, the new leg is served in the first tick it is at risk", async () => {
  const v = vLong(BTC), a = takeoverPfl(), b = takeoverPfl();
  const t = make({ takeover: [a.key, b.key] });
  const w = t.world([v], [a, b]);
  await t.tick();
  assert.equal(takeovers(t.sent).length, 1, "setup: the first takeover");
  const liq = w.liqPfls; t.sent.length = 0; t.c.t += 2_000;
  t.world([{ ...clone(v), legs: [], totalLockedMm: 0n, totalMm: 0n, totalIm: 0n }], liq); await t.tick();
  assert.deepEqual(takeovers(t.sent), []);
  t.c.t += 2_000; t.world([v], liq); await t.tick();
  assert.equal(takeovers(t.sent).length, 1, log(t, /UNSERVED|LIQUID|WAIT/));
  assert.equal(t.l.stats.unserved, 0);
});



test("(28) a node that is only a moment behind (-32016) is waited for inside the tick: the tick is planned on the caught-up read, no skip", async () => {
  const s1 = vShort(BTC, 6), lv = vLong(), a = takeoverPfl(), b = takeoverPfl();
  const t = make({ takeover: [a.key, b.key], gated: true, behindWaitMs: 2_000 });
  t.ctl.landSlot = S_LAND;
  t.world([s1], [a, b]); await t.tick();
  t.sent.length = 0; t.c.t += 2_000; t.world([lv], [a, b]);
  setTimeout(() => { t.ctl.nodeSlot = S_LAND; }, 300); // the node catches up while the read waits
  await t.tick();
  assert.equal(t.l.stats.behindSkips, 0); assert.ok(t.l.stats.behindRetries >= 1);
  assert.equal(takeovers(t.sent).length, 1, log(t, /LIQUID|UNSERVED|BEHIND/));
});

test("(29) the floor is persisted in the restart journal and read back: the restarted keeper's first read carries it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tk-")), journal = path.join(dir, "inflight.json");
  const s1 = vShort(BTC, 6), a = takeoverPfl();
  const t1 = make({ takeover: [a.key], journal, gated: true });
  t1.ctl.landSlot = S_LAND;
  t1.world([s1], [a]); await t1.tick();
  assert.equal(t1.l.minSlot, S_LAND);
  assert.equal(JSON.parse(fs.readFileSync(journal, "utf8")).minSlot, S_LAND, "the journal carries the floor after the landing");
  const t2 = make({ takeover: [a.key], journal, gated: true, behindWaitMs: 150 });
  t2.world([], [a]); // a new process; its node is still behind the old process's last landed transaction
  await t2.tick();
  assert.equal(t2.l.minSlot, S_LAND, "restored");
  assert.ok(t2.ctl.reads.length >= 1 && t2.ctl.reads.every((f) => f === S_LAND), `its first read carried the floor: ${JSON.stringify(t2.ctl.reads)}`);
  assert.equal(t2.l.stats.behindSkips, 1, "and the tick was skipped because its node is behind");
  fs.rmSync(dir, { recursive: true });
});

test("(31) a transaction of unknown fate gives no floor; when it settles confirmed its status slot becomes the floor before the next plan", async () => {
  const s1 = vShort(BTC, 6), a = takeoverPfl();
  const t = make({ takeover: [a.key], statusThrows: true, gated: true, behindWaitMs: 150 });
  t.world([s1], [a]); await t.tick();
  assert.equal(takeovers(t.sent).length, 1); assert.equal(t.l.minSlot, 0, "unknown fate: no landing slot, no floor");
  t.ctl.statusThrows = false; t.ctl.landSlot = S_LAND; t.c.t += 2_000; t.ctl.reads.length = 0;
  t.world([s1], [a]); await t.tick(); // settleInflight runs first: the status says confirmed in S_LAND
  assert.equal(t.l.minSlot, S_LAND);
  assert.ok(t.ctl.reads.every((f) => f === S_LAND), `the read after the settle carried the floor: ${JSON.stringify(t.ctl.reads)}`);
  assert.equal(t.l.stats.behindSkips, 1, "this node is behind S_LAND: skipped, not planned on a read that may not show the slice");
});

test("(32) the simulation and the preflight of a plan run on a bank at or after the snapshot (and our own last landing); a node behind that is waited for, then the leg is left for the next tick with no failure backoff", async () => {
  const s1 = vShort(BTC, 6), a = takeoverPfl();
  const t = make({ takeover: [a.key], gated: true, behindWaitMs: 150 });
  t.ctl.simSlot = Number(SLOT) - 1; // the node that simulates is behind the one that was read
  t.world([s1], [a]); await t.tick();
  assert.deepEqual(t.sent, [], "not simulated, not signed");
  assert.ok(t.ctl.sims.every((f) => f === Number(SLOT)), `the simulation asked for the snapshot's slot: ${JSON.stringify(t.ctl.sims)}`);
  assert.match(log(t, /BEHIND/), /to simulate/);
  assert.equal(t.l.health(2_000).reasons.join(" ").includes("backing off"), false, "no failure backoff");
  delete t.ctl.simSlot; t.c.t += 2_000; t.world([s1], [a]); await t.tick();
  assert.equal(takeovers(t.sent).length, 1, log(t, /LIQUID|FAILED|BEHIND/));
  assert.ok(t.ctl.pushes.every((f) => f === Number(SLOT)), `the preflight carried the same floor: ${JSON.stringify(t.ctl.pushes)}`);
});

test("(30) config: the manifest's liquidator.portfolios.long / .short tag portfolios when no LIQ_PORTFOLIO* env is set", () => {
  const ks = Array.from({ length: 3 }, () => new Keypair().publicKey.toBase58());
  const m = { ...clone(BANK), liquidator: { portfolios: { long: ks[0], short: ks[1], shared: ks[2] } } };
  const c = loadLeanConfig(m, { LEAN_CLUSTER: "local" } as any) as any;
  assert.deepEqual([...c.takeoverSides.entries()].sort(), [[ks[0], "long"], [ks[1], "short"]].sort(), "shared stays untagged");
  assert.equal(c.takeoverPortfolios.length, 3);
  const e = loadLeanConfig(m, { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0] } as any) as any;
  assert.equal(e.takeoverSides.size, 0, "an env portfolio list replaces the manifest's");
});
