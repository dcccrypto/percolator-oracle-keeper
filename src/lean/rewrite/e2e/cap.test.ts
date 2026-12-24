/** LEAN_USER_CAP_USD holds on what is really bought: whatever the price does until a takeover lands, with several portfolios at once, and while the fate of a takeover is not known (council 24 Dec, r1, F3). */
import test from "node:test";
import assert from "node:assert/strict";
import { U, World, core, missing, mkt, type Trader } from "./world.js";

const skip = missing, CAP = 1_000n * U, ops = (w: World, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op));
const held = (w: World, market: { toBase58(): string }, t: Trader[]) => { const m = w.M(market as any); return t.reduce((s, x) => s + w.P(x).legs.filter((l) => mkt(l) === market.toBase58()).reduce((a, l) => a + (l.rawBasis * m.markPrice) / U, 0n), 0n); };
async function stage(n: number) { const w = new World(), l = w.launch(w.feed("MEME", 100n * U)), maker = w.trader(9_000_000n * U), takers = Array.from({ length: n }, () => w.taker(100_000n * U)), k = w.keeper({ userTakers: takers.map((t) => t.pfl), env: { LEAN_USER_CAP_USD: "1000" } }); await w.run(k, 30_000, () => w.M(l.market).markPrice > 0n); return { w, l, maker, takers, k }; }

for (const n of [1, 2, 4]) test(`${n} takeover portfolio(s) and as many equal traders below their margin in the same second: at most $1,000 in all`, { skip }, async (c) => {
  const { w, l, maker, takers, k } = await stage(n), victims = Array.from({ length: n }, () => w.trader(12_000n * U)); for (const v of victims) w.trade(l.market, v, maker, 1_137n * U); await w.run(k, 10_000); w.post(l.feed, 93_700_000n); let most = 0n;
  await w.run(k, 200_000, () => { const h = held(w, l.market, takers); if (h > most) most = h; return false; }); c.diagnostic(`most held: $${Number(most) / 1e6}, ${ops(w, "percolator:15").length} takeovers`); assert.ok(most <= CAP, `$${Number(most) / 1e6}`); assert.ok(ops(w, "percolator:15").length > 0, "nothing was taken at all"); assert.equal(w.landed.filter((x) => !x.ok).length, 0, JSON.stringify(w.landed.filter((x) => !x.ok).map((x) => x.err))); assert.equal(w.conserved(), 0n);
});
test("one trader of any size, one portfolio: what lands is at most $1,000", { skip }, async (c) => {
  const out: string[] = []; for (const [size, extras] of [[1_137n, [0n, 12n, 24n, 60n]], [3_000n, [24n, 48n]], [9_000n, [20n, 22n, 24n, 40n]], [30_000n, [30n, 34n]]] as const) for (const extra of extras) {
    const { w, l, maker, takers, k } = await stage(1), v = w.trader((size * U * 105n) / 10n + (extra * U * size) / 1000n); w.trade(l.market, v, maker, size * U); await w.run(k, 10_000); w.post(l.feed, 93_700_000n); let most = 0n; await w.run(k, 200_000, () => { const h = held(w, l.market, takers); if (h > most) most = h; return false; });
    out.push(`$${size * 100n}+${extra}: $${(Number(most) / 1e6).toFixed(0)}`); assert.ok(most <= CAP, out.at(-1)); assert.equal(w.conserved(), 0n);
  } c.diagnostic(out.join(", "));
});
test("a takeover whose fate is not known counts in full: no second one goes over the limit while the first can still land", { skip }, async (c) => {
  const { w, l, maker, takers, k } = await stage(3), victims = Array.from({ length: 3 }, () => w.trader(12_000n * U)); for (const v of victims) w.trade(l.market, v, maker, 1_137n * U); await w.run(k, 10_000);
  // the node takes them, nobody hears of them for 100 slots, then all land
  w.lag = 100; w.fault = (m, a) => { if (m === "sendTransaction" && !a[1]?.skipPreflight) { const lag = w.lag; w.lag = 1; try { return w.accept(a[0]); } finally { w.lag = lag; } } return undefined; }; w.post(l.feed, 93_700_000n); let most = 0n;
  await w.run(k, 400_000, () => { const h = held(w, l.market, takers); if (h > most) most = h; return false; }); c.diagnostic(`most held: $${Number(most) / 1e6}, ${ops(w, "percolator:15").length} takeovers`); assert.ok(ops(w, "percolator:15").length > 0); assert.ok(most <= CAP, `$${Number(most) / 1e6}`); assert.equal(w.conserved(), 0n); void core;
});
