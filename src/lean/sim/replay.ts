/**
 * lean/sim/replay.ts — the council repros of keeper#571 rounds 1..5 as simulator scenarios, against the numbers the council published.
 * `node --import tsx/esm src/lean/sim/replay.ts [filter]` with LIQSIM_REVS=<dir holding one export per revision, named by its sha> prints the table; exit 1 on a mismatch.
 */
import * as path from "node:path"; import * as fs from "node:fs";
import { loadRev, World, type Net, type Rev } from "./world.js";
import { BTC0, SIDE, fixtureVictim, flat, mkMarket, mkState, move, newKey, openLeg, resetKeys, shavedVictim, taker, two, wants, type MktState, type PflState, type State } from "./chain.js";
import { deriveAdl } from "../vendor/percolator-cli/lean/core-math.js";
import { cloneMkt, clonePfl, planTakeoverSlice, simLiquidationBundle, simSettleLeg, simSyncLegMargins, simTakeoverCredit } from "../vendor/percolator-cli/lean/index.js";
const T = 2_000_000_000n, sl = (s: State) => BigInt(s.slot) + 1n, { LONG, SHORT } = SIDE;
export const need = (v: PflState, s: State) => planTakeoverSlice(v, 0, s.m, taker(100_000_000_000_000n), sl(s), { slice: true, safetyBps: 100n }).liqAfter.totalIm;
export const add = (s: State, ...p: PflState[]) => { for (const x of p) s.p.set(x.key, x); }, r1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);
/** the zero-latency tick world of rounds 1..4: a send executes at once; its status, a simulation and a preflight see it at once, a read from the next tick on */
/** those harnesses handed the keeper every portfolio on every read: no discovery delay */
const seeAll = { discoverMs: 0 };
/** r4/r5 emulated -32016 by a snapshot that returns null at once: the keeper's own 1.5 s wait for a node to catch up never ran */
const noWait = { behindWaitMs: 0 };
export const quick = (o: Net = {}): Net => ({ sockets: false, land: () => "next", ...o, lag: (m, ms, n) => (m === "status" ? -1 : o.lag?.(m, ms, n) || (m === "sim" || m === "pre" ? -1 : 0)) });
export const fixtureMarkets = (ps: PflState[] = []): [State, MktState, MktState] => { // r4 "chain": the fixture market twice, OI = what the victims hold + a ghost
  const a = cloneMkt(BTC0), b: MktState = { ...cloneMkt(BTC0), key: newKey(), marketId: BTC0.marketId + 1000n }, s = mkState([a, b], Number(BTC0.lastOracleSlot) + 6); void ps; return [s, a, b]; };
export const ghostOi = (s: State) => { for (const m of s.m.values()) { let L = 0n, S = 0n; for (const p of s.p.values()) for (const l of p.legs) if (l.market === m.key) { if (l.side === LONG) L += l.rawBasis; else S += l.rawBasis; } m.oiLong = m.oiShort = m.rawBasisLong = m.rawBasisShort = (L > S ? L : S) + 1_000_000n; } };
export type Out = Record<string, unknown>;
type Sc = (rev: Rev) => Promise<Out>;
export const S: Record<string, Sc> = {};

// ---- round 1
/** C2p: n deeper longs on BTC + one short on M2, a long and a short portfolio, both flat */
const c2p = (n: number): Sc => async (rev) => { const [s, a, b] = fixtureMarkets(), vs = Array.from({ length: n }, () => fixtureVictim(a, LONG, 6)), sv = fixtureVictim(b, SHORT), L = taker(), H = taker(); add(s, ...vs, sv, L, H);
  const w = await new World({ rev, st: s, takers: [L.key, H.key], sides: { [L.key]: "long", [H.key]: "short" }, net: quick(), keeper: seeAll }).run(120_000); return { shortServed: w.at(sv.key) !== null }; };
/** C3q: V0 is taken, then a victim with an unservable BTC long and a servable M2 short */
const c3q: Sc = async (rev) => { const [s, a, b] = fixtureMarkets(), v0 = fixtureVictim(a, LONG, 6), v = two(fixtureVictim(a, LONG, 6), fixtureVictim(b, SHORT)), L = taker(), H = taker(); add(s, v0, L, H);
  const w = new World({ rev, st: s, takers: [L.key, H.key], sides: { [L.key]: "long", [H.key]: "short" }, net: quick(), keeper: seeAll }); w.op(1200, (q) => add(q, v)); await w.run(120_000); return { legsTaken: w.served.filter((x) => x.victim === v.key).length, stillAtRisk: wants(w.c.st.p.get(v.key)!, w.c.st.m, w.tip()) !== null }; };
/** C9: what the starved short costs once the price has gone through its equity (no takeover portfolio) */
const c9 = (bps: bigint): Sc => async (rev) => { const [s, , b] = fixtureMarkets(), v = fixtureVictim(b, SHORT); add(s, v); const w = new World({ rev, st: s, takers: [], net: quick(), keeper: seeAll }); w.op(1200, (q) => { const m = q.m.get(b.key)!, d = (m.markPrice * bps) / 10_000n; m.markPrice += d; m.kShort -= (d * 10_000n * m.adlShort) / 1_000_000_000n; }); await w.run(20_000); const m = w.c.st.m.get(b.key)!; return { badDebt: w.badDebtBooked(), buffer: w.bufferPaid(), status: m.status, oiLong: Number(m.oiLong) }; };

// ---- round 2
/** B4 / CONV: the leg is taken, a fresh read shows it closed, the trader opens a new one of the same raw size that is at risk `gap` s after the takeover */
const reopen = (gap: number, side: number, m2 = false): Sc => async (rev) => { const [s, a, b] = fixtureMarkets(), v = fixtureVictim(a, LONG), n = fixtureVictim(m2 ? b : a, side), P = [taker(200_000_000_000n), taker(200_000_000_000n)]; n.legs[0].rawBasis = v.legs[0].rawBasis; add(s, v, ...P);
  const w = new World({ rev, st: s, takers: P.map((p) => p.key), net: quick(), keeper: seeAll }); w.op(gap * 1000, (q) => { const k = { ...clonePfl(n), key: v.key }; add(q, k); }); await w.run(130_000); const t = w.served[1]; return { waitS: t ? r1(w.c.txs.get(t.sig)!.signedMs / 1000 - gap) : null }; };
