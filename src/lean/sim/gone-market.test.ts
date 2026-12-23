// one served market whose account is not there (closed, or not shown by the node yet) must not stop the liquidation of the others: after GONE_MS it is left out as if discovery had dropped it;
// until then nothing differs from a liquidator without that rule
import { test } from "node:test";
import assert from "node:assert/strict";
import { BTC0, SIDE, fixtureVictim, move, newKey, openLeg, resetKeys, shavedVictim, taker, type MktState } from "./chain.js";
import { add, fixtureMarkets, ghostOi } from "./replay.js";
import { std } from "./invariants.js";
import { World, type Rev, type WorldOpt } from "./world.js";
import { LeanLiquidator } from "../liquidation.js";
import { txDefaults } from "../tx.js";
import { laneOf } from "../keepalive-fetch.js";
import { PublicKey } from "@solana/web3.js";

const rev: Rev = { name: "head", LeanLiquidator, txDefaults, laneOf };
/** two markets, a long at risk on the first, a takeover portfolio; `extra` served keys come first in the list */
const setup = (extra: string[] = [], o: Partial<WorldOpt> = {}) => {
  resetKeys(); const [s, a, b] = fixtureMarkets(), v = fixtureVictim(a, SIDE.LONG), P = taker(); add(s, v, P);
  return { s, a, b, v, P, w: new World({ rev, st: s, takers: [P.key], net: std(), sampleMs: 400, served: [...extra, a.key, b.key], ...o }) };
};
const says = (w: World, k: string) => { const h = w.l.health(2_000); return { code: h.code, named: h.reasons.some((r: string) => r.includes(k.slice(0, 8)) || /not a Market/.test(r)) }; };

/** the same world with the rule switched off: a market that does not show fails every tick until discovery drops it */
const without = async <T>(f: () => Promise<T>): Promise<T> => { const was = LeanLiquidator.GONE_MS; LeanLiquidator.GONE_MS = Infinity; try { return await f(); } finally { LeanLiquidator.GONE_MS = was; } };
/** hide markets from every node's answers: `hide(ms, n)` names those missing from the n-th read of the first served market and from every read until the next one */
const holes = (w: World, hide: (ms: number, n: number) => string[]) => {
  const c = (w as any).conn.bind(w), first = (w as any).o.served[0]; let n = 0, gone = new Set<string>();
  (w as any).conn = (g: number) => { const k = c(g), read = k.getMultipleAccountsInfoAndContext; k.getMultipleAccountsInfoAndContext = async (ks: PublicKey[], cfg: unknown) => { if (ks.some((q) => q.toBase58() === first)) gone = new Set(hide(w.clk.ms, n++)); const r = await read(ks, cfg); ks.forEach((q, i) => { if (gone.has(q.toBase58())) r.value[i] = null; }); return r; }; return k; };
};
/** everything the keeper did: what it signed, every line it logged, its requests, its failed ticks */
const all = (w: World) => JSON.stringify([w.sent, w.lines, w.cnt, w.l.stats], (_k, v) => (typeof v === "bigint" ? String(v) : v));
const GRACE = LeanLiquidator.GONE_MS / 1000;

test("a served market that is closed: the leg on the other market waits GONE_MS longer than without it, not until discovery drops it, and health names the closed one", async () => {
  const base = setup(); await base.w.run(20_000); const t0 = base.w.at(base.v.key)!; assert.ok(t0 < 5);
  const gone = newKey(), x = setup([gone]); await x.w.run(20_000);
  assert.ok(x.w.at(x.v.key)! <= t0 + GRACE + 1, `${x.w.at(x.v.key)} s, ${t0} s without it`);
  assert.deepEqual(says(x.w, gone), { code: 1, named: true }); assert.equal(x.w.l.stats.staleMarkets, 1);
  x.w.l.setTargets([x.a, x.b].map((m, i) => ({ symbol: `N${i}`, key: new PublicKey(m.key) }))); assert.equal(says(x.w, gone).named, false); // discovery drops it: the alarm goes with it
});

test("a market closes while a leg on another one falls at risk: health names it in every tick from then on", async () => {
  const seen: boolean[] = [], { w, v, s, b }: ReturnType<typeof setup> = setup([], { onTick: () => { if (w.clk.ms > 12_000) seen.push(says(w, b.key).named && w.l.stats.staleMarkets === 1); } } as any);
  s.p.delete(v.key); w.op(8_000, (q) => { q.m.delete(b.key); }); w.op(8_400, (q) => add(q, v)); await w.run(60_000);
  assert.ok(w.at(v.key) !== null && w.at(v.key)! < 45, String(w.at(v.key))); assert.ok(seen.length > 10 && seen.every(Boolean));
});

