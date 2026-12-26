/**
 * The whole feed against nodes that fail, in made-up time: `listen` wires it as the service does, only the nodes are made up. A pool's price says of which slot it is (1e6 + slot), so each order
 * can be checked against the true end of the slot whose price it got: rule 1, never one that was over when the order came.
 */
import { tickAccounts, shapeOf } from "./pushfeed/sources/depth.ts";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { listen, OrdersFeed, type Dex, type FeedMarket } from "./orders-feed.ts";
import { loadPolicy, type PoolLeg } from "./pushfeed/policy.ts";
import { DEXES } from "./pushfeed/sources/pool.ts";
import { expandUserPolicy, SOL_USD_LEG } from "./pushfeed/user-policy.ts";

export const BEGIN = 1_000_000, FAULT = BEGIN + 40_000, FIRST = 1_000;
let keys = 0, T = BEGIN, q: { t: number; f: () => void; dead?: boolean }[] = [];
globalThis.setTimeout = ((f: () => void, ms = 0) => { const x = { t: T + ms, f }; q.push(x); return x; }) as never; globalThis.clearTimeout = ((x?: { dead?: boolean }) => { if (x) x.dead = true; }) as never;
const after = (ms: number) => new Promise<void>((ok) => { setTimeout(ok, ms); }), key = () => { const seed = Buffer.alloc(32); seed.writeUInt32LE(++keys); return Keypair.fromSeed(seed).publicKey.toBase58(); };
const random = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