/** B1: first send of unknown fate (it lands), crash, restart from the journal; the first reads after it are still old */
const b1: Sc = async (rev) => { const [s, a] = fixtureMarkets(), v = fixtureVictim(a, LONG), P = [taker(), taker()]; add(s, v, ...P); let down = true;
  const w = new World({ rev, st: s, takers: P.map((p) => p.key), net: quick({ fail: (m) => (m === "status" && down ? "429 Too Many Requests" : null), lag: (m, ms) => (m === "read" || m === "sim" || m === "pre" || m === "gpa" ? Math.min(Math.floor(ms / 400), ms < 8_000 ? 1e6 : 0) : 0) }), keeper: seeAll });
  w.clk.at(w.clk.t0 + 7_000, () => { w.crash(); down = false; w.start(); }); await w.run(60_000); return { signatures: new Set(w.sent.filter((x) => x.victim === v.key).map((x) => x.sig)).size }; };

// ---- round 3
/** V1 / V5: one untagged portfolio takes a short, the slice then leaves it by someone else's action, a long falls at risk */
const v1 = (seen: boolean, tagged: boolean): Sc => async (rev) => { const [s, a] = fixtureMarkets(), sh = fixtureVictim(a, SHORT, 6), lv = fixtureVictim(a, LONG), A = taker(), B = taker(); add(s, sh, A, ...(tagged ? [B] : [])); const at = seen ? 6_000 : 4_000;
  const w = new World({ rev, st: s, takers: tagged ? [A.key, B.key] : [A.key], sides: tagged ? { [A.key]: "short", [B.key]: "long" } : {}, net: quick(), keeper: seeAll }); w.op(seen ? 3_200 : 1_200, (q) => { const p = q.p.get(A.key)!; p.legs = []; p.capital = T; p.totalLockedMm = p.totalMm = p.totalIm = 0n; }); w.op(at, (q) => add(q, lv)); await w.run(130_000); return { waitS: r1(w.sentAt(lv.key)! - at / 1000) }; };
/** C6: price up until the short is taken; the slice leaves by a third party's Liquidate or the owner's Trade; a long is opened with full margin; the price turns */
const relayParams = { imBps: 1000n, mmBps: 500n, maxMoveBps: 50n };
export const c6 = (perTick: bigint, how: "liquidate" | "trade"): Sc => async (rev) => {
  const s = mkState([mkMarket(0, { ...relayParams, buffer: 20_000_000n }), mkMarket(1)]), k = [...s.m.keys()][0], notl = (q: State, raw: bigint) => (raw * q.m.get(k)!.markPrice) / 1_000_000n, m = s.m.get(k)!, N = 19_000n;
  const A = taker((notl(s, N) * 1200n) / 10_000n), v = flat((notl(s, N) * 1001n) / 10_000n), L = flat(0n); openLeg(s, v, m, SHORT, N); add(s, A, v); let phase: "up" | "held" | "down" = "up", heldTicks = 0, gone = 0;
  const w = new World({ rev, st: s, takers: [A.key], net: quick(), served: [k], keeper: seeAll });
  for (let i = 1; i < 120; i++) { w.op(i * 2000, (q) => move(q, k, phase === "down" ? -perTick : perTick, true)); w.op(i * 2000 + 1200, (q) => {
    const p = q.p.get(A.key)!, l = p.legs.find((x) => x.side === SHORT); if (phase === "up") { if (l) { phase = "held"; } return; } if (phase !== "held" || !l) return; const mm = q.m.get(k)!; heldTicks++;
    if (how === "trade") { if (heldTicks !== 2) return; simSettleLeg(mm, p, l, BigInt(q.slot), true); l.side = SIDE.FLAT; l.rawBasis = 0n; simSyncLegMargins(mm, p, l, BigInt(q.slot)); p.legs = p.legs.filter((x) => x !== l || x.posPnl > 0n); }
    else { const b = simLiquidationBundle(p, l.index, q.m, sl(q), 1, 0n); if (!b.liq.ok) return; const mk = b.markets.get(k)!, th = flat(2_000_000_000n); if (!simTakeoverCredit(mk, th, SHORT, b.liq.rawClose, sl(q), new Map([[k, mk]])).ok) throw new Error("third party"); Object.assign(mm, mk); q.p.set(A.key, { ...b.portfolio, legs: b.portfolio.legs.filter((x) => x.side !== SIDE.FLAT || x.posPnl > 0n) }); }
    phase = "down"; gone = i * 2; L.capital = (notl(q, 5_000n) * 1001n) / 10_000n; openLeg(q, L, mm, LONG, 5_000n); add(q, L); }); }
  await w.run(200_000, (x) => x.at(L.key) !== null); const t = w.served.find((x) => x.victim === L.key)!, t0 = w.sentAt(v.key)!; return { goneS: gone - t0, longS: r1(w.sentAt(L.key)! - t0), mode: t.mode, buffer: w.bufferPaid() }; };
/** K3: every read is one tick old; how many signatures one leg costs */
const k3: Sc = async (rev) => { const [s, a] = fixtureMarkets(), v = fixtureVictim(a, LONG), P = [taker()]; add(s, v, ...P); ghostOi(s); const w = await new World({ rev, st: s, takers: P.map((p) => p.key), net: quick({ lag: (m) => (m === "read" || m === "sim" || m === "pre" || m === "gpa" ? 5 : 0) }), keeper: seeAll }).run(24_000); return { signatures: w.sent.filter((x) => x.victim === v.key).length }; };

