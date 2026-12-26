/**
 * The whole feed against nodes that fail, in made-up time: `listen` wires it as the service does, only the nodes are made up. A pool's price says of which slot it is (1e6 + slot), so each order
 * can be checked against the true end of the slot whose price it got: rule 1, never one that was over when the order came.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { listen, Nodes, OrdersFeed, type Dex, type FeedMarket, Slots, type Tick } from "./orders-feed.ts";
import { loadPolicy, type PoolLeg } from "./pushfeed/policy.ts";
import { shapeOf, tickAccounts } from "./pushfeed/sources/depth.ts";
import { DEXES, legKey, type PoolReader, Unread } from "./pushfeed/sources/pool.ts";
import { expandUserPolicy, SOL_USD_LEG } from "./pushfeed/user-policy.ts";

const BEGIN = 1_000_000, FAULT = BEGIN + 40_000, FIRST = 1_000;
let keys = 0, T = BEGIN, q: { t: number; f: () => void; dead?: boolean }[] = [];
globalThis.setTimeout = ((f: () => void, ms = 0) => { const x = { t: T + ms, f }; q.push(x); return x; }) as never; globalThis.clearTimeout = ((x?: { dead?: boolean }) => { if (x) x.dead = true; }) as never;
const after = (ms: number) => new Promise<void>((ok) => { setTimeout(ok, ms); }), key = () => { const seed = Buffer.alloc(32); seed.writeUInt32LE(++keys); return Keypair.fromSeed(seed).publicKey.toBase58(); };
const random = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

interface NodeOf { /** there and back, ms */ rtt?: number; /** from the end of a slot until it can answer with it */ ready?: number; /** how its answers fail at a time */ mode?: (t: number) => "ok" | "hangs" | "refuses" | "stands"; /** its state is this old */ behind?: (t: number) => number; /** the slot that it names, for the true one */ names?: (s: number, t: number) => number; /** its websocket is up */ ws?: (t: number) => boolean; /** the news on it is this late at least */ late?: number; /** and from some time on so much more */ wsLate?: (t: number) => number; /** never read, only heard */ ear?: boolean }
interface Scene { nodes: NodeOf[]; markets?: number; /** every third one has two pools */ mixed?: boolean; secs?: number; seed?: number; ms?: number; /** stands still for so long at FAULT */ halt?: number; /** orders a second */ perSec?: number; /** for the first of the markets only */ on?: number; /** so long after a slot began */ snipe?: number; open?: boolean; rate?: number; /** first round */ roundFrom?: number; /** tick spacing of pool number i (0 = none) */ spacing?: (i: number) => number; /** liquidity of pool i and its steps */ liq?: (i: number, t: number) => { L: bigint; ticks: [number, bigint][] }; seen?: (t: number, x: { m: string; at: number; px: string; capUsd: string }, over: number) => void; /** of node i, ms */ clock?: (i: number) => number; dup?: number; /** node i names this slot on its websocket, or these at once */ wsNames?: (i: number, s: number, t: number) => number | number[]; orderIf?: (t: number) => boolean; pxOf?: (i: number, t: number) => number; msAt?: (t: number) => number }
const up = () => true, down = (t: number) => t < FAULT;
async function play(o: Scene) {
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
    onSlotUpdate: (f) => { shreds[i] = (s) => f({ slot: s, type: "firstShredReceived", timestamp: T - (o.clock?.(i) ?? 0) }); }, onSlotChange: () => {},
    getMultipleAccountsInfoAndContext: async (ks) => {
      calls[i]!.push(T); const mode = n.mode?.(T) ?? "ok"; if (mode === "hangs") return new Promise<never>(() => {}); const way = () => after(((n.rtt ?? 60) / 2) * (0.8 + r() * 0.6)); await way(); if (mode === "refuses") { await way(); throw new Error("429 Too Many Requests"); }
      const s = newest(n, i, mode === "stands" ? FAULT : T - (n.behind?.(T) ?? 0)), slot = n.names?.(s, T) ?? s, value = ks.map((k) => account(k.toBase58(), s)); await way(); return { context: { slot }, value };
    },
  }));
  const markets = Array.from({ length: o.markets ?? 10 }, (_, i): FeedMarket => { const p = (o.mixed && i % 3 === 0 ? ["SOL", "USDC"] : ["SOL"]).map((m) => ["wp", key(), m]); const { policy } = loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: key(), m: key(), s: "TOK", d: 6, u: -6, p, t: "thin", g: [] } as never), "t"); for (const s of policy.sources) if (s.kind === "pool") { add(s); if ((s as { quote?: PoolLeg }).quote) add((s as { quote?: PoolLeg }).quote!); } return { id: `m${i}`, policy, capUsd: 10n ** 10n }; });
  const waiting: { m: string; t: number }[] = [], unserved: number[] = [], unservedOf: number[] = [], last = new Map<string, number>(), waits: number[] = []; let old = 0, none = 0, lateNone = 0, gap = 0, orders = 0;
  const heard = listen(dexes.filter((_, i) => !o.nodes[i]!.ear), { ears: dexes.filter((_, i) => o.nodes[i]!.ear),  now: () => T, log: (s) => logs.push(s), rate: o.rate ?? 3.2, burst: 8 });
  const feed = new OrdersFeed({ ...heard, now: () => T, log: (s) => logs.push(s), send: (x) => {
    const over = end(Number(x.px) - 1_000_000); if (T > BEGIN + 15_000) gap = Math.max(gap, T - (last.get(x.m) ?? BEGIN)); last.set(x.m, T); o.seen?.(T, x, over);
    for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i]!.m === x.m && x.at > waiting[i]!.t) { const w = waiting.splice(i, 1)[0]!; waits.push(T - w.t); if (over < w.t) old++; }
  } }); feed.set(markets);
  const news: { t: number; i: number; s: number }[] = o.nodes.flatMap((n, i) => begins.map((t, k) => ({ t: t + (n.late ?? 30) + (n.wsLate?.(t) ?? 0) + r() * 50, i, s: FIRST + k }))).sort((a, b) => a.t - b.t); let k = news.findIndex((x) => x.t >= BEGIN - 5_000), next = BEGIN + 15_000, round = 0, sniped = 0;
  const send = (i: number) => { orders++; waiting.push({ m: `m${i}`, t: T }); feed.order(`m${i}`); };
  while (T < BEGIN + secs * 1_000) {
    T += 5; for (; news[k]!.t <= T; k++) { const { i, s } = news[k]!; if ((o.nodes[i]!.ws ?? up)(T)) { for (const q of [o.wsNames?.(i, s, T) ?? s].flat()) for (let z = 0; z < (o.dup ?? 1); z++) shreds[i]?.(q); } }
    const due = q.filter((x) => x.t <= T); if (due.length) { q = q.filter((x) => x.t > T && !x.dead); due.sort((a, b) => a.t - b.t).forEach((x) => { if (!x.dead) x.f(); }); await new Promise<void>((ok) => setImmediate(ok)); }
    if (T >= round && T >= (o.roundFrom ?? 0)) { round = T + 20; if (o.open) for (const m of markets) feed.hot(m.id); void feed.round(); }
    if (T >= next) { if (o.snipe !== undefined) { const s = runs(T); if (s % 8 === 0 && s !== sniped && T >= begins[s - FIRST]! + o.snipe) { sniped = s; send(Math.floor(r() * markets.length)); } } else for (; o.perSec !== 0 && T >= next; next += -Math.log(1 - r()) * (1_000 / (o.perSec ?? 2))) if (!o.orderIf || o.orderIf(T)) send(Math.floor(r() * (o.on ?? markets.length))); }
    for (let i = waiting.length - 1; i >= 0; i--) if (T - waiting[i]!.t > 2_500) { if (waiting[i]!.t > FAULT + 10_000) lateNone++; const w = waiting.splice(i, 1)[0]!; unserved.push(w.t); unservedOf.push(Number(w.m.slice(1))); none++; }
  }
  for (const m of markets) gap = Math.max(gap, T - (last.get(m.id) ?? BEGIN)); const most = Math.max(...calls.map((c) => { let n = 0; for (let i = 0, j = 0; i < c.length; i++) { while (c[i]! - c[j]! >= 10_000) j++; n = Math.max(n, i - j + 1); } return n; }));
  return { unserved, unservedOf, orders, /** got a price of a slot that was over when they came */ old, /** no price in 2.5 s */ none, /** of those that came 10 s after the fault or later */ lateNone, /** longest without a price for one market */ gap, wait: waits.sort((a, b) => a - b)[waits.length >> 1] ?? Infinity, most, stepReads: stepReads.n, calls, logs, feed, markets };
}
type Played = Awaited<ReturnType<typeof play>>;
const show = (x: Played) => JSON.stringify({ orders: x.orders, old: x.old, none: x.none, lateNone: x.lateNone, gap: x.gap, wait: x.wait, most: x.most, calls: x.calls.map((c) => c.length) });
const fine = (x: Played, what: string, gap = 8_000) => { assert.equal(x.old, 0, `${what}: a price from before the order ${show(x)}`); assert.ok(x.none <= x.orders * 0.03 && x.lateNone <= 1, `${what}: orders without a price ${show(x)}`); assert.ok(x.gap <= gap, `${what}: a market without a price ${show(x)}`); };
const second: NodeOf = { rtt: 120, ready: 100, late: 60 };

