/**
 * Three robots and the price program over recorded prices, second by second: `tsx src/lean/solprice/replay.ts FILE...`. The rule is `decide`, when to post is the robot's `isDue`, and what the feed says is the program's own
 * arithmetic (`aggregate`, `limitPrice`). A FILE is a recording of watch.ts (.jsonl), or a fast hour: PREFIX with PREFIX-coinbase.json and so on (evidence/fasthour.py), where stand-ins take the places of sources without a history.
 */
import * as fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { isDue, LANDING_SEC, type LastPost } from "../pushfeed/pusher.ts";
import { aggregate, DEFAULT_PARAMS, limitPrice, type PostRec } from "../rewrite/vendor/companions/pushfeed.js";
import { decide, partBps, type Rule, type Word } from "./decide.ts";
import { SOURCES, type SourceId } from "./sources.ts";

export type Second = Partial<Record<SourceId, Word>>;
/** how a source goes wrong: what it says at second i instead */
export type Fault = (honest: (i: number) => Word | undefined, i: number, now: number) => Word | undefined;
export const FAULTS: Record<string, Fault> = {
  "says 3 % more": (h, i) => { const w = h(i); return w && { ...w, px: w.px * 1.03 }; }, "says 0.4 % more": (h, i) => { const w = h(i); return w && { ...w, px: w.px * 1.004 }; }, "says double": (h, i) => { const w = h(i); return w && { ...w, px: w.px * 2 }; },
  "walks off, 1 bp a second": (h, i) => { const w = h(i); return w && { ...w, px: w.px * (1 + i / 10_000) }; }, "stops": () => undefined,
  "30 s late, and says so": (h, i) => h(i - 30), "60 s late, and says it is new": (h, i, now) => { const w = h(i - 60); return w && { ...w, at: now }; }, "stands still, and says it is new": (h, i, now) => { const w = h(0); return w && { ...w, at: now }; },
};
export interface Set3 { rule: Rule; makers: SourceId[]; moveBps: number; heartbeatSec: number; bandBps?: bigint; /** seconds; mainnet had 0.215 on 30 Dec 2026, and a slower one is kinder */ slotSec?: number; maxAgeSlots?: bigint; /** 2: one of them is off */ robots?: number; /** the third robot stops at this second */ stops?: number }
export interface Said { seconds: number; /** share of seconds in which a robot has a price */ priced: number; /** share in which the feed is no older than its readers allow */ alive: number; /** seconds, the longest without a new feed price */ gap: number; age50: number; age99: number; /** bp between what the robots post and the middle of the honest sources in that second */ off50: number; off99: number; offMost: number; posts: number; /** slots, the feed's greatest age from second 25 on */ oldest: number }
const quant = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))]! : 0; }, middle = (xs: number[]) => quant(xs, 0.5);