test("a new market that no node shows yet: the others wait GONE_MS, the alarm ends when it shows, and its own legs are served then", async () => {
  resetKeys(); const [s, a, b] = fixtureMarkets(), v = fixtureVictim(a, SIDE.LONG), v2 = fixtureVictim(b, SIDE.LONG), late = s.m.get(b.key)!; s.m.delete(b.key); add(s, v, taker()); const P = [...s.p.values()].at(-1)!;
  const w = new World({ rev, st: s, takers: [P.key], net: std(), sampleMs: 400, served: [a.key, b.key] });
  w.op(12_000, (q) => { q.m.set(b.key, { ...late }); add(q, v2); }); await w.run(60_000);
  assert.ok(w.at(v.key)! < 5 + GRACE, String(w.at(v.key))); assert.ok(w.at(v2.key) !== null, "the leg on the new market"); assert.equal(says(w, b.key).named, false); assert.ok(w.lines.some((l) => /oracle is fresh again/.test(l)));
});

test("no served market shows: a wrong program or a broken node; the ticks fail for as long as that lasts and health is down", async () => {
  const { w, v } = setup(); holes(w, () => (w as any).o.served); await w.run(20_000);
  assert.equal(w.l.stats.tickErrors, w.l.stats.ticks); assert.ok(w.l.stats.ticks > 5); assert.equal(w.at(v.key), null); assert.equal(w.l.health(2_000).code, 2);
});

test("an account of another kind at a served key counts as not there", async () => {
  const { w, v, b } = setup(), c = (w as any).conn.bind(w); (w as any).conn = (g: number) => { const k = c(g), read = k.getMultipleAccountsInfoAndContext; k.getMultipleAccountsInfoAndContext = async (ks: PublicKey[], cfg: unknown) => { const r = await read(ks, cfg); ks.forEach((q, i) => { if (q.toBase58() === b.key && r.value[i]) r.value[i] = { ...r.value[i], owner: PublicKey.default }; }); return r; }; return k; };
  await w.run(20_000); assert.ok(w.at(v.key)! < 5 + GRACE, String(w.at(v.key))); assert.equal(says(w, b.key).named, true);
});

test("our lost transaction on a market that no read shows keeps its size: the portfolio gives way to a leg of half that size, not to a small one, which would make the large one fail", async () => {
  for (const [side, len] of [["small", 5_000], ["small", 25_000], ["same", 25_000]] as const) {
    resetKeys(); const [s, a, b] = fixtureMarkets(), P = taker(200_000_000_000n), big = fixtureVictim(b, SIDE.LONG), other = fixtureVictim(a, side === "small" ? SIDE.SHORT : SIDE.LONG); add(s, big, P);
    const w = new World({ rev, st: s, takers: [P.key], net: { ...std(), land: (t: any, _n: number, ms: number) => (t.liq?.victim === big.key && ms < 19_500 ? null : 2) }, sampleMs: 400, served: [a.key, b.key], keeper: { discoverMs: 1_000 } } as any);
    w.op(4_000, (q) => add(q, other)); for (let t = 16_000; t < 60_000; t += 1_000) w.op(t, (q) => move(q, b.key, -25n));
    holes(w, () => (w.clk.ms > 9_000 && w.clk.ms < 9_000 + len ? [b.key] : [])); await w.run(60_000); const what = `${side} ${len}: other ${w.at(other.key)} big ${w.at(big.key)} failed ${w.cnt.landRefused} bad debt ${w.badDebtBooked()}`;
    if (side === "small") { assert.equal(w.cnt.landRefused, 0, what); assert.equal(w.badDebtBooked(), 0, what); assert.ok(w.at(big.key)! < 25, what); assert.ok(w.at(other.key)! > w.at(big.key)!, what); }
    else assert.ok(w.at(other.key)! < 9 + GRACE + 5, what);
  }
});

