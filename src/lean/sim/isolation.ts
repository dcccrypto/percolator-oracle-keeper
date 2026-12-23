/**
 * lean/sim/isolation.ts — the invariant of ROOTCAUSE (docs/lean-user-markets.md): a leg that can be liquidated is signed within a time that depends only on the other legs of its own service that can be.
 * A market that is closed, stale, refused, left alone, or whose sends hang costs the others nothing, and nothing on a user market reaches the relay keeper at all.
 *
 * Random worlds of relay and user markets on one chain; the keepers are the real ones: loadLeanConfig + LeanKeeper of a revision decide how many processes there are, what each serves and with which options.
 *   LIQSIM_REVS=<dir with one checkout per revision> N=60 node --import tsx/esm src/lean/sim/isolation.ts [rev ...]    prints what each revision breaks (exit 0: this is a report; the test is isolation.test.ts)
 */
import * as path from "node:path"; import { pathToFileURL } from "node:url";
import { World, type Net, type Rev } from "./world.js";
import { DEX, PROG, SIDE, mkMarket, mkState, openLeg, flat, resetKeys, rng, shavedVictim, taker, wants, type MktState, type PflState, type State } from "./chain.js";
import { clonePfl } from "../vendor/percolator-cli/lean/index.js";
import { laneOf } from "../keepalive-fetch.js";

export type Kind = "quiet" | "left" | "bankrupt" | "closed" | "stale" | "hung";
const KINDS: Kind[] = ["quiet", "left", "bankrupt", "closed", "stale", "hung"];
export interface Keepers { name: string; LeanKeeper: any; loadLeanConfig: any; txDefaults: Rev["txDefaults"]; laneOf?: Rev["laneOf"] }
export async function keepersOf(name: string, dir: string): Promise<Keepers> {
  const u = (f: string) => import(pathToFileURL(path.join(dir, "src/lean", f)).href); const [k, c, t, a] = await Promise.all([u("keeper.ts"), u("config.ts"), u("tx.ts"), u("keepalive-fetch.ts")]);
  return { name, LeanKeeper: k.LeanKeeper, loadLeanConfig: c.loadLeanConfig, txDefaults: t.txDefaults, laneOf: a.laneOf };
}

/** a leg whose loss is far beyond its margin: mode 0, no takeover portfolio needed */
export function bankruptVictim(s: State, m: MktState, side: number, raw: bigint): PflState {
  const p = flat(300_000_000_000n); openLeg(s, p, m, side, raw); p.capital = 0n;
  for (let x = 1n; x < 1n << 70n; x *= 2n) { const q = clonePfl(p); q.legs[0].entryK = side === SIDE.LONG ? m.kLong + x : m.kShort + x; const w = wants(q, s.m, s.slot); if (w && w.decision.mode === 0 && w.eval.liq.settle.badDebt > 0n) return q; }
  throw new Error("no bankrupt leg");
}

