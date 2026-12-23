// The two liquidation health tests against the real programs: src/lean/__fixtures__/portfolio-liq-golden.json holds accounts and what the release percolator.so (leg-v1)
// and the devnet-track one (portfolio-v1) did with them in LiteSVM (scripts/golden/). PORTFOLIO_GOLDEN=<file> runs the same checks on another file, e.g. a large random one.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import {
  DEFAULT_LIQUIDATOR_POLICY, LEAN_ERRORS, SIDE, cloneMkt, clonePfl, decideLiquidation, evaluateLeg, marketState, pendingGainMarkets, portfolioState, simLiquidationBundle, simTakeoverCredit,
  type CoreRules, type MktState, type PflState,
} from "./vendor/percolator-cli/lean/index.js";

interface Out { err: number; postPfl?: string; postMkt?: string }
interface Attempt { pfl: number; market: number; mode: 0 | 1; qty: string; flat: boolean; steps: [number, number][]; blocked: boolean; release: Out; track: Out }
interface Acc { name?: string; key: string; b64: string }
interface Case { name: string; story: string; slot: number; markets: Acc[]; portfolios: Acc[]; liq: Acc; attempts: Attempt[] }
const FILE = process.env.PORTFOLIO_GOLDEN ?? new URL("./__fixtures__/portfolio-liq-golden.json", import.meta.url);
const G = JSON.parse(fs.readFileSync(FILE, "utf8")) as { cases: Case[] };
const CORES: [CoreRules, "release" | "track"][] = [["leg-v1", "release"], ["portfolio-v1", "track"]];
const codeOf = (name: string) => Number(Object.entries(LEAN_ERRORS).find(([, v]) => v === name)![0]);
const buf = (b: string) => Buffer.from(b, "base64");
const load = (c: Case) => ({ markets: new Map(c.markets.map((m) => [m.key, marketState(m.key, buf(m.b64))])), pfls: c.portfolios.map((p) => portfolioState(p.key, buf(p.b64))), liq: portfolioState(c.liq.key, buf(c.liq.b64)), slot: BigInt(c.slot) });
const byName = (n: string) => { const c = G.cases.find((x) => x.name === n); assert.ok(c, `golden case ${n}`); return c; };
/** the port on one golden attempt: program error code (0 = accepted) and the accounts afterwards */
function port(c: Case, a: Attempt, rules: CoreRules) {
  const s = load(c), v = s.pfls[a.pfl], target = c.markets[a.market].key, leg = v.legs.find((l) => l.market === target)!;
  const passed = new Set([target, ...v.legs.filter((l) => l.side !== SIDE.FLAT).map((l) => l.market), ...(a.flat ? pendingGainMarkets(v) : [])]);
  const markets = new Map([...s.markets].filter(([k]) => passed.has(k)));
  const sim = simLiquidationBundle(v, leg.index, markets, s.slot, a.mode, BigInt(a.qty), rules);
  let err = sim.liq.ok ? 0 : codeOf(sim.liq.err!); const m = sim.markets.get(target)!;
  if (!err && a.mode === 1) { const t = simTakeoverCredit(m, clonePfl(s.liq), leg.side, sim.liq.rawClose, s.slot); if (!t.ok) err = codeOf(t.err!); }
  return { sim, err, m, steps: sim.siblings.map((x) => [c.markets.findIndex((k) => k.key === x.market), x.kind === "probe" ? 2 : 0]) };
}

for (const [rules, elf] of CORES) test(`${rules}: the port gives the ${elf} program's answer, code and accounts on every golden attempt`, () => {
  let n = 0; const codes = new Map<number, number>();
  for (const c of G.cases) for (const a of c.attempts) {
    const what = `${c.name} portfolio ${a.pfl} market ${a.market} mode ${a.mode} qty ${a.qty}${a.flat ? "" : " without the pending gain's market"}`, r = port(c, a, rules), want = a[elf];
    assert.deepEqual(r.steps, a.steps, `${what}: sibling steps`);
    if (a.blocked) continue; // a sibling that can be neither refreshed nor probed: nothing to send
    if (r.sim.blocked) { assert.equal(want.err, 122, `${what}: the port does not send it (${r.sim.blocked})`); continue; }
    assert.equal(r.err, want.err, `${what}: error code`);
    n++; codes.set(want.err, (codes.get(want.err) ?? 0) + 1);
    if (want.err) continue;
    const drop = (p: PflState) => ({ ...p, legs: p.legs.filter((l) => l.side !== SIDE.FLAT || l.posPnl > 0n).map((l) => (l.side === SIDE.FLAT ? { market: l.market, posPnl: l.posPnl } : l)) });
    assert.deepEqual(drop(r.sim.portfolio), drop(portfolioState(r.sim.portfolio.key, buf(want.postPfl!))), `${what}: victim afterwards`);
    assert.deepEqual(r.m, marketState(r.m.key, buf(want.postMkt!)), `${what}: market afterwards`);
  }
  assert.ok(n > 50 && (codes.get(0) ?? 0) > 20 && (codes.get(116) ?? 0) > 10, `${n} attempts, by code ${JSON.stringify([...codes])}`);
});

