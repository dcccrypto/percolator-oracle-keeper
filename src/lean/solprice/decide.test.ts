import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, partBps, type Rule, type Voice, type Word } from "./decide.ts";
import { SolPrices } from "./prices.ts";
import { Away, SOURCES, Unsure, type SourceId } from "./sources.ts";

const RULE: Rule = { need: 3, maxSpreadBps: 100, maxAgeSec: 10 }, T = 1_800_000_000_000, MAKERS = ["pools", "jupiter", "pyth"], IDS = (Object.keys(SOURCES) as SourceId[]).filter((id) => !SOURCES[id].dex);
/** [price, seconds old] or a price */
type Px = number | [number, number];
const voices = (px: Partial<Record<SourceId, Px>>): Voice[] => Object.entries(px).map(([id, v]) => {
  const [p, age] = Array.isArray(v) ? v : [v, 0]; return { id, px: p, at: T - age * 1_000, group: SOURCES[id as SourceId].group, maker: MAKERS.includes(id) };
});
const of = (px: Partial<Record<SourceId, Px>>) => { const v = decide(voices(px), RULE, T); return "no" in v ? v.no : v.px; };
const ALL = { pools: 60, jupiter: 60.02, pyth: 60.04, coinbase: 60.01, kraken: 60.03, bitstamp: 60.05 };