// ---- round 4
/** N8 / N9: one takeover, then one read that is a tick old while B is at risk. `see` = where the stale plan meets the truth */
const n89 = (pool: "one tagged" | "two untagged", see: "sim" | "pre" | "land", bps: bigint, lagged = true): Sc => async (rev) => {
  const [s, a] = fixtureMarkets(), first = fixtureVictim(a, pool === "one tagged" ? LONG : SHORT), b = fixtureVictim(a, LONG), P = pool === "one tagged" ? [taker()] : [taker(), taker()]; add(s, first, ...P); ghostOi(s);
  const old = (m: string, ms: number) => (lagged && ms >= 2000 && ms < 3900 && (m === "read" || m === "gpa" || (m === "sim" && see !== "sim") || (m === "pre" && see === "land")) ? 5 : 0);
  const w = new World({ rev, st: s, takers: P.map((p) => p.key), sides: pool === "one tagged" ? { [P[0].key]: "long" } : {}, net: quick({ lag: old, floorOnReadsOnly: true }), keeper: { ...seeAll, ...noWait, sendBudgetMs: 60 } }); w.clk.at(w.clk.t0 + 1_000, () => w.c.patchAll((q) => add(q, clonePfl(b)))); if (bps) for (let t = 4; t < 180; t += 2) w.op(t * 1000, (q) => move(q, a.key, bps));
  await w.run(180_000, (x) => x.at(b.key) !== null); const t = w.served.find((x) => x.victim === b.key); return { waitS: t ? r1(w.sentAt(b.key)! - 2) : null, mode: t?.mode ?? null, buffer: w.bufferPaid() }; };
const imx = (s: State, raw: bigint, bps: bigint) => (raw * [...s.m.values()][0].markPrice * bps) / 10_000n / 1_000_000n;
/** reads (portfolios) frozen at the bank of the first takeover for `lag` more ticks */
const frozen = (lag: number) => { let w: World | null = null; return { bind: (x: World) => { w = x; }, lag: (m: string, ms: number) => { const f = w?.served[0]; if (m !== "read" || !f || !lag) return 0; const t1 = f.ms - 400; return ms > t1 + 100 && ms <= t1 + lag * 2000 + 1900 ? Math.floor(ms / 400) - Math.floor(t1 / 400) : 0; } }; };
/** E4: N longs on one market, the reads stay old for `lag` ticks after the first takeovers */
const e4 = (N: number, lag: number): Sc => async (rev) => { const s = mkState([mkMarket(0)]), m = [...s.m.values()][0], A = taker(8_000_000_000n), vs = Array.from({ length: N }, (_, i) => { const v = flat(imx(s, 19_000n, 256n + BigInt(i))); openLeg(s, v, m, LONG, 19_000n); return v; }); add(s, ...vs, A); move(s, m.key, -20n); const f = frozen(lag);
  const w = new World({ rev, st: s, takers: [A.key], net: quick({ lag: f.lag, floorOnReadsOnly: true }), keeper: noWait }); f.bind(w); await w.run(52_000, (x) => vs.every((v) => x.at(v.key) !== null)); const t = vs.map((v) => w.sentAt(v.key)).filter((x): x is number => x !== null); return { firstTick: t.filter((x) => x < 1).length, lastS: r1(Math.max(...t)), refused: w.cnt.simRefused + w.cnt.landRefused }; };
/** E5: E4 on the relay market's numbers, the price falls `speed` bps per tick. torn = the harness's reads (old portfolios, current markets) */
const e5 = (N: number, lag: number, speed = 125n): Sc => async (rev) => { const s = mkState([mkMarket(0, { ...relayParams, buffer: 2_000_000_000n })]), m = [...s.m.values()][0], A = taker(40_000_000_000n), vs = longs(s, m, N); add(s, ...vs, A); const f = frozen(lag);
  const w = new World({ rev, st: s, takers: [A.key], net: quick({ lag: f.lag, torn: true, floorOnReadsOnly: true }), keeper: noWait }); f.bind(w); for (let i = 1; i < 45; i++) w.op(i * 2000, (q) => move(q, m.key, -speed, true)); await w.run(90_000, (x) => vs.every((v) => !x.open(v.key))); return { buffer: w.bufferPaid(), mode0: w.served.filter((x) => x.mode === 0).length }; };
export const longs = (s: State, m: MktState, N: number) => Array.from({ length: N }, (_, i) => { const v = flat((((5_000n * m.markPrice) / 1_000_000n) * (1001n + BigInt(i % 4))) / 10_000n); openLeg(s, v, m, LONG, 5_000n); return v; });
/** N5 of round 4: 16 longs, every read `lag` ticks old, sends and simulations current, no latency */
const n5 = (lag: number): Sc => async (rev) => { const [s, a] = fixtureMarkets(), vs = Array.from({ length: 16 }, (_, i) => fixtureVictim(a, LONG, i % 5)), P = [taker(), taker()]; add(s, ...vs, ...P); ghostOi(s); const w = new World({ rev, st: s, takers: P.map((p) => p.key), sides: { [P[0].key]: "long", [P[1].key]: "long" }, net: quick({ floorOnReadsOnly: true, lag: (m) => (m === "read" || m === "gpa" ? lag * 5 : 0) }), keeper: noWait });
  await w.run(120_000, (x) => vs.every((v) => x.at(v.key) !== null)); const t = vs.map((v) => w.sentAt(v.key)); return { lastS: t.some((x) => x === null) ? null : r1(Math.max(...(t as number[]))) }; };