for (const [rules, elf] of CORES) test(`${rules}: the keeper decides to liquidate exactly the legs the ${elf} program lets go, in the mode it accepts`, () => {
  const pol = { ...DEFAULT_LIQUIDATOR_POLICY, takeover: true, rules }; let yes = 0, no = 0;
  for (const c of G.cases) { const s = load(c); s.pfls.forEach((p, i) => { for (const l of p.legs) {
    if (l.side === SIDE.FLAT || l.rawBasis === 0n) continue;
    const mi = c.markets.findIndex((m) => m.key === l.market), full = c.attempts.filter((a) => a.pfl === i && a.market === mi && a.qty === "0" && a.flat && !a.blocked), e = evaluateLeg(p, l.index, s.markets, s.slot, rules), d = decideLiquidation(e, s.markets.get(l.market)!, pol);
    const what = `${c.name} portfolio ${i} market ${mi}: ${d.action} mode ${d.mode} (${d.reason})`;
    if (d.action === "liquidate") { yes++; assert.equal(full.find((a) => a.mode === d.mode)?.[elf].err, 0, `${what}; program: ${JSON.stringify(full.map((a) => [a.mode, a[elf].err]))}`); }
    else if (!e.blocked) { no++; assert.ok(full.every((a) => a[elf].err !== 0), `${what}, but the program accepts one`); }
  } }); }
  assert.ok(yes > 10 && no > 5, `${yes} liquidated, ${no} left`);
});

const only = process.env.PORTFOLIO_GOLDEN ? { skip: "another golden file" } : {};
const verdicts = (name: string, elf: "release" | "track", mode: 0 | 1 = 1) => { const c = byName(name); return c.attempts.filter((a) => a.pfl === 0 && a.mode === mode && a.qty === "0" && a.flat).map((a) => a[elf].err); };

test("the golden file holds the cases the rule turns on, with the program's own answers", only, () => {
  assert.deepEqual(["below", "at", "above"].map((x) => verdicts(`single-${x}-mm`, "track")), [[0], [116], [116]], "one atom around MM");
  assert.deepEqual(["below", "at", "above"].map((x) => verdicts(`hedge-${x}-half-mm`, "track")[0]), [0, 116, 116], "one atom around floor(MM / 2)");
  assert.deepEqual(["below", "at", "above"].map((x) => verdicts(`hedge-${x}-half-mm`, "release")[0]), [0, 0, 0]);
  assert.deepEqual(verdicts("sibling-under-its-mm", "track"), [116, 0], "only the leg under its own MM goes");
  assert.deepEqual(["at", "past"].map((x) => verdicts(`stale-sibling-gain-${x}-staleness`, "track")[0]), [116, 0]);
  assert.deepEqual(["unpaid-gain-bankrupt-loser-no-buffer", "unpaid-gain-after-mode0-no-buffer"].map((x) => verdicts(x, "track")[0]), [116, 0], "refused, the losing side settled, accepted");
  assert.deepEqual(["unpaid-gain-bankrupt-loser-buffer-pays", "unpaid-gain-after-mode0-buffer-pays", "hedge-gain-backed-by-refresh"].map((x) => verdicts(x, "track")[0]), [116, 116, 116], "a gain that can be paid keeps the portfolio healthy");
  const flat = byName("closed-leg-pending-gain-under").attempts.filter((a) => !a.flat); assert.ok(flat.length && flat.some((a) => a.track.err === 122) && flat.every((a) => a.release.err !== 122), "a closed leg's pending gain needs its market, on the track only");
});

test("settling the losing side: the port turns the refused state into the program's next one", only, () => {
  const a = byName("unpaid-gain-bankrupt-loser-no-buffer"), b = byName("unpaid-gain-after-mode0-no-buffer"), s = load(a), t = load(b), loser = s.pfls[1], leg = loser.legs[0];
  const r = simLiquidationBundle(loser, leg.index, s.markets, s.slot, 0, 0n, "portfolio-v1"); assert.ok(r.liq.ok);
  const mk = new Map([...s.markets].map(([k, m]): [string, MktState] => [k, r.markets.get(k) ?? cloneMkt(m)])); assert.deepEqual(mk, t.markets);
  const before = evaluateLeg(s.pfls[0], 0, s.markets, s.slot, "portfolio-v1"), after = evaluateLeg(s.pfls[0], 0, mk, s.slot, "portfolio-v1");
  assert.equal(before.liq.err, "positionHealthy"); assert.ok(before.liq.port!.gains.length === 1 && before.liq.port!.gains[0].market === leg.market); assert.ok(after.liq.ok && after.takeoverOnly && after.liq.port!.gains.length === 0);
});