/** slots: the risk controller takes no older price (FEED_AGE) */
export const READERS = 100;
export function replay(t0: number, rec: readonly Second[], c: Set3, faults: Partial<Record<SourceId, Fault>> = {}): Said {
  const SLOT = c.slotSec ?? 0.215, ids = Object.keys(SOURCES) as SourceId[], P = { ...DEFAULT_PARAMS, maxAgeSlots: c.maxAgeSlots ?? 75n, bandBps: c.bandBps ?? 50n, confCapBps: BigInt(Math.max(50, c.rule.maxSpreadBps)) }, keys = [0, 1, 2].map(() => ({ key: PublicKey.default, activeFrom: 0n, gen: 1, live: true })), posts: PostRec[] = keys.map(() => ({ price: 0n, conf: 0n, pubTime: 0n, postSlot: 0n, gen: 0 }));
  const last: (LastPost | undefined)[] = [], flying: ({ at: number; rec: PostRec; sec: number } | undefined)[] = [], say = (id: SourceId, i: number, now: number): Word | undefined => { const h = (k: number) => rec[Math.max(0, k)]?.[id], f = faults[id]; return f ? f(h, i, now) : h(i); };
  let feedSlot = 0n, lim = 0n, limSlot = 0n, landed = -1, count = 0, priced = 0, asked = 0; const ages: number[] = [], off: number[] = []; let gap = 0, oldest = 0;
  for (let i = 5; i < rec.length; i++) {
    const now = t0 + i * 1_000, slot = BigInt(Math.floor(i / SLOT)) + 1_000n, sec = BigInt(Math.floor(now / 1_000));
    flying.forEach((f, r) => { if (!f || f.at > i) return; posts[r] = { ...f.rec, postSlot: slot }; last[r] = { price: f.rec.price, atSec: f.sec }; flying[r] = undefined; const a = aggregate(P, slot, sec, keys, posts, feedSlot); if (a) { feedSlot = a.publishSlot; lim = limitPrice(lim, a.price, slot - limSlot); limSlot = slot; if (landed >= 0) gap = Math.max(gap, i - landed); landed = i; } });
    // beats of 2 s, a third of it apart; each robot heard a source 1 or 2 s ago, not the same moment as the others
    for (let r = 0; r < (c.robots ?? 3); r++) if ((i + r) % 2 === 0 && !(r === 2 && i > (c.stops ?? Infinity))) {
      asked++; const v = decide(ids.flatMap((id, n) => { const w = say(id, i - 1 - ((r + n) % 2), now); return w ? [{ ...w, id, group: SOURCES[id].group, maker: c.makers.includes(id) }] : []; }), c.rule, now); if (!("px" in v)) continue; priced++;
      const price = BigInt(Math.round(v.px * 1e6)), pub = BigInt(Math.floor(v.at / 1_000)); if (flying[r] || sec - pub > P.maxAgeSecs - LANDING_SEC || !(isDue(c, price, last[r], Number(sec)).due || (landed >= 0 && slot - feedSlot > P.maxAgeSlots))) continue;
      const honest = ids.flatMap((id) => { const w = rec[i]?.[id]; return w && now - w.at <= c.rule.maxAgeSec * 1_000 ? [w.px] : []; }); if (honest.length) off.push(partBps(v.px, middle(honest)));
      count++; const conf = BigInt(Math.round(((v.high - v.low) / 2) * 1e6)), cap = (price * P.confCapBps) / 10_000n; flying[r] = { at: i + 1, sec: Number(sec), rec: { price, conf: conf < cap ? conf : cap, pubTime: pub, postSlot: 0n, gen: 1 } };
    }
    if (landed >= 0) { ages.push(Number(slot - feedSlot) * SLOT); if (i >= 25) oldest = Math.max(oldest, Number(slot - feedSlot)); }
  }
  if (landed >= 0) gap = Math.max(gap, rec.length - landed); else gap = rec.length;
  const n = rec.length - 5; return { seconds: n, priced: priced / asked, alive: ages.filter((a) => a <= READERS * SLOT).length / n, gap, age50: quant(ages, 0.5), age99: quant(ages, 0.99), off50: quant(off, 0.5), off99: quant(off, 0.99), offMost: quant(off, 1), posts: count, oldest };
}