/* ---- round 2 of the review (26 Dec 2026): a pool and its steps out of one answer; and what two nodes say is the slot ---- */
const DEEP = 20_000_000_000n, ONE = (l: bigint): [number, bigint][] => [[0, l], [64, -l]];
/** m0's pool holds $20,000 a side everywhere; `on`: and as much once more in the one step of its price, for $64 */
const visitor = (on: (t: number) => boolean) => (i: number, t: number) => (i ? { L: 10n ** 13n, ticks: [] } : { L: DEEP + (on(t) ? DEEP : 0n), ticks: on(t) ? ONE(DEEP) : [] });
test("somebody takes a narrow position out of a deep pool, once or all the time: the market has its prices, and its room does not fall", async () => {
  for (const [on, perSec] of [[(t: number) => t < FAULT, 0], [(t: number) => t < FAULT, 1], [(t: number) => t < FAULT, 3], [(t: number) => t > FAULT && (t - FAULT) % 4_000 < 2_000, 0], [(t: number) => t > FAULT && (t - FAULT) % 864 < 432, 1]] as [(t: number) => boolean, number][]) {
    let least = Infinity, prev = BEGIN + 15_000, gap = 0; const x = await play({ secs: 90, nodes: [{ rtt: 60 }, second], perSec, on: 1, open: true, spacing: () => 64, liq: visitor(on), seen: (t, y) => { if (y.m !== "m0" || t < BEGIN + 15_000) return; gap = Math.max(gap, t - prev); prev = t; least = Math.min(least, Number(y.capUsd) / 1e6); } });
    assert.ok(gap < 3_000 && T - prev < 3_000, `no price for ${Math.max(gap, T - prev)} ms ${show(x)}`); assert.ok(least >= 4_000, `room $${least}`); fine(x, `${perSec} a second`);
  }
});
test("a large pool from which a narrow position was taken still counts: the small one beside it, pushed 10 % up, sets no price", async () => {
  for (const perSec of [0, 1, 3]) for (const moved of [false, true]) { let wrong = 0, prices = 0; await play({ secs: 80, mixed: true, nodes: [{ rtt: 60 }, second], perSec, on: 1, open: true, spacing: () => 64, pxOf: (i, t) => (moved && i === 2 && t >= FAULT ? 1.1 : 1), liq: (i, t) => (i === 2 ? { L: 6_000_000_000n, ticks: [] } : visitor((y) => y < FAULT)(i, t)),
    seen: (t, y) => { if (y.m !== "m0" || t < FAULT + 1_000) return; prices++; if (Number(y.px) / 1e6 > 1.02) wrong++; } }); assert.equal(wrong, 0, `${wrong} of ${prices} prices are the pushed one's`); assert.ok(moved || prices > 20, `${prices} prices while they agree`); }
});
test("money that leaves the price for one step of the same liquidity counts for nothing from the next answer on", async () => {
  for (const perSec of [0, 5]) { let after = 0, before = 0; await play({ secs: 120, nodes: [{ rtt: 60 }, second], perSec, on: 1, open: true, spacing: () => 8, liq: (i, t) => (i || t < FAULT ? { L: DEEP, ticks: [] } : { L: DEEP, ticks: [[8, DEEP], [24, -DEEP]] }), seen: (t, y) => { if (y.m === "m0") { if (t < FAULT) before++; else if (t > FAULT + 1_500) after++; } } }); assert.ok(before > 20); assert.equal(after, 0, `${after} prices of a pool with $16 a side at its price`); }
});
test("a node that says three or forty wrong slots at once, or goes on with them for half a minute, while the other one is right: nothing happens", async () => {
  const far = (n: number, step: number, once: number) => { let k = 0; return (i: number, s: number, t: number) => (i === 1 && t > FAULT && k < n ? Array.from({ length: once }, () => s + 5_000 + step * k++) : s); };
  for (const [n, step, once] of [[3, 1, 1], [40, 0, 1], [140, 0, 1], [3, 1, 3], [9, 1, 9], [40, 4, 40]] as const) fine(await play({ nodes: [{}, second], wsNames: far(n, step, once) }), `${n} words, ${step} apart, ${once} at once`);
  let done = false; fine(await play({ nodes: [{}, second], wsNames: (i, s, t) => (i === 1 && t > FAULT && !done ? ((done = true), Array.from({ length: 40 }, (_, k) => s + 4 + 4 * k)) : s) }), "forty words at once, each four further");
});
test("the first word after the start is wrong, or the first node heard is late: orders are served from 4 s after the start, and none gets an old price", async () => {
  const start = (o: Partial<Scene>) => play({ secs: 45, roundFrom: BEGIN + 2_500, perSec: 3, ...o, nodes: o.nodes ?? [{ rtt: 60, ws: (t) => t >= BEGIN + 1_050 }, { ...second, ws: (t) => t >= BEGIN + 1_000 }] }), late = (n: number, first = 1_000): NodeOf => ({ ...second, behind: () => n * 216, late: 60 + n * 216, ws: (t) => t >= BEGIN + first });
  for (const dup of [1, 3]) for (const at of [0, 1, 4]) for (const ahead of [1_000, 1_000_000]) { let n = -1; fine(await start({ dup, wsNames: (_, s) => (++n === at ? s + ahead : s) }), `word ${at} is ${ahead} ahead, ${dup} at once`); }
  for (const n of [5, 8, 20, 100]) { fine(await start({ nodes: [{ ws: (t) => t >= BEGIN + 1_700 }, late(n)] }), `the second one is ${n} slots late and heard first`); fine(await start({ nodes: [late(n), { ws: (t) => t >= BEGIN + 1_700 }] }), `the first one is, and heard first`); }
});
test("the good node was away for a minute and the other one is late: when it comes back it is believed, though it is alone with what it says", async () => {
  const x = await play({ secs: 130, nodes: [{ mode: (t) => (t > FAULT && t < FAULT + 40_000 ? "refuses" : "ok"), ws: (t) => t < FAULT || t > FAULT + 40_000 }, { ...second, behind: (t) => (t > FAULT + 5_000 ? 4_300 : 0), ws: (t) => t < FAULT + 5_000 || t > FAULT + 9_300, wsLate: (t) => (t > FAULT + 5_000 ? 4_300 : 0) }] });
  assert.equal(x.old, 0, show(x)); const last = x.unserved.filter((t) => t > FAULT + 40_000 + 34_000); assert.equal(last.length, 0, `orders without a price later than 34 s after it is back: ${last.length}, ${show(x)}`);
});
test("with a third source of slots one node that is away, late or lying from the first word on changes nothing", async () => {
  const ear: NodeOf = { late: 90, ear: true }, base = { secs: 90, perSec: 3 } as const;
  fine(await play({ ...base, nodes: [{}, { ...second, late: 60 + 20 * 216, behind: () => 20 * 216 }, ear] }), "one late"); fine(await play({ ...base, nodes: [{}, second, ear], wsNames: (i, s) => (i === 1 ? s + 5_000 : s) }), "one lies all the time"); fine(await play({ ...base, nodes: [{}, second, ear], wsNames: (i, s) => (i === 0 ? s + 30 : s) }), "the best one lies a little");
  const x = await play({ ...base, halt: 3_000, nodes: [{}, { ...second, mode: (t) => (t > FAULT - 10_000 ? "refuses" : "ok"), ws: (t) => t < FAULT - 10_000 }, ear] }); assert.equal(x.old, 0); assert.ok(x.lateNone <= 1, `the chain stood still while one was away: the other two say so ${show(x)}`);
});
test("a node whose clock is slow by up to two seconds makes no order wait much longer", async () => {
  for (const slow of [300, 500, 1_000, 1_900]) for (const who of [0, 1]) { const x = await play({ nodes: [{}, second], clock: (i) => (i === who ? slow : 0) }); fine(x, `node ${who + 1} is ${slow} ms slow`); assert.ok(x.wait < 900, `median ${x.wait} ms`); }
});
test("a stranger's costly pools, each of which takes four fifths of a call, all with orders: the others are served, and no market is left without a price", async () => {
  const x = await play({ nodes: [{}, second], markets: 60, spacing: (i) => (i < 20 ? 1 : 64), liq: () => ({ L: 10n ** 13n, ticks: [] }), secs: 90, perSec: 12, open: true }); let mine = 0; for (const u of x.unservedOf) if (u >= 20) mine++; assert.equal(x.old, 0); assert.ok(mine <= x.orders * 0.02, `${mine} orders of the other markets without a price ${show(x)}`); assert.ok(x.gap < 12_000, show(x));
});
test("the watch: when no order gets a price though a node answers and the chain runs, the nodes are set up anew; not without orders, not while the chain stands still, not when one market alone has pools that cannot be read, and not again and again", async () => {
  let t = 1_000_000; const slots = new Slots(1), said: Tick[] = [], begun: number[] = []; let answered = t, moved = true, good = false; const reader = { sample: async (l: PoolLeg[]) => new Map(l.map((y) => [legKey(y), good ? null : new Unread()])), quoteReserve: () => 1e6, spot: () => ({ price: 1, tMs: t }) } as unknown as PoolReader;
  const heard = () => ({ slots, reads: { have: () => 9, take: () => {}, refused: () => {} }, lanes: [{ reader, reset: () => {}, slot: () => Math.floor(t / 216) - 1 }], answered: () => answered }), { policy } = loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: key(), m: key(), s: "TOK", d: 6, u: -6, p: [["wp", key(), "SOL"]], t: "thin", g: [] } as never), "t");
  const f = new OrdersFeed({ ...heard(), now: () => t, log: () => {}, send: (x) => said.push(x) }); f.set(["a", "b"].map((id) => ({ id, policy, capUsd: 10n ** 10n }))); const run = async (sec: number, order = true) => { const n = begun.length; for (const end = t + sec * 1_000; t < end; t += 100) { answered = t; if (moved) slots.hear(Math.floor(t / 216), t); if (order && t % 1_000 === 0) f.order("a"); await f.round(); if (f.stuck()) { begun.push(t); f.start(heard()); } } return begun.length - n; };
  assert.equal(await run(60, false), 0, "nobody waits"); const t0 = t; assert.equal(await run(30), 1); assert.ok(begun[0]! - t0 >= 10_000 && begun[0]! - t0 < 11_500, `${begun[0]! - t0}`); assert.equal(await run(3_400), 5, "six in an hour"); await run(600); const n = begun.length; good = true; assert.equal(await run(300), 0, "it works"); assert.ok(said.length > 100); good = false; t += 3_600_000; moved = false; assert.equal(await run(60), 0, "the chain stands still"); assert.ok(n >= 6);
  moved = good = true; await run(30); good = false; assert.equal(await run(60, false), 0, "all orders were served");
  const only = { sample: async (l: PoolLeg[]) => new Map(l.map((y) => [legKey(y), y.pool === bad ? new Unread() : null])), quoteReserve: () => 1e6, spot: () => ({ price: 1, tMs: t }) } as unknown as PoolReader, other = loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: key(), m: key(), s: "TOK", d: 6, u: -6, p: [["wp", key(), "SOL"]], t: "thin", g: [] } as never), "t").policy, bad = (policy.sources.find((x) => x.kind === "pool") as unknown as PoolLeg).pool;
  t += 7_200_000; const g = new OrdersFeed({ ...heard(), lanes: [{ reader: only, reset: () => {}, slot: () => Math.floor(t / 216) - 1 }], now: () => t, log: () => {}, send: () => {} }); g.set([{ id: "a", policy, capUsd: 1n }, { id: "b", policy: other, capUsd: 1n }]);
  for (const end = t + 60_000; t < end; t += 100) { answered = t; slots.hear(Math.floor(t / 216), t); if (t % 1_000 === 0) g.order("a"); await g.round(); assert.equal(g.stuck(), undefined, "one market alone"); } assert.ok(g.last.has("b") && !g.last.has("a"));
});
test("what costs four fifths of a call: an order for it waits longer, but not for ever, the rest of the call goes to the others, and a market without an order gets there too", async () => {
  const policy = () => loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: key(), m: key(), s: "TOK", d: 6, u: -6, p: [["wp", key(), "SOL"]], t: "thin", g: [] } as never), "t").policy, pool = (p: FeedMarket["policy"]) => (p.sources.find((x) => x.kind === "pool") as unknown as PoolLeg).pool; let t = 1_000_000;
  const ms = Array.from({ length: 24 }, (_, i): FeedMarket => ({ id: `m${i}`, policy: policy(), capUsd: 1n })), big = new Set(ms.slice(0, 4).map((m) => pool(m.policy))), reader = { cost: (l: PoolLeg) => (big.has(l.pool) ? 79 : 5), sample: async (l: PoolLeg[]) => new Map(l.map((y) => [legKey(y), null])), quoteReserve: () => 1e6, spot: () => ({ price: 1, tMs: t }) } as unknown as PoolReader, slots = new Slots(1); for (let i = 0; i < 40; i++) slots.hear(Math.floor(t / 216) - 40 + i, t - (40 - i) * 216);
  const f = new OrdersFeed({ slots, reads: { have: () => 9, take: () => {}, refused: () => {} }, lanes: [{ reader, reset: () => {}, slot: () => Math.floor(t / 216) - 1 }], now: () => t, log: () => {}, send: () => {} }), real = f.pick.bind(f), took: string[][] = [], reads = new Map<string, number>(); f.set(ms); f.pick = (x) => { const p = real(x); if (p.length) { took.push(p.map((m) => m.id)); for (const m of p) reads.set(m.id, (reads.get(m.id) ?? 0) + 1); } return p; };
  for (const end = t + 20_000; t < end; t += 300) { slots.hear(Math.floor(t / 216), t); for (let i = 0; i < 12; i++) f.order(`m${i}`); await f.round(); } const n = (i: number) => reads.get(`m${i}`) ?? 0;
  assert.ok(took.every((x) => x.filter((m) => Number(m.slice(1)) < 4).length <= 1), "one of them at most in a call"); assert.ok(took.filter((x) => x.length > 1).length >= took.length - 1, "and what is left of it is used"); const cheap = Math.min(...[4, 5, 6, 7, 8, 9, 10, 11].map(n)), dear = [0, 1, 2, 3].map(n); assert.ok(Math.min(...dear) >= 3, `${dear}`); assert.ok(cheap > 1.5 * Math.max(...dear), `${cheap} and ${dear}`); for (let i = 12; i < 24; i++) assert.ok(n(i) >= 2, `m${i}: ${n(i)}`);
});
test("a node whose first answer named a slot that can not be is not taken for one that stands still ever after", async () => {
  let t = 1_000_000, first = true; const slots = new Slots(1), asked = [0, 0], n = new Nodes([0, 1], () => t, () => {}, 50, undefined, undefined); void slots; for (let i = 0; i < 40; i++) { t += 1_000; const said = 5_000 + i * 5 + (first ? 1_000_000 : 0); first = false; await n.ask(async (k) => { asked[k]!++; return said; }, (x) => x); } assert.ok(asked[1]! <= 2, `${asked}`);
});