test("the price is the middle of the makers, as old as the oldest of them; a witness never moves it", () => {
  const v = decide(voices({ ...ALL, pools: [60, 4] }), RULE, T); assert.ok("px" in v);
  assert.deepEqual([v.px, v.at, v.low, v.high, v.agree.length], [60.02, T - 4_000, 60, 60.04, 6]);
  for (const k of [60.3, 59.8]) assert.equal(of({ ...ALL, coinbase: k, kraken: k }), 60.02);
});
test("any one source may lie as it likes, stop or be late: the price stays between the honest makers", () => {
  for (const id of IDS) for (const bad of [0.0001, 30, 59.7, 60.5, 61.9, 120, 1e9, [60, 11], undefined] as (Px | undefined)[]) {
    const x: Partial<Record<SourceId, Px>> = { ...ALL, [id]: bad }; if (bad === undefined) delete x[id];
    const p = of(x); assert.ok(typeof p === "number" && p >= 60 && p <= 60.04, `${id} ${bad}: ${p}`);
  }
});
test("two may be wrong while three independent ones agree", () => {
  assert.equal(of({ ...ALL, coinbase: 62 }), 60.02); assert.equal(of({ ...ALL, pools: 62, coinbase: 62 }), "one_alone", "one root against two and two: none");
  const { pyth: _pyth, ...rest } = ALL; assert.equal(typeof of({ ...rest, kraken: 70 }), "number");
});
test("Jupiter and Pyth are one voice: when their one root lies there is no price", () => {
  assert.equal(of({ ...ALL, jupiter: 65, pyth: 65 }), "few_agree");
  assert.equal(of({ jupiter: 60, pyth: 60, pools: 60 }), "few_agree", "two groups are not three");
});
test("no price from one maker, from two makers that differ, from half against half, from nobody", () => {
  assert.equal(of({ pools: 60, coinbase: 60, kraken: 60, bitstamp: 60 }), "few_makers"); assert.equal(of({}), "few_makers");
  assert.equal(of({ ...ALL, jupiter: NaN, pyth: Infinity, pools: -1 }), "few_makers");
  assert.equal(of({ pools: 60, jupiter: 63, coinbase: 60, kraken: 60, bitstamp: 60 }), "few_agree");
  assert.equal(of({ pools: 60.9, jupiter: 60, coinbase: 60.3, kraken: 60.3, bitstamp: 60.3 }), "few_agree", "each within 1 % of the mean, and not of each other"); assert.equal(typeof of({ pools: 60.5, jupiter: 60, coinbase: 60, kraken: 60 }), "number");
  assert.equal(of({ pools: 60, jupiter: 60, kraken: 60, pyth: 66, coinbase: 65, bitstamp: 65 }), "most_differ");
});
test("a time from the future is no time, and a word lives for maxAgeSec: a clock of ours that is wrong gives no price", () => {
  const at = (now: number, ahead = 0) => { const v = decide(voices(ALL).map((x) => ({ ...x, at: x.at + ahead })), RULE, now); return "no" in v ? v.no : v.px; };
  assert.equal(at(T, 5_000), "few_makers"); assert.equal(at(T + 10_001), "few_makers"); assert.equal(at(T + 10_000), 60.02);
});
test("30,000 random worlds: with fewer than three lying groups every price is within the limit of an honest source", () => {
  let seed = 7, priced = 0; const r = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647), groups = [...new Set(IDS.map((i) => SOURCES[i].group))];
  for (let n = 0; n < 30_000; n++) {
    const from = Math.floor(r() * groups.length), liars = Array.from({ length: Math.floor(r() * 3) }, (_, k) => groups[(from + k * (1 + Math.floor(r() * 3))) % groups.length]!), lie = 100 * (1 + (r() - 0.5) * 0.08), all = r() < 0.5, honest: number[] = [];
    const v = IDS.flatMap((id): Voice[] => {
      if (r() < 0.2) return []; const { group } = SOURCES[id], bad = liars.includes(group), px = !bad ? 100 * (1 + (r() - 0.5) * 0.004) : r() < 0.7 ? lie : 100 * (1 + (r() - 0.5) * 0.08);
      if (!bad) honest.push(px); return [{ id, px, at: T, group, maker: all || MAKERS.includes(id) }];
    });
    const d = decide(v, RULE, T); if (!("px" in d)) continue;
    priced++; assert.ok(honest.some((h) => partBps(h, d.px) <= 100.0001 || partBps(d.px, h) <= 100.0001), JSON.stringify({ v, d }));
  }
  assert.ok(priced > 10_000, `${priced}`);
});
test("the robot's view: nothing from one source alone, no word that goes back in time, a source that is off is told once", async () => {
  const clock = { t: T }, lines: string[] = [], px: Record<string, number> = { ...ALL }, at: Record<string, number> = {};
  const p = new SolPrices({ now: () => clock.t, sleep: async () => {}, log: (l) => lines.push(l) }, "SOL-USD", RULE, IDS.map((id) => ({ maker: MAKERS.includes(id), source: { id, read: async () => ({ px: px[id]!, at: at[id] ?? clock.t }) } })));
  assert.equal(p.mean("SOL-USD"), undefined); await p.round();
  assert.equal(p.mean("SOL-USD")!.px, 60.02); assert.equal(p.mean("OTHER"), undefined); assert.equal(p.last(), undefined); assert.equal(p.sources().filter((s) => s.used).length, 3);
  at.pyth = at.jupiter = T - 9_000; px.pyth = px.jupiter = 60.3; await p.round(); assert.equal(p.mean("SOL-USD")!.px, 60.02, "an older word came later");
  delete at.pyth; delete at.jupiter; px.pyth = ALL.pyth; px.jupiter = ALL.jupiter; px.kraken = 66; for (let i = 0; i < 70; i++) { clock.t += 1_000; await p.round(); }
  assert.equal(lines.filter((l) => /ALERT source kraken is \d+ bp away/.test(l)).length, 1); px.kraken = 60; await p.round(); assert.ok(lines.includes("source kraken is back"));
  const h = JSON.parse(p.health()); assert.deepEqual([h.price, h.sources.kraken.maker], [60.02, false]);
  clock.t += 11_000; assert.equal(p.mean("SOL-USD"), undefined); assert.equal(JSON.parse(p.health()).no, "few_makers");
});
test("a source that answers that it has no price now takes back what it said before: no old price is made of it, and it stops nobody else", async () => {
  const clock = { t: T }, now: Partial<Record<SourceId, Word | Error>> = {}, p = new SolPrices({ now: () => clock.t, sleep: async () => {}, log: () => {} }, "SOL-USD", RULE, IDS.map((id) => ({ maker: MAKERS.includes(id), source: { id, read: async () => { const w = now[id]!; if (w instanceof Error) throw w; return w; } } })));
  const say = (px: number, ids: SourceId[], unsure: SourceId[], away: SourceId[] = []) => { for (const id of ids) now[id] = { px, at: clock.t }; for (const id of unsure) now[id] = new Unsure(); for (const id of away) now[id] = new Away(503); };
  say(100, IDS, []); await p.round(); assert.equal(p.mean("SOL-USD")!.px, 100);
  // 5 % down: Jupiter still says the price of before, Pyth is not sure, one exchange is in an auction and one has a wide book
  clock.t += 2_000; say(95, ["pools", "kraken"], ["pyth", "coinbase", "bitstamp"]); await p.round(); assert.equal(p.mean("SOL-USD"), undefined, "nothing of before");
  say(95, ["jupiter"], []); await p.round(); assert.equal(p.mean("SOL-USD")!.px, 95, "three that are there and agree");
  // back, but with an answer from before; then one that is only not reached: its word lives on
  now.pyth = { px: 100, at: T - 1_000 }; await p.round(); assert.ok(!p.voices().some((v) => v.id === "pyth")); clock.t += 1_000; say(95, IDS, []); await p.round(); say(95, [], [], ["pyth"]); await p.round(); assert.ok(p.voices().some((v) => v.id === "pyth"));
});
test("one root alone, against venues that are apart, does not carry the price away from the middle of the others", () => {
  assert.equal(of({ pools: 100, jupiter: 101.55, pyth: 101.55, coinbase: 100.55, kraken: 100.55, bitstamp: 100 }), "one_alone");
  let seed = 11, priced = 0, most = 0; const r = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647), groups = [...new Set(IDS.map((i) => SOURCES[i].group))], middle = (x: number[]) => { const s = [...x].sort((a, b) => a - b); return (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2; };
  for (let n = 0; n < 40_000; n++) {
    const liar = groups[Math.floor(r() * groups.length)]!, lie = 100 * (1 + (r() - 0.5) * 0.05), honest = new Map<string, number[]>();
    const v = IDS.flatMap((id): Voice[] => { if (r() < 0.1) return []; const { group } = SOURCES[id], px = group === liar ? lie : 100 * (1 + (r() - 0.5) * 0.012); if (group !== liar) honest.set(group, [...(honest.get(group) ?? []), px]); return [{ id, px, at: T, group, maker: MAKERS.includes(id) }]; });
    const d = decide(v, RULE, T); if ("px" in d) { priced++; most = Math.max(most, partBps(d.px, middle([...honest.values()].map(middle)))); }
  }
  assert.ok(priced > 20_000, `${priced}`); assert.ok(most <= 100.0001, `${most} bp from the middle of the honest ones`);
});