/** N1: 250 random price paths of 180 s on fresh reads (the r4 risk seat's generator, seed for seed) */
const n1: Sc = async (rev) => {
  const lcg = (seed: number) => { let s = seed; return (n: number) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; }; let buffer = 0, victims = 0, takers = 0, landed = 0, mode0 = 0;
  for (let z = 0; z < Number(process.env.N1 ?? 250); z++) { const r = lcg(77_000 + z * 6151), [s, a, b] = fixtureMarkets(); const pad = (v: PflState, pct: number) => { v.capital += (v.totalLockedMm * BigInt(pct)) / 100n; return v; };
    const vs = Array.from({ length: 2 + r(9) }, () => { const f = r(6), v = f < 2 ? fixtureVictim(a, LONG, r(6)) : f === 2 ? fixtureVictim(a, SHORT, r(4)) : f === 3 ? fixtureVictim(b, LONG, r(6)) : f === 4 ? fixtureVictim(b, SHORT, r(4)) : two(fixtureVictim(a, LONG, r(6)), fixtureVictim(b, SHORT, r(4))); return pad(v, r(2) ? r(120) : 0); });
    const tk = Array.from({ length: 1 + r(4) }, () => taker(BigInt(2 + r(12)) * 20_000_000n)), sides: Record<string, "long" | "short"> = {}; if (r(2) === 0) tk.forEach((p, i) => { sides[p.key] = i % 2 ? "short" : "long"; }); add(s, ...vs, ...tk); ghostOi(s);
    if (r(3) === 0) { const h = BigInt(70 + r(30)), m = s.m.get(a.key)!; m.oiLong = (m.rawBasisLong * h) / 100n; m.oiShort = (m.rawBasisShort * h) / 100n; m.adlLong = deriveAdl(m.oiLong, m.rawBasisLong); m.adlShort = deriveAdl(m.oiShort, m.rawBasisShort); }
    const path = r(3), dir = r(2) ? 1n : -1n, amp = 6 + r(20), w = new World({ rev, st: s, takers: tk.map((p) => p.key), sides, net: quick(), journal: false });
    for (let i = 1; i < 80; i++) { const g = path === 0 ? dir : path === 1 ? (i < 30 ? dir : -dir) : r(2) ? 1n : -1n, x = g * BigInt(r(amp)), y = -g * BigInt(r(amp)); w.op(i * 2000, (q) => { move(q, a.key, x); move(q, b.key, y); }); }
    await w.run(179_000); if (process.env.N1LOG) console.log(JSON.stringify({ z, bad: w.badDebtBooked() + w.badDebtLeft(false) + w.badDebtLeft(true), buf: w.bufferPaid(), served: w.served.map((x) => `${x.ms / 1000 - 0.4}:m${x.mode}:${x.closed}`).join(" "), cnt: w.cnt.refusedWhy, maxDur: Math.max(...w.ticks.map((t) => t.dur)) })); buffer += w.bufferPaid(); landed += w.served.length; mode0 += w.served.filter((x) => x.mode === 0).length; victims += w.badDebtBooked() + w.badDebtLeft(false); takers += w.badDebtLeft(true); }
  return { buffer: Math.round(buffer * 100) / 100, totalBadDebt: Math.round((victims + takers) * 100) / 100, landed, mode0 }; };

// ---- round 5
const wire: Net["latency"] = (m) => (m === "blockhash" || m === "height" || m === "acct" ? 0 : 20);
/** S5: N longs, N flat portfolios with room for 1.5 of them each, a send lands `land` slots later, nodes current */
const s5 = (N: number, land: number, bps: bigint): Sc => async (rev) => { const s = mkState([mkMarket(0, { buffer: 1_000_000_000_000n })]), m = [...s.m.values()][0], vs = Array.from({ length: N }, () => shavedVictim(s, m, LONG, 100_000_000n)), n = need(vs[0], s), P = vs.map(() => taker((n * 150n) / 100n)); add(s, ...vs, ...P);
  const w = new World({ rev, st: s, takers: P.map((p) => p.key), net: { sockets: false, latency: wire, land: () => land } }); if (bps) for (let t = 2; t < 60; t += 2) w.op(t * 1000, (q) => move(q, m.key, -bps, true)); await w.run(75_000); return { lastS: r1(Math.max(...vs.map((v) => w.at(v.key) ?? 999))), refused: w.cnt.landRefused, buffer: w.bufferPaid() }; };
/** S6: every node 3.2 s behind; OLD falls at risk at `at` s, NEW is opened at risk at 10 s; does a skipped tick eat the discovery read? */
const s6 = (at: number, snapshot: "active" | "full"): Sc => async (rev) => { const s = mkState([mkMarket(0)]), m = [...s.m.values()][0], o = shavedVictim(s, m, LONG, 100_000_000n), nv = shavedVictim(s, m, LONG, 100_000_000n), P = taker(5_000_000_000_000n), h = clonePfl(o); h.capital += 200_000_000_000n; add(s, h, P);
  const w = new World({ rev, st: s, takers: [P.key], keeper: { snapshot }, net: { sockets: false, latency: wire, land: () => 2, lag: (q) => (q === "status" || q === "blockhash" || q === "height" ? 0 : 8) } }); w.op(at * 1000, (q) => add(q, clonePfl(o))); w.op(10_000, (q) => add(q, clonePfl(nv))); await w.run(75_000); return { oldS: w.at(o.key), newS: w.at(nv.key) }; };
