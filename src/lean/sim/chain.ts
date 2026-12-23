/**
 * lean/sim/chain.ts — the chain of the liquidator simulator: slots, a state per slot (so a node that lags can answer from its own bank), and the program,
 * executed instruction by instruction with the vendored port's arithmetic (simSettleLeg / simLiquidate / simTakeoverCredit). A transaction is atomic.
 */
import * as fs from "node:fs"; import * as path from "node:path"; import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  IX, LegOff, MAGIC, MARKET_SIZE, MktOff, PORTFOLIO_SIZE, PflOff, SIDE, STATUS, cloneMkt, clonePfl, evaluatePortfolio, marketState, planTick, portfolioState, probeWouldPass,
  simLiquidate, simSettleLeg, simSyncLegMargins, simTakeoverCredit, DEFAULT_LIQUIDATOR_POLICY, type CoreRules, type LegState, type MktState, type PflState,
} from "../vendor/percolator-cli/lean/index.js";
import { projectOracleK } from "../vendor/percolator-cli/lean/core-math.js";
export { SIDE, STATUS };
export type { MktState, PflState, LegState };

// ---- fixture (a localnet dump: program, dex, mint, one market and portfolio layout)
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BANK = JSON.parse(fs.readFileSync(path.join(HERE, "../__fixtures__/local-bankrupt.json"), "utf8"));
export const ROWS = BANK.accounts as { address: string; owner: string; lamports: number; b64: string }[];
export const ROW = new Map(ROWS.map((r) => [r.address, r]));
export const PROG = BANK.percolator as string, DEX = BANK.dex as string;
const mktTpl = Buffer.from(ROW.get(BANK.markets.BTC.market)!.b64, "base64");
export const BTC0 = marketState(BANK.markets.BTC.market, mktTpl);
const PF0 = ROWS.filter((r) => Buffer.from(r.b64, "base64").length === PORTFOLIO_SIZE).map((r) => portfolioState(r.address, Buffer.from(r.b64, "base64")));
let kn = 0;
/** deterministic keys: the n-th key of a process is always the same */
export const newKeypair = () => Keypair.fromSeed(createHash("sha256").update(`liqsim-${kn++}`).digest());
export const newKey = () => newKeypair().publicKey.toBase58();
export const resetKeys = () => { kn = 1; };
export const PAYER = newKeypair();
export const payerKey = PAYER.publicKey.toBase58();

// ---- account bytes (round-trip checked against the vendored parsers in sim.test.ts)
const w = (b: Buffer, o: number, v: bigint) => b.writeBigUInt64LE(BigInt.asUintN(64, v), o), pk = (b: Buffer, o: number, k: string) => new PublicKey(k).toBuffer().copy(b, o);
const MF = ["marketId", "markPrice", "lastOracleSlot", "maxStaleness", "imBps", "mmBps", "liqFeeBps", "maxMoveBps", "minMm", "realizedPool", "insurance", "insFronted", "totalPosPnl", "oiLong", "oiShort", "rawBasisLong", "rawBasisShort", "adlLong", "adlShort", "kLong", "kShort", "activeLegs", "buffer", "cumFronted", "cumRepaid", "cumBadDebtPaid"] as const;
const LF = ["marketId", "rawBasis", "entryK", "posPnl", "cachedMm", "cachedIm", "lastRefreshSlot", "lockedMm"] as const;
export function encM(m: MktState): Buffer { const b = Buffer.from(mktTpl); b.writeUInt8(m.status, MktOff.status); b.writeUInt16LE(Number(m.maxFrontBps), MktOff.maxFrontBps); for (const f of MF) w(b, MktOff[f], m[f]); return b; }
export function encP(p: PflState): Buffer {
  const b = Buffer.alloc(PORTFOLIO_SIZE); b.writeUInt32LE(MAGIC.PORTFOLIO, 0); pk(b, PflOff.dex, p.dex); pk(b, PflOff.owner, p.owner);
  for (const f of ["capital", "totalLockedMm", "totalMm", "totalIm"] as const) w(b, PflOff[f], p[f]);
  for (const l of p.legs) { const o = PflOff.headerSize + l.index * PflOff.legStride; b.writeUInt8(1, o); b.writeUInt8(l.side, o + LegOff.side); b.writeUInt8(l.bankruptMark, o + LegOff.bankruptMark); pk(b, o + LegOff.market, l.market); for (const f of LF) w(b, o + LegOff[f], l[f]); }
  return b;
}