// ---- the two halves of the rule
/** five markets, one or two portfolios, legs that fall at risk for 30 s; the market of the first leg may swallow its takeover. `hide` gets the served keys but the first */
const random = (i: number) => {
  let x = i * 7919; const r = () => { x = (x * 48271) % 2147483647; return x / 2147483647; }, int = (n: number) => Math.floor(r() * n);
  resetKeys(); const [s, a, b] = fixtureMarkets(), ms = [a, b, ...[2, 3, 4].map((j) => { const c = { ...BTC0, key: newKey(), marketId: BTC0.marketId + 1000n * BigInt(j) }; s.m.set(c.key, c); return c; })];
  const P = Array.from({ length: 1 + int(2) }, () => taker(200_000_000_000n)), land = 2 + int(8), swallow = int(3) === 0; if (int(2)) openLeg(s, P[0], ms[2], SIDE.LONG, 1_000n); add(s, ...P);
  const vs = Array.from({ length: 8 + int(12) }, () => ({ v: fixtureVictim(ms[int(5)], SIDE.LONG, int(6)), at: 1_000 + int(30_000) })), dead = vs[0].v.key;
  const w = new World({ rev, st: s, takers: P.map((p) => p.key), net: { ...std(), land: (t: any) => (swallow && t.liq?.victim === dead ? null : land) }, sampleMs: 400, served: ms.map((m) => m.key), keeper: { discoverMs: 1_000 } } as any);
  for (const { v, at } of vs) w.op(at, (q) => add(q, v)); return { w, ms, vs, int };
};

test("random worlds: as long as no market is missing for GONE_MS in a row, everything the keeper does is what it does without the rule", async () => {
  let hidden = 0, sent = 0; const N = 10, first = Number(process.env.WORLD_FROM ?? 1);
  for (let i = first; i < first + N; i++) {
    const go = async () => {
      const { w, ms, int } = random(i), plan = ms.slice(1).map((m) => ({ k: m.key, every: int(3) ? 0 : 2 + int(3), spans: Array.from({ length: int(4) }, (_, j) => { const from = 1_000 + j * 12_000 + int(8_000); return [from, from + 200 + int(2_300)]; }) }));
      holes(w, (t, n) => { const g = plan.filter((p) => (p.every ? n % p.every === 0 : p.spans.some(([f, e]) => t >= f && t < e))).map((p) => p.k); hidden += g.length; return g; });
      await w.run(60_000); sent += w.sent.length; return all(w);
    };
    const a = await go(), b = await without(go); assert.equal(a, b, `world ${i}`);
  }
  assert.ok(hidden > N * 20 && sent > N * 10, `${hidden} ${sent}`);
});

test("random worlds: a market missing for longer is treated as if discovery had dropped it after GONE_MS: the same legs are served, each as soon, up to a place in the queue, and nothing more fails on chain", async () => {
  let served = 0, better = 0; const N = 10, first = Number(process.env.WORLD_FROM ?? 1);
  for (let i = first; i < first + N; i++) {
    const from = 4_000 + (i * 1_700) % 16_000, go = async (drop: boolean) => {
      const { w, ms, vs } = random(i), out = ms[1 + (i % 4)].key;
      if (drop) w.clk.at(w.clk.t0 + from + LeanLiquidator.GONE_MS + 400, () => w.l.setTargets(ms.filter((m) => m.key !== out).map((m) => ({ symbol: m.key.slice(0, 4), key: new PublicKey(m.key) }))));
      holes(w, (t) => (t >= from ? [out] : [])); await w.run(75_000);
      return { at: vs.filter((x) => x.v.legs[0].market !== out).map((x) => w.at(x.v.key)), failed: w.cnt.landRefused };
    };
    const mine = await go(false), dropped = await go(true), live = await without(() => go(false));
    const sum = (x: (number | null)[]) => x.reduce((q: number, t) => q + (t ?? 75), 0);
    assert.ok(sum(mine.at) <= sum(dropped.at) * 1.05 + 3, `world ${i}: ${sum(mine.at).toFixed(1)} s in all, ${sum(dropped.at).toFixed(1)} s when discovery drops it`); assert.ok(mine.failed <= dropped.failed, `world ${i}: ${mine.failed} failed on chain, ${dropped.failed}`);
    served += mine.at.filter((t) => t !== null).length; if (sum(live.at) > sum(mine.at) + 20) better++;
  }
  assert.ok(served > N * 5, String(served)); assert.ok(better > N / 2, `without the rule the others wait much longer in ${better} of ${N} worlds`);
});
