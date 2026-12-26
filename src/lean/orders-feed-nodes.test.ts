/**
 * The whole feed against nodes that fail, in made-up time: `listen` wires it as the service does, only the nodes are made up. A pool's price says of which slot it is (1e6 + slot), so each order
 * can be checked against the true end of the slot whose price it got: rule 1, never one that was over when the order came.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { listen, OrdersFeed, type Dex, type FeedMarket } from "./orders-feed.ts";
import { loadPolicy, type PoolLeg } from "./pushfeed/policy.ts";
import { DEXES } from "./pushfeed/sources/pool.ts";
import { expandUserPolicy, SOL_USD_LEG } from "./pushfeed/user-policy.ts";

const BEGIN = 1_000_000, FAULT = BEGIN + 40_000, FIRST = 1_000;
let keys = 0, T = BEGIN, q: { t: number; f: () => void; dead?: boolean }[] = [];
globalThis.setTimeout = ((f: () => void, ms = 0) => { const x = { t: T + ms, f }; q.push(x); return x; }) as never; globalThis.clearTimeout = ((x?: { dead?: boolean }) => { if (x) x.dead = true; }) as never;
const after = (ms: number) => new Promise<void>((ok) => { setTimeout(ok, ms); }), key = () => { const seed = Buffer.alloc(32); seed.writeUInt32LE(++keys); return Keypair.fromSeed(seed).publicKey.toBase58(); };
const random = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

interface NodeOf { /** there and back, ms */ rtt?: number; /** from the end of a slot until it can answer with it */ ready?: number; /** how its answers fail at a time */ mode?: (t: number) => "ok" | "hangs" | "refuses" | "stands"; /** its state is this old */ behind?: (t: number) => number; /** the slot that it names, for the true one */ names?: (s: number, t: number) => number; /** its websocket is up */ ws?: (t: number) => boolean; /** the news on it is this late at least */ late?: number }
interface Scene { nodes: NodeOf[]; markets?: number; /** every third one has two pools */ mixed?: boolean; secs?: number; seed?: number; ms?: number; /** stands still for so long at FAULT */ halt?: number; /** orders a second */ perSec?: number; /** for the first of the markets only */ on?: number; /** so long after a slot began */ snipe?: number; open?: boolean; rate?: number }
const up = () => true, down = (t: number) => t < FAULT;
async function play(o: Scene) {
  T = BEGIN; q = []; keys = 0; const r = random((o.seed ?? 1) * 7919), secs = o.secs ?? 100, ms = o.ms ?? 216, begins: number[] = []; for (let t = BEGIN - 30_000, i = 0, pace = 1, halted = false; t < BEGIN + secs * 1_000 + 5_000; i++) { if (i % 4 === 0) pace = 0.85 + r() * 0.3; begins.push(t); t += ms * pace * (0.95 + r() * 0.1); if (o.halt && !halted && t >= FAULT) { halted = true; t += o.halt; } }
  const runs = (t: number) => { let a = 0, b = begins.length; while (b - a > 1) { const c = (a + b) >> 1; if (begins[c]! <= t) a = c; else b = c; } return FIRST + a; };
  const end = (s: number) => begins[s - FIRST + 1]!, ready = (n: NodeOf, i: number, s: number) => (n.ready ?? 60) + ((s * 37 + i * 11) % 100), newest = (n: NodeOf, i: number, t: number) => { let s = runs(t); while (end(s) + ready(n, i, s) > t) s--; return s; };
  // the pools: one step of an Orca pool with 1,000,000,000 of each token, whose tick arrays hold nothing more
  const pools = new Map<string, { l: PoolLeg; a: string; b: string }>(), vaults = new Map<string, string>(), add = (l: PoolLeg) => { if (pools.has(l.pool)) return; const x = { l, a: key(), b: key() }; pools.set(l.pool, x); vaults.set(x.a, l.baseMint); vaults.set(x.b, l.quoteMint); };
  const account = (k: string, slot: number) => {
    const p = pools.get(k), of = (data: Buffer, owner: string) => ({ data, owner: new PublicKey(owner), lamports: 1, executable: false, rentEpoch: 0 });
    if (p) { const d = Buffer.alloc(653), at = (s: string, o: number) => new PublicKey(s).toBuffer().copy(d, o); Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); const x = BigInt(Math.round(Math.sqrt(k === SOL_USD_LEG.pool ? 1 : 1 + slot * 1e-6) * 2 ** 52)) << 12n; d.writeBigUInt64LE(10n ** 15n, 49); d.writeBigUInt64LE(x & ((1n << 64n) - 1n), 65); d.writeBigUInt64LE(x >> 64n, 73); at(p.l.baseMint, 101); at(p.a, 133); at(p.l.quoteMint, 181); at(p.b, 213); return of(d, DEXES["orca-whirlpool"].program); }
    const m = vaults.get(k); if (!m) return null; const d = Buffer.alloc(165); new PublicKey(m).toBuffer().copy(d); d.writeBigUInt64LE(10n ** 15n, 64); return of(d, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  };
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
    const over = end(Number(x.px) - 1_000_000); if (T > BEGIN + 15_000) gap = Math.max(gap, T - (last.get(x.m) ?? BEGIN)); last.set(x.m, T);
    for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i]!.m === x.m && x.at > waiting[i]!.t) { const w = waiting.splice(i, 1)[0]!; waits.push(T - w.t); if (over < w.t) old++; }
  } }); feed.set(markets);
  const news: { t: number; i: number; s: number }[] = o.nodes.flatMap((n, i) => begins.map((t, k) => ({ t: t + (n.late ?? 30) + r() * 50, i, s: FIRST + k }))).sort((a, b) => a.t - b.t); let k = news.findIndex((x) => x.t >= BEGIN - 5_000), next = BEGIN + 15_000, round = 0, sniped = 0;
  const send = (i: number) => { orders++; waiting.push({ m: `m${i}`, t: T }); feed.order(`m${i}`); };
  while (T < BEGIN + secs * 1_000) {
    T += 5; for (; news[k]!.t <= T; k++) { const { i, s } = news[k]!; if ((o.nodes[i]!.ws ?? up)(T)) shreds[i]?.(s); }
    const due = q.filter((x) => x.t <= T); if (due.length) { q = q.filter((x) => x.t > T && !x.dead); due.sort((a, b) => a.t - b.t).forEach((x) => { if (!x.dead) x.f(); }); await new Promise<void>((ok) => setImmediate(ok)); }
    if (T >= round) { round = T + 20; if (o.open) for (const m of markets) feed.hot(m.id); void feed.round(); }
    if (T >= next) { if (o.snipe !== undefined) { const s = runs(T); if (s % 8 === 0 && s !== sniped && T >= begins[s - FIRST]! + o.snipe) { sniped = s; send(Math.floor(r() * markets.length)); } } else for (; o.perSec !== 0 && T >= next; next += -Math.log(1 - r()) * (1_000 / (o.perSec ?? 2))) send(Math.floor(r() * (o.on ?? markets.length))); }
    for (let i = waiting.length - 1; i >= 0; i--) if (T - waiting[i]!.t > 2_500) { if (waiting[i]!.t > FAULT + 10_000) lateNone++; waiting.splice(i, 1); none++; }
  }
  for (const m of markets) gap = Math.max(gap, T - (last.get(m.id) ?? BEGIN)); const most = Math.max(...calls.map((c) => { let n = 0; for (let i = 0, j = 0; i < c.length; i++) { while (c[i]! - c[j]! >= 10_000) j++; n = Math.max(n, i - j + 1); } return n; }));
  return { orders, /** got a price of a slot that was over when they came */ old, /** no price in 2.5 s */ none, /** of those that came 10 s after the fault or later */ lateNone, /** longest without a price for one market */ gap, wait: waits.sort((a, b) => a - b)[waits.length >> 1] ?? Infinity, most, calls, logs, feed, markets };
}
type Played = Awaited<ReturnType<typeof play>>;
const show = (x: Played) => JSON.stringify({ orders: x.orders, old: x.old, none: x.none, lateNone: x.lateNone, gap: x.gap, wait: x.wait, most: x.most, calls: x.calls.map((c) => c.length) });
const fine = (x: Played, what: string, gap = 8_000) => { assert.equal(x.old, 0, `${what}: a price from before the order ${show(x)}`); assert.ok(x.none <= x.orders * 0.03 && x.lateNone <= 1, `${what}: orders without a price ${show(x)}`); assert.ok(x.gap <= gap, `${what}: a market without a price ${show(x)}`); };
const second: NodeOf = { rtt: 120, ready: 100, late: 60 };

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
  let t = 1_000_000; const { slots } = listen([node(0), node(1)], { now: () => t, log: () => {}, rate: 3, burst: 8 }); told[1]!({ slot: 500, type: "firstShredReceived" }); assert.equal(slots.newest, 500); assert.ok(slots.start(500, t)! <= t); t += 216; changed[1]!({ slot: 501 }); assert.equal(slots.newest, 501); t += 216; told[0]!({ slot: 502, type: "createdBank" }); told[0]!({ slot: 503, type: "optimisticConfirmation" }); assert.equal(slots.newest, 502);
});