// ---- state
export interface State { slot: number; m: Map<string, MktState>; p: Map<string, PflState> }
export const cloneSt = (s: State): State => ({ slot: s.slot, m: new Map([...s.m].map(([k, v]) => [k, cloneMkt(v)])), p: new Map([...s.p].map(([k, v]) => [k, clonePfl(v)])) });
export interface LiqIx { victim: string; market: string; mode: 0 | 1; qty: bigint; to: string | null }
export const progIxs = (tx: Transaction) => tx.instructions.filter((i) => i.programId.toBase58() === PROG);
export function liqOf(tx: Transaction): LiqIx | null {
  const i = progIxs(tx).find((x) => x.data[0] === IX.Liquidate); if (!i) return null;
  const mode = (i.data.length > 1 ? i.data[1] : 0) as 0 | 1; return { victim: i.keys[2].pubkey.toBase58(), market: i.keys[1].pubkey.toBase58(), mode, qty: i.data.length >= 10 ? i.data.readBigUInt64LE(2) : 0n, to: mode === 1 ? i.keys[7].pubkey.toBase58() : null };
}
export interface ExecOut { err: string | null; next: State; badDebt: bigint; closed: bigint }
class Refuse extends Error {}
/** the program on `st` at its slot: atomic, `st` is not modified. `rules`: which Core's health test Liquidate makes */
export function exec(st: State, tx: Transaction, rules: CoreRules = "leg-v1"): ExecOut {
  const n: State = { slot: st.slot, m: new Map(st.m), p: new Map(st.p) }, slot = BigInt(st.slot); let badDebt = 0n, closed = 0n;
  const M = (k: string) => { const x = n.m.get(k); if (!x) throw new Refuse("unknown market"); const c = cloneMkt(x); n.m.set(k, c); return c; }, P = (k: string) => { const x = n.p.get(k); if (!x) throw new Refuse("unknown portfolio"); const c = clonePfl(x); n.p.set(k, c); return c; };
  const tidy = (p: PflState) => { p.legs = p.legs.filter((l) => l.side !== SIDE.FLAT || l.posPnl > 0n); };
  /** every other open leg must have been refreshed in this slot and its market must be passed */
  const fresh = (p: PflState, but: string, keys: string[]) => { for (const l of p.legs) if (l.side !== SIDE.FLAT && l.market !== but) { if (!keys.includes(l.market)) throw new Refuse("missing leg market"); if (l.lastRefreshSlot !== slot) throw new Refuse("stalePortfolioLeg"); } };
  try {
    for (const i of progIxs(tx)) {
      const k = i.keys.map((x) => x.pubkey.toBase58());
      if (i.data[0] === IX.RefreshLeg) {
        const m = M(k[1]), p = P(k[2]), l = p.legs.find((x) => x.market === k[1]); if (!l) throw new Refuse("legNotFound"); if (m.status !== STATUS.ACTIVE && m.status !== STATUS.WINDDOWN) throw new Refuse("invalidStatus");
        if (i.data[1] === 2) { if (!probeWouldPass(m, p, l)) throw new Refuse("positionHealthy"); l.bankruptMark = 1; l.lastRefreshSlot = slot; } else if (!simSettleLeg(m, p, l, slot, false).ok) throw new Refuse("refresh: insufficientMargin");
        tidy(p); continue;
      }
      if (i.data[0] !== IX.Liquidate) throw new Refuse(`op ${i.data[0]} is not modelled`);
      const mode = (i.data.length > 1 ? i.data[1] : 0) as 0 | 1, q = i.data.length >= 10 ? i.data.readBigUInt64LE(2) : 0n, m = M(k[1]), p = P(k[2]), l = p.legs.find((x) => x.market === k[1]);
      if (!l || l.side === SIDE.FLAT) throw new Refuse("legNotFound");
      fresh(p, k[1], k); const side = l.side, r = simLiquidate(m, p, l, slot, { mode, reqQty: q, rules, marketOf: (x) => (k.includes(x) ? n.m.get(x) : null) }); if (!r.ok) throw new Refuse(`victim: ${r.err}`);
      if (mode === 1) {
        const t = P(k[7]); if (t.dex !== p.dex) throw new Refuse("dexMismatch"); if (t.owner !== k[8]) throw new Refuse("unauthorized"); fresh(t, k[1], k);
        const others = new Map(t.legs.filter((x) => x.market !== k[1]).map((x) => [x.market, M(x.market)])); const c = simTakeoverCredit(m, t, side, r.rawClose, slot, others); if (!c.ok) throw new Refuse(`takeover: ${c.err}`);
      }
      tidy(p); badDebt += r.settle.badDebt; closed += r.rawClose;
    }
    return { err: null, next: n, badDebt, closed };
  } catch (e) { if (!(e instanceof Refuse)) throw e; return { err: e.message, next: st, badDebt: 0n, closed: 0n }; }
}