export interface Scenario { seed: number; st: State; relay: string[]; user: { key: string; kind: Kind }[]; takers: string[]; ops: { ms: number; fn: (s: State) => void }[]; stale: string[]; hungVictims: Set<string>; both: Set<string>; relayGone: string | null }
/** `users` = false: the same world without a single user market or leg on one (the relay part is byte-identical). `mixed` = some traders hold a relay and a user leg in one portfolio */
export function scenario(seed: number, users: boolean, o: { mixed?: boolean; kinds?: Kind[]; relayGone?: boolean } = {}): Scenario {
  resetKeys(); const R = rng(seed), U = rng(seed ^ 0x5eed), int = (f: () => number, a: number, b: number) => a + Math.floor(f() * (b - a + 1)), side = (f: () => number) => (f() < 0.5 ? SIDE.LONG : SIDE.SHORT);
  const nR = int(R, 1, 3), rm = Array.from({ length: nR }, (_, i) => mkMarket(i)), s = mkState(rm), T = [taker(4_000_000_000_000n), taker(4_000_000_000_000n)]; for (const t of T) s.p.set(t.key, t);
  const ops: Scenario["ops"] = [], stale: string[] = [], hungVictims = new Set<string>(), both = new Set<string>(), user: Scenario["user"] = [];
  const mine = Array.from({ length: int(R, 1, 6) }, () => { const m = rm[int(R, 0, nR - 1)]; return { m, v: R() < 0.7 ? shavedVictim(s, m, side(R), 1_000_000n) : bankruptVictim(s, m, side(R), 1_000_000n), ms: 400 * int(R, 0, 75) }; });
  // a relay market of our own that somebody closes (nobody is in it)
  const gone = o.relayGone ? mkMarket(9) : null; if (gone) { s.m.set(gone.key, gone); ops.push({ ms: 2_000, fn: (q) => { q.m.delete(gone.key); } }); }
  if (users) {
    const n = int(U, 1, 8); for (let i = 0; i < n; i++) {
      const m = mkMarket(20 + i), kind = (o.kinds ?? KINDS)[int(U, 0, (o.kinds ?? KINDS).length - 1)], k = int(U, 1, kind === "left" ? 12 : 8); s.m.set(m.key, m); user.push({ key: m.key, kind });
      if (kind === "closed") { const at = 400 * int(U, 0, 50); ops.push({ ms: at, fn: (q) => { if (![...q.p.values()].some((p) => p.legs.some((l) => l.market === m.key))) q.m.delete(m.key); } }); continue; }
      if (kind === "stale") stale.push(m.key);
      if (kind === "quiet") continue;
      for (let j = 0; j < k; j++) { const v = kind === "left" ? shavedVictim(s, m, side(U), 1_000_000n) : bankruptVictim(s, m, side(U), 1_000_000n + BigInt(int(U, 0, 1_000_000)));
        if (kind === "hung") hungVictims.add(v.key); const at = 400 * int(U, 0, 60); ops.push({ ms: at, fn: (q) => { q.p.set(v.key, clonePfl(v)); } }); }
      // the same trader on both sides of the fence: a healthy or left user leg next to the relay leg
      if (o.mixed && kind === "left" && mine[i]) { const x = mine[i], own = shavedVictim(s, m, side(U), 1_000_000n); x.v = { ...x.v, capital: x.v.capital + own.capital, totalLockedMm: x.v.totalLockedMm + own.totalLockedMm, totalMm: x.v.totalMm + own.totalMm, totalIm: x.v.totalIm + own.totalIm, legs: [{ ...x.v.legs[0], index: 0 }, { ...own.legs[0], index: 1 }] }; both.add(x.v.key); }
    }
  }
  for (const x of mine) ops.push({ ms: x.ms, fn: (q) => { q.p.set(x.v.key, clonePfl(x.v)); } });
  return { seed, st: s, relay: [...rm.map((m) => m.key), ...(gone ? [gone.key] : [])], user, takers: T.map((t) => t.key), ops, stale, hungVictims, both, relayGone: gone?.key ?? null };
}

/** the network of one process: the same sequence of delays, lags and lost answers in every run of a seed */
function net(seed: number, hung: ReadonlySet<string>): Net {
  const lag = rng(seed * 7 + 1), late = rng(seed * 7 + 2), slow = [40, 150, 400][seed % 3], old = seed % 4;
  return { lag: () => Math.floor(lag() * (old + 1)), latency: (m, t) => (m === "pre" && t?.liq && hung.has(t.liq.victim) ? 1e9 : late() < 0.02 && (m === "sim" || m === "pre") ? 1e9 : slow), land: () => 2, strictBlockhash: true };
}

export interface Sent { ms: number; victim: string; market: string; mode: number; to: string | null }
export interface Out { processes: string[]; /** what the process that serves the relay markets signed */ relaySent: Sent[]; /** its reads: how many, and how many accounts in all */ relayCalls: Record<string, number>; relayErrors: number;
  /** leg -> how long it stayed at risk although it could be liquidated, longest run, ms */ relayWait: Map<string, number>; /** without the legs whose own sends hang */ userWait: Map<string, number>; worlds: World[] }
