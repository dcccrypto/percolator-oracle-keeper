/** Local scene for the review: the feed as the service wires it (`listen` + `OrdersFeed`), two mock nodes, made-up pools, made-up time. No network. */
import { Keypair, PublicKey } from "@solana/web3.js";
import { listen, OrdersFeed, type Dex, type FeedMarket, type Tick } from "./orders-feed.ts";
import { loadPolicy, type PoolLeg } from "./pushfeed/policy.ts";
import { DEXES } from "./pushfeed/sources/pool.ts";
import { tickAccounts } from "./pushfeed/sources/depth.ts";
import { expandUserPolicy, SOL_USD_LEG } from "./pushfeed/user-policy.ts";

export const BEGIN = 1_000_000, SLOT = 216, FIRST = 1_000;
export interface Pos { lo: number; hi: number; l: number }
/** an Orca pool: spacing, the positions in it at the end of a slot, atoms in each vault, its price */
export interface PoolOf { every: number; pos: (slot: number) => Pos[]; vault: number; price?: (slot: number) => number }
export interface NodeOf { /** its websocket says this for slot s */ tell?: (s: number) => number; /** its websocket says nothing now */ quiet?: (t: number) => boolean; rtt?: number; ready?: number; late?: number; /** dates its news this much too early */ clock?: number; /** more words on its websocket, right after the one for slot s */ say?: (s: number, t: number) => number[] }
export interface Scene { nodes?: NodeOf[]; markets: PoolOf[][]; secs: number; /** market of the order that comes at this time, or undefined */ order?: (t: number) => number[]; hot?: (i: number) => boolean; onTick?: (x: Tick, t: number) => void; rate?: number }

const WP = DEXES["orca-whirlpool"].program, TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
let n = 0; const key = () => { const s = Buffer.alloc(32); s.writeUInt32LE(++n); return Keypair.fromSeed(s).publicKey.toBase58(); };
const put128 = (d: Buffer, x: bigint, o: number) => { d.writeBigUInt64LE(x & ((1n << 64n) - 1n), o); d.writeBigInt64LE(BigInt.asIntN(64, x >> 64n), o + 8); };
const account = (data: Buffer, owner: string) => ({ data, owner: new PublicKey(owner), lamports: 1, executable: false, rentEpoch: 0 });
export const stepOf = (px: number) => Math.floor(Math.log(px) / Math.log(1.0001));