// ---- chain: history + scheduled events + pending transactions
export interface TxRec { sig: string; raw: Buffer; liq: LiqIx | null; signedMs: number; sends: number; landAt: number | null; slot: number | null; err: string | null; badDebt: bigint; closed: bigint; lastValid: number; gen: number; leg: string | null }
export class Chain {
  st: State; readonly hist: State[] = []; readonly slot0: number; ops: { slot: number; seq: number; fn: (s: State, c: Chain) => void }[] = []; private seq = 0; txs = new Map<string, TxRec>(); onLand: (r: TxRec, before: State) => void = () => {};
  /** markets whose oracle is no longer pushed (their lastOracleSlot freezes) */ stale = new Set<string>();
  rules: CoreRules = "leg-v1";
  constructor(st: State) { this.st = st; this.slot0 = st.slot; this.hist.push(st); }
  op(slot: number, fn: (s: State, c: Chain) => void) { this.ops.push({ slot, seq: this.seq++, fn }); }
  private put(slot: number, s: State) { s.slot = slot; const h = this.hist[this.hist.length - 1]; if (h.slot === slot) this.hist[this.hist.length - 1] = s; else this.hist.push(s); this.st = s; }
  /** roll to `slot`: per slot first the scheduled events (price moves), then the transactions that land in it, in send order */
  to(slot: number) {
    for (;;) {
      const o = this.ops.reduce<Chain["ops"][number] | null>((a, x) => (x.slot <= slot && (!a || x.slot < a.slot || (x.slot === a.slot && x.seq < a.seq)) ? x : a), null);
      let t: TxRec | null = null; for (const x of this.txs.values()) if (x.slot === null && x.landAt !== null && x.landAt <= slot && (!t || x.landAt < t.landAt!)) t = x;
      if (!o && !t) break;
      if (o && (!t || o.slot <= t.landAt!)) { this.ops.splice(this.ops.indexOf(o), 1); const s = cloneSt(this.st); s.slot = Math.max(o.slot, this.st.slot); this.fresh(s); o.fn(s, this); this.put(s.slot, s); continue; }
      this.land(t!, Math.max(t!.landAt!, this.st.slot));
    }
  }
  private land(t: TxRec, at: number) { if (at > t.lastValid) { t.landAt = null; return; } const b = this.view(at), r = exec(b, Transaction.from(t.raw), this.rules); t.slot = at; t.err = r.err; t.badDebt = r.badDebt; t.closed = r.closed; if (!r.err) this.put(at, r.next); this.onLand(t, b); }
  private fresh(s: State) { for (const m of s.m.values()) if (!this.stale.has(m.key)) m.lastOracleSlot = BigInt(s.slot); }
  /** what a node whose bank is `slot` shows */
  view(slot: number): State { let r = this.hist[0]; for (let i = this.hist.length - 1; i >= 0; i--) if (this.hist[i].slot <= slot) { r = this.hist[i]; break; } const s: State = { slot, m: new Map([...r.m].map(([k, v]) => [k, cloneMkt(v)])), p: r.p }; this.fresh(s); return s; }
  /** a send that reaches a leader now: executes at once and is visible from the next slot on (the zero-delay network of the council harnesses) */
  landNext(t: TxRec, tip: number) { this.land(t, Math.max(tip, this.st.slot - 1) + 1); }
  /** rewrite every retained state (a scenario that wants a fact to have been true all along, as the r4 harness did) */
  patchAll(fn: (s: State) => void) { for (const s of new Set([...this.hist, this.st])) fn(s); }
}

