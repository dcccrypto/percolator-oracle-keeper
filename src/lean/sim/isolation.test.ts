// the invariant of docs/lean-user-markets.md on the real keeper wiring and the real liquidator loop, over random worlds (isolation.ts)
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { bankruptVictim, keepersOf, processes, scenario, secs, simulate, type Keepers, type Kind, type Out } from "./isolation.js";
import { SIDE, mkMarket } from "./chain.js";

const N = Number(process.env.WORLDS ?? 16), seeds = Array.from({ length: N }, (_, i) => i + 1);
/** a world is run once, whatever the number of rows that look at it */
const runs = new Map<string, Promise<Out>>(), run = (i: number, users: boolean) => { const k = `${i}:${users}`; let r = runs.get(k); if (!r) runs.set(k, (r = simulate(head, scenario(i, users)))); return r; };
const head = await keepersOf("head", path.join(import.meta.dirname, "../../.."));
/** the wiring of #580 until 23 Dec 2026: one keeper process for both kinds */
const oneProcess: Keepers = { ...head, name: "one process", loadLeanConfig: (m: any, env: any) => { if (!m.userMarkets) return head.loadLeanConfig(m, env); const { userMarkets: u, ...rest } = m; return head.loadLeanConfig({ ...rest, feedRelay: { ...m.feedRelay, markets: [...m.feedRelay.markets, ...u.markets.map((x: any) => ({ ...x, symbol: x.name }))] } }, env); } };

test("relay and user markets are never in one keeper: the config refuses it, and each kind gets its own process", () => {
  const x = scenario(3, true); assert.deepEqual(processes(head, x).map((p) => p.kind), ["relay", "user"]);
  const [r, u] = processes(head, x).map((p) => p.cfg); assert.equal(r.user, undefined); assert.equal(u.relay, null); assert.equal(u.rc, null);
  assert.deepEqual([u.takeoverPortfolios.length, u.liqMode], [0, "bankrupt-only"], "takeover portfolios in the environment are not used on user markets");
  assert.ok(r.takeoverPortfolios.length === 2);
});

test(`I1: ${N} random worlds: what the relay keeper asks and signs is the same, to the millisecond, with and without user markets`, async () => {
  for (const i of seeds) {
    const a = await run(i, false), b = await run(i, true);
    assert.deepEqual(b.relaySent, a.relaySent, `world ${i}`); assert.deepEqual(b.relayCalls, a.relayCalls, `world ${i}: requests`); assert.deepEqual(b.relayWait, a.relayWait, `world ${i}: waits`); assert.equal(b.relayErrors, 0);
    assert.ok(a.relaySent.length > 0, `world ${i} has something to liquidate`);
  }
});

test("the same worlds with one process for both kinds break it (the check has power)", async () => {
  let slower = 0; for (const i of seeds) { const a = await run(i, false), b = await simulate(oneProcess, scenario(i, true)); if (secs(b.relayWait) > secs(a.relayWait) + 1) slower++; }
  assert.ok(slower >= N / 4, `slower in ${slower} of ${N}`);
});

test("a trader with a relay leg and a user leg in one portfolio: the relay leg is served all the same", async () => {
  let n = 0; for (const i of seeds) { const x = scenario(i, true, { mixed: true, kinds: ["left", "stale", "bankrupt"] }); if (!x.both.size) continue; n++; const b = await simulate(head, x); assert.ok(secs(b.relayWait) <= 25, `world ${i}: ${secs(b.relayWait)}`); }
  assert.ok(n >= 3, String(n));
});

test("a relay market that somebody closes: the ticks fail for GONE_MS only, then the other relay legs are served", async () => {
  for (const i of seeds.slice(0, 6)) { const b = await simulate(head, scenario(i, false, { relayGone: true })); assert.ok(b.relayErrors <= 3, `world ${i}: ${b.relayErrors} ticks failed`); assert.ok(secs(b.relayWait) <= 20, `world ${i}: ${secs(b.relayWait)}`); }
});

test("I2: inside the user keeper closed, stale, left and hung markets cost the others at most their own round", async () => {
  for (const i of seeds) { const b = await run(i, true); assert.ok(secs(b.userWait) <= 30, `world ${i}: ${secs(b.userWait)}`); }
});

test("I2: one market with 60 bankrupt legs of large bad debt, 7 others with one small leg each: every market is served before any market's fourth leg", async () => {
  const x = scenario(1, true, { kinds: ["quiet"] as Kind[] }), s = x.st, ms = Array.from({ length: 8 }, (_, i) => mkMarket(40 + i, { buffer: 10n ** 15n })); x.user = ms.map((m) => ({ key: m.key, kind: "bankrupt" as Kind })); x.ops = [];
  for (const m of ms) s.m.set(m.key, m); for (let i = 0; i < 60; i++) { const v = bankruptVictim(s, ms[0], SIDE.LONG, 9_000_000n); s.p.set(v.key, v); } const small = ms.slice(1).map((m) => { const v = bankruptVictim(s, m, SIDE.LONG, 1_000_000n); s.p.set(v.key, v); return v.key; });
  const b = await simulate(head, x, 40_000), sent = b.worlds[1].sent, at = small.map((k) => sent.findIndex((y) => y.victim === k)); assert.ok(at.every((k) => k >= 0), at.join());
  const fourth = sent.map((y, i) => ({ y, i })).filter(({ y }) => y.market === ms[0].key)[3].i; assert.ok(Math.max(...at) < fourth, `${at.join()} against ${fourth}`);
});