export async function play(o: Scene) {
  n = 0; let T = BEGIN; const nodes = o.nodes ?? [{}, { rtt: 120, ready: 100, late: 60 }];
  const begins = (s: number) => BEGIN - 40 * SLOT + (s - FIRST) * SLOT, runs = (t: number) => FIRST + Math.floor((t - begins(FIRST)) / SLOT);
  const pools = new Map<string, { l: PoolLeg; a: string; b: string; k?: PoolOf }>(), vaults = new Map<string, { mint: string; atoms: number }>(), arrays = new Map<string, { k: PoolOf; from: number }>();
  const add = (l: PoolLeg, k?: PoolOf) => {
    if (pools.has(l.pool)) return; const x = { l, a: key(), b: key(), k }; pools.set(l.pool, x); vaults.set(x.a, { mint: l.baseMint, atoms: k?.vault ?? 1e15 }); vaults.set(x.b, { mint: l.quoteMint, atoms: k?.vault ?? 1e15 });
    if (k) for (const px of new Set(Array.from({ length: 20 }, (_, i) => k.price?.(FIRST + i) ?? 1))) { const root = Math.sqrt(px), span = 88 * k.every, first = Math.floor((Math.round((2 * Math.log(root)) / Math.log(1.0001)) - 2_232) / span); tickAccounts("orca-whirlpool", l.pool, { liquidity: 1, root, every: k.every }).forEach((q, i) => arrays.set(q, { k, from: (first + i) * span })); }
  };
  const read = (q: string, slot: number) => {
    const v = vaults.get(q); if (v) { const d = Buffer.alloc(165); new PublicKey(v.mint).toBuffer().copy(d); d.writeBigUInt64LE(BigInt(Math.round(v.atoms)), 64); return account(d, TOKEN); }
    const w = arrays.get(q); if (w) {
      const net = new Map<number, number>(); for (const p of w.k.pos(slot)) { net.set(p.lo, (net.get(p.lo) ?? 0) + p.l); net.set(p.hi, (net.get(p.hi) ?? 0) - p.l); }
      const here = [...net].filter(([t]) => t >= w.from && t < w.from + 88 * w.k.every); if (!here.length) return null;
      const d = Buffer.alloc(9_988); Buffer.from([69, 97, 189, 190, 110, 7, 66, 187]).copy(d); d.writeInt32LE(w.from, 8); for (const [t, x] of here) { const at = 12 + 113 * ((t - w.from) / w.k.every); d[at] = 1; put128(d, BigInt(Math.round(x)), at + 1); } return account(d, WP);
    }
    const p = pools.get(q); if (!p) return null; const px = p.k?.price?.(slot) ?? 1, now = stepOf(px * 1.000001), l = p.k ? p.k.pos(slot).filter((y) => y.lo <= now && now < y.hi).reduce((a, y) => a + y.l, 0) : 1e15;
    const d = Buffer.alloc(653), at = (s: string, i: number) => new PublicKey(s).toBuffer().copy(d, i); Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); d.writeUInt16LE(p.k?.every ?? 0, 41); put128(d, BigInt(Math.round(l)), 49); put128(d, BigInt(Math.round(Math.sqrt(px * 1.000001) * 2 ** 52)) << 12n, 65); d.writeInt32LE(now, 81); at(p.l.baseMint, 101); at(p.a, 133); at(p.l.quoteMint, 181); at(p.b, 213); return account(d, WP);
  };
  let wait: { t: number; f: () => void }[] = []; const after = (ms: number) => new Promise<void>((ok) => { wait.push({ t: T + ms, f: ok }); });
  const calls = nodes.map(() => [] as number[]), keysRead = nodes.map(() => 0), logs: string[] = [], shred: ((s: number) => void)[] = [];
  const dexes = nodes.map((x, i): Dex => ({
    onSlotUpdate: (f) => { shred[i] = (s) => f({ slot: s, type: "firstShredReceived", ...(x.clock ? { timestamp: T - x.clock } : {}) }); }, onSlotChange: () => {},
    getMultipleAccountsInfoAndContext: async (ks) => { calls[i]!.push(T); keysRead[i]! += ks.length; await after((x.rtt ?? 60) / 2); const slot = runs(T - (x.ready ?? 60)) - 1, value = ks.map((k) => read(k.toBase58(), slot)); await after((x.rtt ?? 60) / 2); return { context: { slot }, value }; },
  }));
  const markets = o.markets.map((ps, i): FeedMarket => { const { policy } = loadPolicy(expandUserPolicy({ pf: 1, op: "feed", f: key(), m: key(), s: "TOK", d: 6, u: -6, p: ps.map(() => ["wp", key(), "SOL"]), t: "thin", g: [] } as never), "t"); let j = 0; for (const s of policy.sources) if (s.kind === "pool") { add(s as never, ps[j++]); const q = (s as { quote?: PoolLeg }).quote; if (q) add(q); } return { id: `m${i}`, policy, capUsd: 10n ** 13n }; });
  const heard = listen(dexes, { now: () => T, log: (s) => logs.push(s), rate: o.rate ?? 3, burst: 8 }), last = new Map<string, number>(), gap = new Map<string, number>(), open: { m: string; t: number }[] = [], waits: number[] = []; let orders = 0, none = 0, old = 0;
  const feed = new OrdersFeed({ ...heard, now: () => T, log: (s) => logs.push(s), send: (x) => { o.onTick?.(x, T); gap.set(x.m, Math.max(gap.get(x.m) ?? 0, T - (last.get(x.m) ?? BEGIN))); last.set(x.m, T); for (let i = open.length - 1; i >= 0; i--) if (open[i]!.m === x.m && x.at > open[i]!.t) waits.push(T - open.splice(i, 1)[0]!.t); } }); feed.set(markets);
  let said = runs(BEGIN), heardOf = nodes.map(() => runs(BEGIN)), round = 0, slowest = 0; void said;
  while (T < BEGIN + o.secs * 1_000) {
    T += 5; nodes.forEach((x, i) => { while (begins(heardOf[i]! + 1) + (x.late ?? 30) <= T) { const s = ++heardOf[i]!; if (!x.quiet?.(T)) shred[i]!(x.tell?.(s) ?? s); for (const w of x.say?.(s, T) ?? []) shred[i]!(w); } });
    const due = wait.filter((x) => x.t <= T); if (due.length) { wait = wait.filter((x) => x.t > T); for (const x of due) x.f(); const a = performance.now(); await new Promise<void>((ok) => setImmediate(ok)); slowest = Math.max(slowest, performance.now() - a); }
    if (T >= round) { round = T + 20; if (o.hot) markets.forEach((m, i) => { if (o.hot!(i)) feed.hot(m.id); }); void feed.round(); }
    for (const i of o.order?.(T) ?? []) { orders++; open.push({ m: `m${i}`, t: T }); feed.order(`m${i}`); }
    for (let i = open.length - 1; i >= 0; i--) if (T - open[i]!.t > 2_500) { open.splice(i, 1); none++; }
  }
  for (const m of markets) gap.set(m.id, Math.max(gap.get(m.id) ?? 0, T - (last.get(m.id) ?? BEGIN)));
  return { orders, none, old, gap, wait: waits.sort((a, b) => a - b)[waits.length >> 1], calls: calls.map((c) => c.length), keysRead, logs, slowest: Math.round(slowest), newest: heard.slots.newest - runs(T) };
}