/** S8: one long; reads current, the node that simulates and preflights `lag` slots behind */
const s8 = (lag: number): Sc => async (rev) => { const s = mkState([mkMarket(0)]), v = shavedVictim(s, [...s.m.values()][0], LONG, 100_000_000n), P = taker(5_000_000_000_000n); add(s, v, P); const w = await new World({ rev, st: s, takers: [P.key], net: { sockets: false, latency: wire, land: () => 2, lag: (m) => (m === "sim" || m === "pre" ? lag : 0) } }).run(120_000); const t = w.at(v.key); return { servedS: t, silent: t === null && w.health.every((h) => h.code === 0) }; };
const lat40: Net["latency"] = (m) => (m === "acct" || m === "gpa" ? 0 : 40);
export const relayish = (o: Partial<MktState> = {}) => { const s = mkState([mkMarket(0, { imBps: 1000n, mmBps: 500n, buffer: 2_000_000_000n, ...o })]); return [s, [...s.m.values()][0]] as const; };
/** N5 on the real path: 16 longs at risk, the price stands still, every read / simulation / preflight node `lagMs` behind and honouring minContextSlot */
const n5real = (lagMs: number, flaw = false): Sc => async (rev) => { const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 16); add(s, ...vs, P); move(s, m.key, -650n, true); const L = lagMs / 400; const w = await new World({ rev, st: s, takers: [P.key], net: { sockets: false, latency: lat40, clip: true, land: () => "next", floorOnReadsOnly: flaw, lag: (q) => (q === "read" || q === "sim" || q === "pre" || q === "gpa" ? L : 0) } }).run(200_000, (x) => vs.every((v) => x.at(v.key) !== null));
  const last = Math.max(...vs.map((v) => w.sentAt(v.key) ?? 999)); return { lastS: r1(last), alarmTicks: w.health.filter((h) => h.reasons.some((r) => /no node has reached/.test(r))).length }; };
/** simulation nodes behind the read nodes for 90 s while the price falls 20 bps / 2 s */
const simlag = (lagMs: number): Sc => async (rev) => { const [s, m] = relayish(), P = taker(40_000_000_000n), v = longs(s, m, 1)[0]; add(s, v, P); move(s, m.key, -470n, true); const w = new World({ rev, st: s, takers: [P.key], net: { sockets: false, latency: lat40, clip: true, land: () => "next", lag: (q, ms) => ((q === "sim" || q === "pre") && ms < 90_000 ? lagMs / 400 : 0) } }); for (let t = 2; t < 140; t += 2) w.op(t * 1000, (q) => move(q, m.key, -20n, true));
  await w.run(140_000, (x) => x.at(v.key) !== null); return { afterS: r1(w.sentAt(v.key)! - 8), mode: w.served[0].mode, buffer: w.bufferPaid() }; };
/** F: the first attempt for one of two victims is refused once at a stage */
const refusedOnce = (stage: "sim" | "pre" | "land"): Sc => async (rev) => { const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 2); add(s, ...vs, P); move(s, m.key, -650n, true); let n = 0; const w = await new World({ rev, st: s, takers: [P.key], net: { sockets: false, latency: lat40, clip: true, land: () => "next", refuse: (g, t) => g === stage && t.victim === vs[0].key && n++ === 0 } }).run(200_000, (x) => vs.every((v) => x.at(v.key) !== null)); return { victimS: r1(w.sentAt(vs[0].key)), otherS: r1(w.sentAt(vs[1].key)) }; };
/** E5 on the real path: the price falls 125 bps / 2 s, every node `lagMs` behind all the time ("steady") */
const cost = (N: number, lagMs: number): Sc => async (rev) => { const [s, m] = relayish({ maxMoveBps: 50n }), P = taker(40_000_000_000n), vs = longs(s, m, N); add(s, ...vs, P); const w = new World({ rev, st: s, takers: [P.key], net: { sockets: false, latency: () => 0, clip: true, land: () => "next", lag: (q) => (q === "read" || q === "sim" || q === "pre" || q === "gpa" ? lagMs / 400 : 0) } }); for (let t = 2; t < 300; t += 2) w.op(t * 1000, (q) => { if (q.m.get(m.key)!.markPrice > 1_000n) move(q, m.key, -125n, true); });
  await w.run(300_000, (x) => vs.every((v) => !x.open(v.key))); return { buffer: w.bufferPaid(), mode0: w.served.filter((x) => x.mode === 0).length }; };
/** U: the short's transaction is swallowed, its fate unknown; it lands just before the preflight of the next leg (a long) */
const unknown = (bps: bigint): Sc => async (rev) => { const [s, a] = fixtureMarkets(), sh = fixtureVictim(a, SHORT), b = fixtureVictim(a, LONG), P = [taker(), taker()]; add(s, sh, ...P); ghostOi(s); let down = true, w: World;
  const net = quick({ fail: (m, ms) => (m === "status" && down && ms < 3000 ? "429 Too Many Requests" : null), land: (t) => (t.liq?.victim === sh.key ? null : "next"), onSend: (t) => { if (t.liq?.victim !== b.key || !down) return; down = false; const x = [...w.c.txs.values()].find((y) => y.liq?.victim === sh.key)!; if (x.slot === null) w.c.landNext(x, w.tip() - 1); } });
  w = new World({ rev, st: s, takers: P.map((p) => p.key), net, keeper: { sendBudgetMs: 60, ...seeAll } }); w.op(1_200, (q) => add(q, b)); if (bps) for (let t = 4; t < 180; t += 2) w.op(t * 1000, (q) => move(q, a.key, bps)); await w.run(180_000, (x) => x.at(b.key) !== null); return { waitS: r1(w.sentAt(b.key)! - 2), mode: w.served.find((x) => x.victim === b.key)!.mode, buffer: w.bufferPaid() }; };