// ---- builders
export function move(s: State, key: string, bps: bigint, flatK = false) { const m = s.m.get(key)!, d = (m.markPrice * bps) / 10_000n, np = m.markPrice + d; if (flatK) { const e = BigInt(10_000) * d; m.kLong += e; m.kShort -= e; } else { const k = projectOracleK(m, np); m.kLong = k.kLong; m.kShort = k.kShort; } m.markPrice = np; }
const OI = 1_000_000_000n;
export function mkMarket(i: number, o: Partial<MktState> = {}): MktState { return { ...cloneMkt(BTC0), oiLong: OI, oiShort: OI, rawBasisLong: OI, rawBasisShort: OI, activeLegs: 100n, buffer: 1_000_000_000n, ...(i ? { key: newKey(), marketId: BTC0.marketId + 1000n * BigInt(i) } : {}), ...o }; }
export const mkState = (ms: MktState[], slot = Number(BTC0.lastOracleSlot) + 5): State => ({ slot, m: new Map(ms.map((m) => [m.key, m])), p: new Map() });
export function flat(capital: bigint, owner = newKey()): PflState { return { key: newKey(), owner, dex: DEX, capital, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n, legs: [] }; }
export const taker = (capital = 2_000_000_000n) => flat(capital, payerKey);
export function openLeg(s: State, p: PflState, m: MktState, side: number, raw: bigint) { let idx = 0; while (p.legs.some((l) => l.index === idx)) idx++; const leg: LegState = { index: idx, side, market: m.key, marketId: m.marketId, rawBasis: raw, entryK: side === SIDE.LONG ? m.kLong : m.kShort, posPnl: 0n, cachedMm: 0n, cachedIm: 0n, lastRefreshSlot: BigInt(s.slot), lockedMm: 0n, bankruptMark: 0 }; p.legs.push(leg); simSyncLegMargins(m, p, leg, BigInt(s.slot)); return leg; }
const POL = { ...DEFAULT_LIQUIDATOR_POLICY, takeover: true, exclude: new Set<string>(), ownPortfolios: new Set<string>() };
/** the liquidation the policy wants for this portfolio alone: mode, or null when it is healthy */
export const wants = (p: PflState, m: ReadonlyMap<string, MktState>, slot: number) => planTick(evaluatePortfolio(p, m, BigInt(slot) + 1n), m, POL).liquidations[0] ?? null;
const solvent1 = (p: PflState, m: ReadonlyMap<string, MktState>, slot: number) => { const x = wants(p, m, slot); return !!x && x.decision.mode === 1 && x.eval.liq.settle.badDebt === 0n; };
/** the fixture's BTC leg on `m`, no free capital, its lock shrunk until it is solvent but under maintenance margin (`deeper` more 10 % steps) — the victims of the council harnesses r1..r4 */
export function fixtureVictim(m: MktState, side: number, deeper = 0): PflState {
  const src = PF0.find((p) => p.key.startsWith(side === SIDE.LONG ? "8ZrirQ" : "DY4Y7K"))!, leg = src.legs.find((l) => l.market === BTC0.key && l.side === side)!, key = newKey(), sl = Number(BTC0.lastOracleSlot) + 5, ref = new Map([[m.key, { ...cloneMkt(BTC0), key: m.key, marketId: m.marketId }]]);
  const mk = (lock: bigint): PflState => ({ ...clonePfl(src), key, capital: 0n, totalLockedMm: lock, totalMm: leg.cachedMm, totalIm: leg.cachedIm, legs: [{ ...leg, index: 0, market: m.key, marketId: m.marketId, lockedMm: lock }] });
  let lock = leg.lockedMm; while (!solvent1(mk(lock), ref, sl)) { lock = (lock * 9n) / 10n; if (lock < 1_000n) throw new Error("no at-risk solvent patch"); }
  for (let i = 0; i < deeper; i++) { const n = (lock * 9n) / 10n; if (!solvent1(mk(n), ref, sl)) break; lock = n; }
  return mk(lock);
}
/** open a leg and shave the margin until it is a solvent at-risk leg — the victims of the r5 attacker harness */
export function shavedVictim(s: State, m: MktState, side: number, raw: bigint): PflState {
  const p = flat(300_000_000_000n); openLeg(s, p, m, side, raw); const tot = p.totalMm;
  for (let pct = 100n; pct > 5n; pct -= 5n) { const q = clonePfl(p); q.capital = 0n; const lk = (q.totalLockedMm * pct) / 100n; q.totalLockedMm = lk; q.legs[0].lockedMm = lk; void tot; if (solvent1(q, s.m, s.slot)) return q; }
  throw new Error("no at risk");
}
export const two = (a: PflState, b: PflState): PflState => ({ ...clonePfl(a), capital: a.capital + b.capital, totalLockedMm: a.totalLockedMm + b.totalLockedMm, totalMm: a.totalMm + b.totalMm, totalIm: a.totalIm + b.totalIm, legs: [{ ...a.legs[0], index: 0 }, { ...b.legs[0], index: 1 }] });
export const MARKET_BYTES = MARKET_SIZE;
/** xorshift-style generator of the council harnesses */
export function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let x = Math.imul(s ^ (s >>> 15), 1 | s); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