export function live(file: string): { t0: number; rec: Second[] } {
  const rows = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { t: number; w: Record<string, [number, number]> }), t0 = Math.floor(rows[0]!.t / 1_000) * 1_000, rec: Second[] = [];
  for (const r of rows) rec[Math.floor((r.t - t0) / 1_000)] = Object.fromEntries(Object.entries(r.w).map(([id, [px, at]]) => [id, { px, at }])); for (let i = 1; i < rec.length; i++) rec[i] ??= rec[i - 1]!; return { t0, rec };
}
/** no history: Binance' SOL/USDC stands in for the pools, Bitfinex for Bitstamp, and the middle of all four venues, a second late, for Jupiter and Pyth. A trade counts from when it was made, so a venue where nobody trades grows old */
export function hour(prefix: string): { t0: number; rec: Second[] } {
  const v = ["coinbase", "kraken", "binance", "bitfinex"].map((n) => JSON.parse(fs.readFileSync(`${prefix}-${n}.json`, "utf8")) as { start: number; s: Record<string, [number, number]> }), start = v[0]!.start, rec: Second[] = [], cur: (Word | undefined)[] = []; let was: Word | undefined;
  for (let t = start - 60; t < start + 3_600; t++) {
    v.forEach((x, k) => { const y = x.s[t]; if (y) cur[k] = { px: y[1], at: y[0] * 1_000 }; }); const px = cur.flatMap((w) => (w && t * 1_000 - w.at < 10_000 ? [w.px] : [])).sort((a, b) => a - b), all = px.length ? { px: (px[(px.length - 1) >> 1]! + px[px.length >> 1]!) / 2, at: t * 1_000 } : undefined;
    if (t >= start) rec.push({ ...(cur[0] ? { coinbase: cur[0] } : {}), ...(cur[1] ? { kraken: cur[1] } : {}), ...(cur[2] ? { pools: cur[2] } : {}), ...(cur[3] ? { bitstamp: cur[3] } : {}), ...(was ? { jupiter: was, pyth: was } : {}) }); was = all;
  }
  return { t0: start * 1_000, rec };
}

export const SETS: Record<string, Set3> = Object.fromEntries([50, 100].flatMap((b) => ([["pools+oracles make it", ["pools", "jupiter", "pyth"]], ["all make it", ["pools", "jupiter", "pyth", "coinbase", "kraken", "bitstamp"]]] as [string, SourceId[]][]).map(([n, makers]) => [`${n}, ${b} bp`, { makers, rule: { need: 3, maxSpreadBps: b, maxAgeSec: 10 }, moveBps: 5, heartbeatSec: 10, bandBps: BigInt(b) }])));
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").at(-1)!)) {
  const pc = (x: number) => `${(100 * x).toFixed(1)} %`, f = (x: number) => x.toFixed(1), row = (n: string, s: Said) => console.log(`| ${n} | ${pc(s.priced)} | ${pc(s.alive)} | ${s.gap} | ${f(s.age50)} / ${f(s.age99)} | ${f(s.off50)} / ${f(s.off99)} / ${f(s.offMost)} | ${s.posts} |`);
  for (const file of process.argv.slice(2)) {
    const { t0, rec } = file.endsWith(".jsonl") ? live(file) : hour(file), has = (Object.keys(SOURCES) as SourceId[]).filter((id) => rec.some((r) => r[id]));
    console.log(`\n## ${file.split("/").at(-1)}: ${rec.length} s, sources ${has.join(", ")}`);
    for (const [name, c] of Object.entries(SETS)) {
      console.log(`\n### ${name}\n| what goes wrong | robots have a price | feed young enough | longest gap, s | feed age p50 / p99, s | posted off the honest middle p50 / p99 / most, bp | posts |\n|---|---|---|---|---|---|---|`); row("nothing", replay(t0, rec, c));
      for (const [fault, how] of Object.entries(FAULTS)) { const all = has.map((id) => ({ id, s: replay(t0, rec, c, { [id]: how }) })); const w = (k: (s: Said) => number) => all.reduce((a, b) => (k(b.s) > k(a.s) ? b : a)), least = w((s) => -s.alive), off = w((s) => s.offMost); row(`one ${fault}: least price (${least.id})`, least.s); if (off.id !== least.id) row(`one ${fault}: farthest off (${off.id})`, off.s); }
      row("pools say 3 % more, coinbase stops", replay(t0, rec, c, { pools: FAULTS["says 3 % more"]!, coinbase: FAULTS.stops! })); row("both oracles say 3 % more", replay(t0, rec, c, { jupiter: FAULTS["says 3 % more"]!, pyth: FAULTS["says 3 % more"]! })); row("pools and coinbase say 3 % more", replay(t0, rec, c, { pools: FAULTS["says 3 % more"]!, coinbase: FAULTS["says 3 % more"]! })); row("pools, coinbase and kraken say 3 % more", replay(t0, rec, c, { pools: FAULTS["says 3 % more"]!, coinbase: FAULTS["says 3 % more"]!, kraken: FAULTS["says 3 % more"]! }));
    }
  }
}