interface NodeOf { /** there and back, ms */ rtt?: number; /** from the end of a slot until it can answer with it */ ready?: number; /** how its answers fail at a time */ mode?: (t: number) => "ok" | "hangs" | "refuses" | "stands"; /** its state is this old */ behind?: (t: number) => number; /** the slot that it names, for the true one */ names?: (s: number, t: number) => number; /** its websocket is up */ ws?: (t: number) => boolean; /** the news on it is this late at least */ late?: number }
interface Scene { nodes: NodeOf[]; markets?: number; /** every third one has two pools */ mixed?: boolean; secs?: number; seed?: number; ms?: number; /** stands still for so long at FAULT */ halt?: number; /** orders a second */ perSec?: number; /** for the first of the markets only */ on?: number; /** so long after a slot began */ snipe?: number; open?: boolean; rate?: number; /** first round */ roundFrom?: number; /** tick spacing of pool number i (0 = none) */ spacing?: (i: number) => number; /** liquidity of pool i and its steps */ liq?: (i: number, t: number) => { L: bigint; ticks: [number, bigint][] }; seen?: (t: number, x: { m: string; at: number; px: string; capUsd: string }, over: number) => void; dup?: number; /** node i names this slot on its websocket */ wsNames?: (i: number, s: number, t: number) => number; orderIf?: (t: number) => boolean; pxOf?: (i: number, t: number) => number; msAt?: (t: number) => number }
export const up = () => true, down = (t: number) => t < FAULT;
export async function play(o: Scene) {
  T = BEGIN; q = []; keys = 0; const r = random((o.seed ?? 1) * 7919), secs = o.secs ?? 100, ms = o.ms ?? 216, begins: number[] = []; for (let t = BEGIN - 30_000, i = 0, pace = 1, halted = false; t < BEGIN + secs * 1_000 + 5_000; i++) { if (i % 4 === 0) pace = 0.85 + r() * 0.3; begins.push(t); t += (o.msAt?.(t) ?? ms) * pace * (0.95 + r() * 0.1); if (o.halt && !halted && t >= FAULT) { halted = true; t += o.halt; } }
  const runs = (t: number) => { let a = 0, b = begins.length; while (b - a > 1) { const c = (a + b) >> 1; if (begins[c]! <= t) a = c; else b = c; } return FIRST + a; };
  const end = (s: number) => begins[s - FIRST + 1]!, ready = (n: NodeOf, i: number, s: number) => (n.ready ?? 60) + ((s * 37 + i * 11) % 100), newest = (n: NodeOf, i: number, t: number) => { let s = runs(t); while (end(s) + ready(n, i, s) > t) s--; return s; };
  // the pools: one step of an Orca pool with 1,000,000,000 of each token, whose tick arrays hold nothing more
  const num = new Map<string, number>(), arrays = new Map<string, { p: string; start: number; every: number }>(); const pools = new Map<string, { l: PoolLeg; a: string; b: string }>(), vaults = new Map<string, string>(), add = (l: PoolLeg) => { if (pools.has(l.pool)) return; const x = { l, a: key(), b: key() }; pools.set(l.pool, x); num.set(l.pool, num.size - 0); vaults.set(x.a, l.baseMint); vaults.set(x.b, l.quoteMint); };
  const account = (k: string, slot: number) => {
    const p = pools.get(k), of = (data: Buffer, owner: string) => ({ data, owner: new PublicKey(owner), lamports: 1, executable: false, rentEpoch: 0 });
    if (p) { const d = Buffer.alloc(653), at = (s: string, o: number) => new PublicKey(s).toBuffer().copy(d, o); Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); const x = BigInt(Math.round(Math.sqrt(k === SOL_USD_LEG.pool ? 1 : (1 + slot * 1e-6) * (o.pxOf?.(num.get(k)!, slotTime(slot)) ?? 1)) * 2 ** 52)) << 12n; const no = num.get(k)!, ev = k === SOL_USD_LEG.pool ? 0 : (o.spacing?.(no) ?? 0), lq = k === SOL_USD_LEG.pool ? undefined : o.liq?.(no, slotTime(slot)); d.writeBigUInt64LE(lq?.L ?? 10n ** 15n, 49); d.writeBigUInt64LE(x & ((1n << 64n) - 1n), 65); d.writeBigUInt64LE(x >> 64n, 73); at(p.l.baseMint, 101); at(p.a, 133); at(p.l.quoteMint, 181); at(p.b, 213); d.writeUInt16LE(ev, 41); d.writeInt32LE(Math.floor(Math.log(Number(x) ** 2 / 2 ** 128) / Math.log(1.0001)), 81); if (ev && !known.has(k)) { known.add(k); const sh = shapeOf("orca-whirlpool", d)!; tickAccounts("orca-whirlpool", k, sh).forEach((a, i) => { const at0 = Math.round((2 * Math.log(sh.root)) / Math.log(1.0001)); arrays.set(a, { p: k, start: (Math.floor((at0 - 2232) / (ev * 88)) + i) * ev * 88, every: ev }); }); } return of(d, DEXES["orca-whirlpool"].program); }
    const ar = arrays.get(k); if (ar) { const lq = o.liq?.(num.get(ar.p)!, slotTime(slot)); const d = Buffer.alloc(9988); Buffer.from([69, 97, 189, 190, 110, 7, 66, 187]).copy(d); d.writeInt32LE(ar.start, 8); for (const [tk, net] of lq?.ticks ?? []) { const q = (tk - ar.start) / ar.every; if (q >= 0 && q < 88 && Number.isInteger(q)) { const y = 12 + 113 * q; d[y] = 1; const u = BigInt.asUintN(128, net); d.writeBigUInt64LE(u & ((1n << 64n) - 1n), y + 1); d.writeBigUInt64LE(u >> 64n, y + 9); } } stepReads.n++; return of(d, DEXES["orca-whirlpool"].program); }
    const m = vaults.get(k); if (!m) return null; const d = Buffer.alloc(165); new PublicKey(m).toBuffer().copy(d); d.writeBigUInt64LE(10n ** 15n, 64); return of(d, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  };
  const slotTime = (s: number) => end(s), known = new Set<string>(), stepReads = { n: 0 };
  const calls = o.nodes.map(() => [] as number[]), logs: string[] = [], shreds: ((s: number) => void)[] = [];
  const dexes = o.nodes.map((n, i): Dex => ({
    onSlotUpdate: (f) => { shreds[i] = (s) => f({ slot: s, type: "firstShredReceived" }); }, onSlotChange: () => {},
    getMultipleAccountsInfoAndContext: async (ks) => {
      calls[i]!.push(T); const mode = n.mode?.(T) ?? "ok"; if (mode === "hangs") return new Promise<never>(() => {}); const way = () => after(((n.rtt ?? 60) / 2) * (0.8 + r() * 0.6)); await way(); if (mode === "refuses") { await way(); throw new Error("429 Too Many Requests"); }
      const s = newest(n, i, mode === "stands" ? FAULT : T - (n.behind?.(T) ?? 0)), slot = n.names?.(s, T) ?? s, value = ks.map((k) => account(k.toBase58(), s)); await way(); return { context: { slot }, value };
    },
  }));
  const markets = Array.from({ length: o.markets ?? 10 }, (_, i): FeedMarket => { const p = (o.mixed && i % 3 === 0 ? ["SOL", "USDC"] : ["SOL"]).map((m) => ["wp", key(), m]); const { policy } = loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: key(), m: key(), s: "TOK", d: 6, u: -6, p, t: "thin", g: [] } as never), "t"); for (const s of policy.sources) if (s.kind === "pool") { add(s); if ((s as { quote?: PoolLeg }).quote) add((s as { quote?: PoolLeg }).quote!); } return { id: `m${i}`, policy, capUsd: 10n ** 10n }; });
  const waiting: { m: string; t: number }[] = [], last = new Map<string, number>(), waits: number[] = []; let old = 0, none = 0, lateNone = 0, gap = 0, orders = 0;
  const heard = listen(dexes, { now: () => T, log: (s) => logs.push(s), rate: o.rate ?? 3.2, burst: 8 });
  const feed = new OrdersFeed({ ...heard, now: () => T, log: (s) => logs.push(s), send: (x) => {
    const over = end(Number(x.px) - 1_000_000); if (T > BEGIN + 15_000) gap = Math.max(gap, T - (last.get(x.m) ?? BEGIN)); last.set(x.m, T); o.seen?.(T, x, over);
    for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i]!.m === x.m && x.at > waiting[i]!.t) { const w = waiting.splice(i, 1)[0]!; waits.push(T - w.t); if (over < w.t) old++; }
  } }); feed.set(markets);
  const news: { t: number; i: number; s: number }[] = o.nodes.flatMap((n, i) => begins.map((t, k) => ({ t: t + (n.late ?? 30) + r() * 50, i, s: FIRST + k }))).sort((a, b) => a.t - b.t); let k = news.findIndex((x) => x.t >= BEGIN - 5_000), next = BEGIN + 15_000, round = 0, sniped = 0;
  const send = (i: number) => { orders++; waiting.push({ m: `m${i}`, t: T }); feed.order(`m${i}`); };
  while (T < BEGIN + secs * 1_000) {
    T += 5; for (; news[k]!.t <= T; k++) { const { i, s } = news[k]!; if ((o.nodes[i]!.ws ?? up)(T)) { const q = o.wsNames?.(i, s, T) ?? s; for (let z = 0; z < (o.dup ?? 1); z++) shreds[i]?.(q); } }
    const due = q.filter((x) => x.t <= T); if (due.length) { q = q.filter((x) => x.t > T && !x.dead); due.sort((a, b) => a.t - b.t).forEach((x) => { if (!x.dead) x.f(); }); await new Promise<void>((ok) => setImmediate(ok)); }
    if (T >= round && T >= (o.roundFrom ?? 0)) { round = T + 20; if (o.open) for (const m of markets) feed.hot(m.id); void feed.round(); }
    if (T >= next) { if (o.snipe !== undefined) { const s = runs(T); if (s % 8 === 0 && s !== sniped && T >= begins[s - FIRST]! + o.snipe) { sniped = s; send(Math.floor(r() * markets.length)); } } else for (; o.perSec !== 0 && T >= next; next += -Math.log(1 - r()) * (1_000 / (o.perSec ?? 2))) if (!o.orderIf || o.orderIf(T)) send(Math.floor(r() * (o.on ?? markets.length))); }
    for (let i = waiting.length - 1; i >= 0; i--) if (T - waiting[i]!.t > 2_500) { if (waiting[i]!.t > FAULT + 10_000) lateNone++; waiting.splice(i, 1); none++; }
  }
  for (const m of markets) gap = Math.max(gap, T - (last.get(m.id) ?? BEGIN)); const most = Math.max(...calls.map((c) => { let n = 0; for (let i = 0, j = 0; i < c.length; i++) { while (c[i]! - c[j]! >= 10_000) j++; n = Math.max(n, i - j + 1); } return n; }));
  return { orders, /** got a price of a slot that was over when they came */ old, /** no price in 2.5 s */ none, /** of those that came 10 s after the fault or later */ lateNone, /** longest without a price for one market */ gap, wait: waits.sort((a, b) => a - b)[waits.length >> 1] ?? Infinity, most, stepReads: stepReads.n, calls, logs, feed, markets };
}
type Played = Awaited<ReturnType<typeof play>>;
export const show = (x: Played) => JSON.stringify({ orders: x.orders, old: x.old, none: x.none, lateNone: x.lateNone, gap: x.gap, wait: x.wait, most: x.most, stepReads: x.stepReads, calls: x.calls.map((c) => c.length) });
const fine = (x: Played, what: string, gap = 8_000) => { assert.equal(x.old, 0, `${what}: a price from before the order ${show(x)}`); assert.ok(x.none <= x.orders * 0.03 && x.lateNone <= 1, `${what}: orders without a price ${show(x)}`); assert.ok(x.gap <= gap, `${what}: a market without a price ${show(x)}`); };
export const second: NodeOf = { rtt: 120, ready: 100, late: 60 };