const CFG = { LEAN_CLUSTER: "local", LEAN_PRICE_SOURCE: "pyth", LEAN_DISCOVER_MS: "5000", LEAN_DISCOVERY: "legs" };
/** how a revision runs these markets: one config per keeper process that liquidates. A revision that refuses the mixed config gets one process per kind */
export function processes(K: Keepers, x: Scenario): { kind: string; cfg: any }[] {
  const base = { name: "sim", percolator: PROG, dex: DEX, markets: { X: { market: x.relay[0] } } }, key = () => "11111111111111111111111111111111";
  const feedRelay = { program: key(), markets: x.relay.map((m, i) => ({ name: `r${i}`, symbol: `R${i}`, cfg: key(), market: m })) }, userMarkets = { program: key(), pushfeed: key(), set: key(), markets: x.user.map((m, i) => ({ name: `u${i}`, cfg: key(), market: m.key, feed: key() })) };
  const env = { ...CFG, LIQ_PORTFOLIOS: x.takers.join(",") }, relay = () => ({ kind: "relay", cfg: K.loadLeanConfig({ ...base, feedRelay }, { ...env, LEAN_ROLE: "relay" }) });
  if (!x.user.length) return [relay()];
  try { return [{ kind: "relay+user", cfg: K.loadLeanConfig({ ...base, feedRelay, userMarkets }, { ...env, LEAN_ROLE: "relay" }) }]; } catch { return [relay(), { kind: "user", cfg: K.loadLeanConfig({ ...base, userMarkets }, { ...env, LEAN_ROLE: "user" }) }]; }
}
export async function simulate(K: Keepers, x: Scenario, ms = 75_000): Promise<Out> {
  const relayKeys = new Set(x.relay), ps = processes(K, x), worlds: World[] = [];
  for (const { cfg, kind } of ps) {
    // the liquidator exactly as the keeper process wires it
    const rev: Rev = { name: "head", txDefaults: K.txDefaults, laneOf: K.laneOf ?? laneOf, LeanLiquidator: class { constructor(o: any) { return new K.LeanKeeper({ cfg, conn: o.conn, payer: o.payer, live: true, env: {}, log: o.log, now: o.now, ...(o.inflightFile ? { inflightFile: o.inflightFile } : {}) }).liquidator; } } };
    const w: World = new World({ rev, st: x.st, on: worlds[0], takers: kind === "user" ? [] : x.takers, net: net(x.seed, kind === "relay" ? new Set() : x.hungVictims), sampleMs: 400, filters: true });
    worlds.push(w);
  }
  const main = worlds[0]; for (const o of x.ops) main.op(o.ms, o.fn); for (const k of x.stale) main.c.stale.add(k);
  main.clk.at(main.clk.t, () => { for (const w of worlds.slice(1)) { w.start(); w.watch(); } });
  await main.run(ms); for (const w of worlds.slice(1)) w.end();
  const wait = (w: World, on: (m: string) => boolean) => new Map([...w.doneWaits, ...w.waits.values()].filter((y) => on(y.key.split(":")[1])).map((y) => [y.key, y.maxRunMs]));
  const U = worlds[worlds.length - 1];
  return { processes: ps.map((p) => p.kind), relaySent: main.sent.filter((y) => relayKeys.has(y.market)).map(({ ms: at, victim, market, mode, to }) => ({ ms: at, victim, market, mode, to })), relayCalls: { ...main.cnt.calls }, relayErrors: main.l.stats.tickErrors,
    relayWait: wait(main, (m) => relayKeys.has(m)), userWait: new Map([...(x.user.length ? wait(U, (m) => !relayKeys.has(m)) : [])].filter(([k]) => !x.hungVictims.has(k.split(":")[0]))), worlds };
}
export const secs = (m: ReadonlyMap<string, number>) => Math.max(0, ...m.values()) / 1000;

if (process.argv[1]?.endsWith("isolation.ts")) {
  const revs = process.argv.slice(2), root = process.env.LIQSIM_REVS ?? "", N = Number(process.env.N ?? 40);
  for (const r of revs.length ? revs : ["head"]) {
    const K = await keepersOf(r, r === "head" ? path.join(import.meta.dirname, "../../..") : path.join(root, r)); let slower = 0, worst = 0, base = 0, user = 0, errs = 0, differ = 0, never = 0;
    for (let i = 1; i <= N; i++) {
      const a = await simulate(K, scenario(i, false)), b = await simulate(K, scenario(i, true)); const wa = secs(a.relayWait), wb = secs(b.relayWait); base = Math.max(base, wa); worst = Math.max(worst, wb); user = Math.max(user, secs(b.userWait)); errs += b.relayErrors;
      if (wb > wa + 1) slower++; if (wb > 30) never++; if (JSON.stringify(a.relaySent) !== JSON.stringify(b.relaySent)) differ++;
    }
    console.log(`${r}: ${N} worlds; relay legs wait at most ${base}s without user markets, ${worst}s with them; slower in ${slower} worlds, over 30 s in ${never}, different sends in ${differ}, failed ticks ${errs}; user legs wait at most ${user}s`);
  }
}