test("one slot number that can not be, in an answer or on a websocket, far ahead or a little, stops no price", async () => {
  for (const far of [20, 200, 1_000_000]) { let once = false; fine(await play({ nodes: [{ names: (s, t) => (t > FAULT && !once ? ((once = true), s + far) : s) }, second] }), `an answer ${far} ahead`); }
  let once = false; fine(await play({ nodes: [{ names: (s, t) => (t > FAULT && !once ? ((once = true), s + 1_000_000) : s) }] }), "with one node");
  fine(await play({ nodes: [{}, { ...second, names: (s) => s + 5_000 }] }), "a second node that always does"); fine(await play({ nodes: [{ names: (s, t) => (t > FAULT ? s + 5_000 : s) }, second] }), "the first one, from now on");
});
test("a first node that answers but stands still, or is far behind: the next one is asked in the same round", async () => {
  for (const ws of [up, down]) { fine(await play({ nodes: [{ mode: (t) => (t > FAULT ? "stands" : "ok"), ws }, second] }), "stands"); fine(await play({ nodes: [{ behind: (t) => (t > FAULT ? 5_000 : 0), ws }, second] }), "5 s behind"); }
  fine(await play({ nodes: [{ mode: (t) => (t > FAULT ? "stands" : "ok"), ws: down }, { ...second, ws: () => false }] }), "stands, and nobody tells of a newer slot");
  const x = await play({ nodes: [{ behind: () => 4_000 }, { ...second, behind: () => 4_000 }] }); assert.equal(x.old, 0); assert.ok(x.gap < 8_000, `both 4 s behind: an order waits, the price that is shown goes on ${show(x)}`);
});
test("no order gets a price from before it came, whichever node is away", async () => {
  for (const mode of ["refuses", "hangs"] as const) for (const seed of [1, 2]) {
    fine(await play({ seed, nodes: [{ mode: (t) => (t > FAULT ? mode : "ok"), ws: down }, second] }), `the first one ${mode}`); fine(await play({ seed, nodes: [{}, { ...second, mode: (t) => (t > FAULT ? mode : "ok"), ws: down }] }), `the second one ${mode}`);
    fine(await play({ seed, nodes: [{ mode: (t) => (t > FAULT ? mode : "ok"), ws: down }, { ...second, ws: () => false }] }), `the first one ${mode}, and the second one has no websocket`);
    const x = await play({ seed, nodes: [{ mode: () => mode, ws: () => false }, { ...second, ready: 200, rtt: 200, ws: () => false }] }); assert.equal(x.old, 0, `the first one was never there, and what is told of the second one is only its answers ${show(x)}`); assert.ok(x.none <= x.orders * 0.2, show(x));
  }
  for (const seed of [1, 2]) { const x = await play({ seed, nodes: [{ mode: (t) => (t > FAULT ? "hangs" : "ok"), ws: down }, { ...second, ready: 200, rtt: 200, late: 150 }], snipe: 40, secs: 80 }); assert.equal(x.old, 0, `right after a slot began ${show(x)}`); assert.ok(x.none <= x.orders * 0.05, show(x)); }
});
test("the first node is silent for a while and is 2 s behind after that, the second one is away: its word alone is not a halt of the chain, and orders get no old price", async () => {
  for (const seed of [1, 2, 3, 4]) { const gone = (t: number) => t < BEGIN + 25_000, x = await play({ seed, nodes: [{ mode: (t) => (t > FAULT && t < FAULT + 2_000 ? "hangs" : "ok"), behind: (t) => (t > FAULT ? 2_000 : 0), ws: down }, { ...second, mode: (t) => (gone(t) ? "ok" : "refuses"), ws: gone }] }); assert.equal(x.old, 0, show(x)); }
});
test("the chain stands still: both nodes do, neither is left alone for it, and prices go on 5 s after it runs", async () => {
  for (const ws of [up, () => false]) for (const halt of [1_200, 3_000, 8_000]) { const x = await play({ halt, nodes: [{}, { ...second, ws }] }); assert.equal(x.old, 0, show(x)); assert.ok(x.gap <= halt + 7_000 && x.lateNone <= (halt > 5_000 ? 12 : 1), `${halt}: ${show(x)}`); }
});
test("orders for a few markets never leave the others without a price: the servers refuse orders after 12 s", async () => {
  for (const [markets, on, perSec] of [[83, 1, 5], [83, 4, 5], [83, 10, 5], [83, 40, 60], [240, 10, 5]] as const) { const x = await play({ nodes: [{}, second], mixed: true, markets, on, perSec, secs: 70 }); assert.equal(x.old, 0); assert.ok(x.gap < 12_000 && x.none <= x.orders * 0.05, `${on} of ${markets}: ${show(x)}`); }
  // one node alone, more markets than fit in ten calls: a market whose price is about to be too old goes first, and of those with orders the one that was read longest ago
  for (const [markets, on, perSec, none] of [[300, 40, 60, 0.03], [83, 83, 150, 0.03], [300, 300, 20, 0.01], [300, 300, 150, 0.7]] as const) { const x = await play({ nodes: [{}], rate: 3, mixed: true, markets, on, perSec, secs: 50 }); assert.equal(x.old, 0); assert.ok(x.gap < 12_000 && x.none <= x.orders * none, `${on} of ${markets}, ${perSec} a second: ${show(x)}`); }
});
test("300 markets that are all open have their prices, the last ones in the list too", async () => { for (const markets of [160, 300]) { const x = await play({ nodes: [{}, second], markets, open: true, perSec: 0, secs: 60 }); assert.ok(x.gap < 12_000, `${markets}: ${show(x)}`); } });
test("never more than 40 calls to one node in 10 s, from the start on, however many orders come and whichever node answers", async () => {
  for (const [mode, perSec, markets] of [["ok", 150, 83], ["ok", 0, 300], ["refuses", 60, 83]] as const) { const x = await play({ nodes: [{ mode: () => mode }, second], mixed: true, markets, perSec, secs: 50 }); assert.ok(x.most <= 40, show(x)); assert.ok(x.calls[mode === "ok" ? 0 : 1]!.length > 40, show(x)); }
});
test("a list without the markets, or a short one, does not forget the least depth of the day", async () => {
  const { feed, markets } = await play({ nodes: [{}], markets: 3, perSec: 0, secs: 30 }), was = feed.depths; assert.equal(Object.keys(JSON.parse(was)).length, 3); feed.set([]); feed.set(markets.slice(1)); feed.set(markets); assert.equal(feed.depths, was);
  T += 26 * 3_600_000; feed.set([]); assert.equal(feed.depths, "{}", "but only for a day");
});
test("the slots are heard from the websocket of every node", () => {
  const told: ((u: { slot: number; type: string; timestamp?: number }) => void)[] = [], changed: ((u: { slot: number }) => void)[] = [], node = (i: number): Dex => ({ onSlotUpdate: (f) => { told[i] = f; }, onSlotChange: (f) => { changed[i] = f; }, getMultipleAccountsInfoAndContext: async () => { throw new Error("no"); } });
  let t = 1_000_000; const { slots } = listen([node(0), node(1)], { now: () => t, log: () => {}, rate: 3, burst: 8 }); told[1]!({ slot: 500, type: "firstShredReceived" }); assert.equal(slots.start(500, t), undefined, "nobody else says so yet"); changed[0]!({ slot: 500 }); assert.equal(slots.newest, 500); assert.ok(slots.start(500, t)! <= t); t += 216; changed[1]!({ slot: 501 }); assert.equal(slots.newest, 501); t += 216; told[0]!({ slot: 502, type: "createdBank" }); told[0]!({ slot: 503, type: "optimisticConfirmation" }); assert.equal(slots.newest, 502);
});
test("a stranger opens forty markets whose pools take four fifths of a call each, and trades on them ten times a second: the hundred and twenty others are still read every few seconds", async () => {
  const last = new Map<string, number>(), gap = new Map<string, number>(), big = 40, n = 160; await play({ nodes: [{}, second], markets: n, spacing: (i) => (i < big ? 1 : 64), liq: () => ({ L: 10n ** 13n, ticks: [] }), secs: 80, perSec: 10, on: big, open: true, seen: (t, y) => { if (t > BEGIN + 20_000) gap.set(y.m, Math.max(gap.get(y.m) ?? 0, t - (last.get(y.m) ?? BEGIN + 15_000))); last.set(y.m, t); } });
  const most = (a: number, b: number) => Math.max(...Array.from({ length: b - a }, (_, i) => `m${a + i}`).map((m) => Math.max(gap.get(m) ?? 0, T - (last.get(m) ?? BEGIN)))); assert.ok(most(big, n) <= 3_500, `the others: ${most(big, n)} ms`); assert.ok(most(0, big) <= 12_000, `its own: ${most(0, big)} ms`);
});