// ---- the published numbers
export interface Row { id: string; round: string; sc: Sc; want: Record<string, Out>; tol?: Record<string, number>; src: string; note?: string; /** revisions whose number cannot be reproduced, and why */ cannot?: Record<string, string> }
const [B, R1, R2, R3, R4, R5] = ["245b4f4", "959fa81", "5bbf8f1", "44b03a6", "30333f5", "8ecacdb5"];
const all = (o: Out, ...k: string[]) => Object.fromEntries(k.map((x) => [x, o]));
export const ROWS: Row[] = [
  { id: "C2p n=5 short behind 5 unservable longs", round: "r1", src: "risk C2p", sc: c2p(5), want: { ...all({ shortServed: true }, B, R3, R4, R5), [R1]: { shortServed: false } } },
  { id: "C2p n=6", round: "r1", src: "risk C2p", sc: c2p(6), want: { [B]: { shortServed: false }, [R1]: { shortServed: false }, ...all({ shortServed: true }, R3, R4, R5) } },
  { id: "C3q two legs of one victim", round: "r1", src: "risk C3q", sc: c3q, want: { [B]: { legsTaken: 2 }, [R1]: { legsTaken: 0 } }, cannot: { [B]: "the harness removed the taken leg by hand and left the other one under margin; on the program the first takeover frees the margin and the second leg is healthy (stillAtRisk false)" } },
  ...([[300n, 2.23875, 0, 13030], [500n, 8.20875, 0, 13030], [800n, 17.16375, 0, 13030], [1200n, 20, 1, 19000]] as const).map(([b, x, st, oi]): Row => ({ id: `C9 starved short at +${b} bps`, round: "r1", src: "risk C9", sc: c9(b), want: { [B]: { buffer: x, status: st, oiLong: oi, badDebt: b === 1200n ? 29.10375 : x } } })),
  { id: "B4 same leg reopened, at risk +10 s", round: "r2", src: "conv, attacker B4", sc: reopen(10, LONG), want: { ...all({ waitS: 0 }, B, R3, R4, R5), [R2]: { waitS: 50 } } },
  { id: "CONV opposite side +10 s", round: "r2", src: "zz-conv", sc: reopen(10, SHORT), want: { ...all({ waitS: 0 }, B, R3, R4, R5), [R2]: { waitS: 50 } } },
  { id: "CONV other market +10 s", round: "r2", src: "zz-conv", sc: reopen(10, LONG, true), want: { ...all({ waitS: 0 }, B, R3, R4, R5), [R2]: { waitS: 50 } } },
  { id: "B1 restart, late settle, old read: signatures", round: "r2/r3", src: "attacker B1", sc: b1, want: { [B]: { signatures: 2 }, [R3]: { signatures: 2 }, [R4]: { signatures: 2 }, [R5]: { signatures: 1 } } },
  { id: "V1 slice gone, long at risk (one untagged)", round: "r3", src: "zz-veto V1", sc: v1(true, false), want: { ...all({ waitS: 0 }, B, R4, R5), [R3]: { waitS: 54 } } },
  { id: "V5 same, no read showed the slice", round: "r3", src: "zz-veto V5", sc: v1(false, false), want: { ...all({ waitS: 0 }, B, R4, R5), [R3]: { waitS: 56 } } },
  { id: "V4 both sides tagged", round: "r3", src: "zz-veto V4", sc: v1(true, true), want: all({ waitS: 0 }, B, R3, R4, R5) },
  { id: "C6 full speed, third party", round: "r3", src: "c6-{head,base}", sc: c6(125n, "liquidate"), want: { ...all({ goneS: 10, longS: 20, mode: 1, buffer: 0 }, B, R4, R5), [R3]: { goneS: 10, longS: 28, mode: 0, buffer: 1.939129 } } },
  { id: "C6 full speed, owner's trade", round: "r3", src: "c6-{head,base}", sc: c6(125n, "trade"), want: { ...all({ goneS: 4, longS: 14, mode: 1, buffer: 0 }, B, R4, R5), [R3]: { goneS: 4, longS: 22, mode: 0, buffer: 1.868192 } } },
  { id: "C6 half speed, third party", round: "r3", src: "c6-{head,base}", sc: c6(62n, "liquidate"), want: { [B]: { goneS: 20, longS: 38, mode: 1, buffer: 0 }, [R3]: { goneS: 20, longS: 54, mode: 0, buffer: 0.064484 } } },
  { id: "C6 half speed, owner's trade", round: "r3", src: "c6-{head,base}", sc: c6(62n, "trade"), want: { [B]: { goneS: 4, longS: 22, mode: 1, buffer: 0 }, [R3]: { goneS: 4, longS: 38, mode: 0, buffer: 0.061373 } } },
  { id: "K3 every read one tick old: signatures", round: "r3/r5", src: "risk K3", sc: k3, want: { [R3]: { signatures: 1 }, [R4]: { signatures: 2 }, [R5]: { signatures: 1 } } },
  { id: "N9 old read, simulation refuses", round: "r4", src: "n8-n9-rerun", sc: n89("two untagged", "sim", 0n), want: { [B]: { waitS: 2 }, [R3]: { waitS: 0 }, [R4]: { waitS: 2 }, [R5]: { waitS: 2 } } },
  { id: "N9 lands and fails", round: "r4", src: "n8-n9-rerun", sc: n89("two untagged", "land", 0n), want: { [B]: { waitS: 16 }, [R3]: { waitS: 0 }, [R4]: { waitS: 16 }, [R5]: { waitS: 2 } } },
  { id: "N9/N8b preflight refuses", round: "r4", src: "n8-n9-rerun", sc: n89("two untagged", "pre", 0n), want: { [B]: { waitS: 64, mode: 1 }, [R3]: { waitS: 0 }, [R4]: { waitS: 64, mode: 1 }, [R5]: { waitS: 2 } } },
  { id: "N8b -10 bps/tick", round: "r4", src: "n-{base,r3,head}", sc: n89("two untagged", "pre", -10n), want: { ...all({ waitS: 64, mode: 0, buffer: 8.558478 }, B, R4), [R3]: { waitS: 0, mode: 1, buffer: 0 }, [R5]: { waitS: 2, buffer: 0 } } },
  { id: "N8b -20 bps/tick", round: "r4", src: "n-{base,r3,head}", sc: n89("two untagged", "pre", -20n), want: { ...all({ waitS: 64, mode: 0, buffer: 20 }, B, R4), [R3]: { waitS: 0, mode: 1, buffer: 0 }, [R5]: { waitS: 2, buffer: 0 } } },
  { id: "N8a one tagged, -10 bps/tick", round: "r4", src: "n-{base,r3,head}", sc: n89("one tagged", "pre", -10n), want: { ...all({ waitS: 46, mode: 0, buffer: 0.236324 }, B, R4), [R3]: { waitS: 0, buffer: 0 }, [R5]: { waitS: 2, buffer: 0 } } },
  { id: "N8a one tagged, -20 bps/tick", round: "r4", src: "n-{base,r3,head}", sc: n89("one tagged", "pre", -20n), want: { ...all({ waitS: 24, mode: 0, buffer: 1.175865 }, B, R4), [R3]: { waitS: 0, buffer: 0 }, [R5]: { waitS: 2, buffer: 0 } } },
  { id: "E4 N=8 lag 1 tick", round: "r4", src: "e4-e5-rerun", sc: e4(8, 1), want: { [R3]: { firstTick: 4, lastS: 2, refused: 0 }, [R4]: { firstTick: 4, lastS: 4, refused: 4 }, [R5]: { firstTick: 4, lastS: 4, refused: 0 } } },
  { id: "E4 N=8 lag 3 ticks", round: "r4", src: "e4-e5-rerun", sc: e4(8, 3), want: { [R3]: { lastS: 2 }, [R4]: { lastS: 8, refused: 12 }, [R5]: { lastS: 8, refused: 0 } } },
  { id: "E4 N=8 lag 5 ticks", round: "r4", src: "e4-e5-rerun", sc: e4(8, 5), want: { [R3]: { lastS: 2 }, [R4]: { lastS: 8 }, [R5]: { lastS: 12, refused: 0 } } },
  ...([[0, 83.558752, 0, 0, 0], [1, 73.557414, 0, 6.636037, 6.636037], [2, 63.556077, 0, 24.534122, 24.534122], [3, 53.554743, 0, 53.554727, 53.554727]] as const).map(([l, b, c, d, e]): Row => ({ id: `E5 N=16 lag ${l} ticks, 125 bps/tick`, round: "r4/r5", src: "e1b-e3-e4-e5-*, council-adapted-E5-all", sc: e5(16, l), tol: { buffer: 0.0001 }, want: { [B]: { buffer: b }, [R3]: { buffer: c }, [R4]: { buffer: d }, [R5]: { buffer: e } } })),
  { id: "E5 N=24 lag 0", round: "r4/r5", src: "council-adapted-E5-all", sc: e5(24, 0), tol: { buffer: 0.0001 }, want: { [B]: { buffer: 190.040361 }, ...all({ buffer: 24.484117 }, R3, R4, R5) } },
  { id: "E5 N=24 lag 3 ticks", round: "r4/r5", src: "CONTEXT.md table", sc: e5(24, 3), tol: { buffer: 0.006 }, want: { [B]: { buffer: 144.014104 }, [R3]: { buffer: 24.484117 }, [R4]: { buffer: 118.64 }, [R5]: { buffer: 144.01 } } },
  ...([[0, null, 6, 6, 6], [1, null, 6, 12, 12], [2, null, 6, 18, 18], [4, null, 6, 24, 30]] as const).map(([l, b, c, d, e]): Row => ({ id: `N5 16 legs, reads ${l * 2} s old, sims current`, round: "r4/r5", src: "n-*, council-adapted-N-cmp", sc: n5(l), want: { [B]: { lastS: b }, [R3]: { lastS: c }, [R4]: { lastS: d }, [R5]: { lastS: e } } })),
  { id: "N1 250 random paths, fresh reads", round: "r4", src: "n-{base,r3,head}", sc: n1, tol: { buffer: 0.01, totalBadDebt: 0.01 }, want: { [B]: { buffer: 43.41, totalBadDebt: 205.99, landed: 987, mode0: 156 }, ...all({ buffer: 21.96, totalBadDebt: 228.03, landed: 1252, mode0: 83 }, R3, R4) } },
  { id: "S5 2 legs, landing 0.8 s", round: "r5", src: "s5-*", sc: s5(2, 2, 0n), tol: { lastS: 0.4 }, want: all({ lastS: 1.6, refused: 0 }, B, R4, R5) },
  { id: "S5 2 legs, landing 3.6 s", round: "r5", src: "s5-*", sc: s5(2, 9, 0n), tol: { lastS: 0.4 }, want: { ...all({ lastS: 6.8, refused: 0 }, B, R4), [R5]: { lastS: 26, refused: 1 } } },
  { id: "S5 2 legs, 3.6 s, -30 bps/2 s", round: "r5", src: "s5-*", sc: s5(2, 9, 30n), tol: { lastS: 0.4 }, want: { ...all({ lastS: 6.8, refused: 0, buffer: 0 }, B, R4), [R5]: { lastS: 26, refused: 1, buffer: 72778.3215 } } },
  { id: "S5 4 legs, 3.6 s, -30 bps/2 s", round: "r5", src: "s5-*", sc: s5(4, 9, 30n), tol: { lastS: 0.4, buffer: 30000 }, want: { ...all({ lastS: 12.8, refused: 0, buffer: 0 }, B, R4), [R5]: { lastS: 34, refused: 2, buffer: 202999.1643 } }, note: "one leg is served one price step earlier than in the council's real-time run" },
  { id: "S5 8 legs, 3.6 s", round: "r5", src: "s5-*", sc: s5(8, 9, 0n), tol: { lastS: 0.8 }, want: { [B]: { lastS: 26, refused: 0 }, [R4]: { lastS: 25.6, refused: 0 }, [R5]: { lastS: 61.2, refused: 5 } } },
  { id: "S6 active, OLD at 25 s", round: "r5", src: "s6-*", sc: s6(25, "active"), tol: { oldS: 0.4, newS: 2 }, want: { [R4]: { oldS: 30.8, newS: 48 }, [R5]: { oldS: 30.8, newS: 62.8 } } },
  { id: "S6 full, OLD at 25 s", round: "r5", src: "s6-*", sc: s6(25, "full"), tol: { oldS: 0.4, newS: 2 }, want: { [R4]: { oldS: 30.8, newS: 48 }, [R5]: { oldS: 30.8, newS: 34.8 } } },
  { id: "S8 sim node 1.6 s behind", round: "r5", src: "s8-*", sc: s8(4), tol: { servedS: 0.4 }, want: { ...all({ servedS: 0.8 }, B, R4), [R5]: { servedS: 2.4 } } },
  { id: "S8 sim node 2.0 s behind", round: "r5", src: "s8-*", sc: s8(5), tol: { servedS: 0.4 }, want: { ...all({ servedS: 0.8 }, B, R4), [R5]: { servedS: null, silent: true } } },
  ...([[0, 10.8, 10.8, 10.8], [400, 11.5, 11.5, 14.5], [800, 25.7, 25.7, 21.7], [1200, 26.8, 26.8, 28.9], [2000, 26.3, 41.2, 38.6], [4000, 26.3, 53.2, 70.7], [8000, 30.8, 53.0, 143.1]] as const).map(([l, a, b, c]): Row => ({ id: `N5 real path, 16 legs, all nodes ${l / 1000} s behind`, round: "r5", src: "static-steady-*", sc: n5real(l), tol: { lastS: 0.15 }, want: { [R3]: { lastS: a }, [R4]: { lastS: b }, [R5]: { lastS: c, ...(l === 2000 ? { alarmTicks: 0 } : {}) } } })),
  ...([[1200, 1.2, 1, 0], [1600, 82.2, 0, 7.250518], [4000, 82.2, 0, 7.250518]] as const).map(([l, t, md, b]): Row => ({ id: `sim nodes ${l / 1000} s behind for 90 s, -20 bps/2 s`, round: "r5", src: "simlag-*", sc: simlag(l), tol: { afterS: 0.25 }, want: { [R4]: { afterS: l === 4000 ? 6.2 : 2.2, mode: 1, buffer: 0 }, [R5]: { afterS: t, mode: md, buffer: b } } })),
  { id: "F refused once at simulation", round: "r5", src: "cases-*", sc: refusedOnce("sim"), tol: { victimS: 0.15, otherS: 0.15 }, want: all({ victimS: 2.2, otherS: 0.3 }, R4, R5) },
  { id: "F refused once at preflight", round: "r5", src: "cases-*", sc: refusedOnce("pre"), tol: { victimS: 0.15, otherS: 0.15 }, want: { [R4]: { victimS: 64, otherS: 64.2 }, [R5]: { victimS: 64.2, otherS: 3.6 } } },
  { id: "F landed and failed once", round: "r5", src: "cases-*", sc: refusedOnce("land"), tol: { victimS: 0.15, otherS: 0.15 }, want: { [R4]: { victimS: 15.9, otherS: 14 }, [R5]: { victimS: 16.6, otherS: 3.6 } } },
  ...([[0, 3.318016, 3.318016, 3.318016], [800, 69.086518, 69.086518, 172.057223], [2000, 166.582117, 166.582117, 360.486067], [8000, 568.406913, 568.406913, 1263.986084]] as const).map(([l, a, b, c]): Row => ({ id: `cost, 16 legs, 125 bps/2 s, all nodes ${l / 1000} s behind`, round: "r5", src: "cost-steady-lat0-*", sc: cost(16, l), tol: { buffer: 0.0001 }, want: { [R3]: { buffer: a }, [R4]: { buffer: b }, [R5]: { buffer: c } } })),
  ...([[0n, 1, 0], [-10n, 0, 8.558478], [-20n, 0, 20]] as const).map(([b, md, x]): Row => ({ id: `U unknown fate, lands before the next preflight, ${b} bps/tick`, round: "r5", src: "zz-u-*", sc: unknown(b), want: { [R4]: { waitS: 0, mode: 1, buffer: 0 }, [R5]: { waitS: 64, mode: md, buffer: x } } })),
];

export async function replay(dir: string, filter = ""): Promise<{ row: Row; rev: string; got: Out; bad: string[] }[]> {
  const out: { row: Row; rev: string; got: Out; bad: string[] }[] = [];
  for (const row of ROWS) if ((row.id + row.round).includes(filter)) for (const [rev, want] of Object.entries(row.want)) {
    resetKeys(); let got: Out; try { got = await row.sc(await loadRev(rev, path.join(dir, rev))); } catch (e) { got = { error: String((e as Error).stack).slice(0, 400) }; }
    const bad = Object.entries(want).filter(([k, v]) => { const g = got[k]; return typeof v === "number" && typeof g === "number" ? Math.abs(v - g) > (row.tol?.[k] ?? 0) + 1e-9 : v !== g; }).map(([k]) => k); out.push({ row, rev, got, bad });
  }
  return out;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]).endsWith("replay.ts")) {
  if (!process.env.LIQSIM_REVS) { console.error("set LIQSIM_REVS"); process.exit(2); }
  const res = await replay(process.env.LIQSIM_REVS, process.argv[2] ?? ""); const js = (o: unknown) => JSON.stringify(o);
  for (const r of res) console.log(`${r.bad.length && r.row.cannot?.[r.rev] ? "CANNOT  " : r.bad.length ? "MISMATCH" : "ok      "} ${r.row.round.padEnd(5)} ${r.rev.padEnd(8)} ${r.row.id} | council ${js(r.row.want[r.rev])} | simulator ${js(r.got)}`);
  const n = res.filter((r) => r.bad.length).length, b = res.filter((r) => r.bad.length && !r.row.cannot?.[r.rev]).length; for (const r of res) if (r.bad.length && r.row.cannot?.[r.rev]) console.log(`not reproducible: ${r.row.id} on ${r.rev}: ${r.row.cannot[r.rev]}`);
  console.log(`${res.length} rows, ${res.length - n} reproduced, ${n - b} not reproducible (explained), ${b} mismatches`); process.exit(b ? 1 : 0);
}
