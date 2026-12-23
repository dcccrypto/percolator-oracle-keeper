// The liquidator core against the simulator (src/lean/sim): the real LeanLiquidator, its own run() loop, its own reads / simulations / sends, on a virtual clock, against nodes that lag
// and a program that accepts or refuses every transaction with the vendored arithmetic. Three parts:
//   1. every invariant case (sim/invariants.ts CASES: the findings of keeper#571 rounds 1-5 and what came after) as one test each, then random worlds;
//   2. rows of the keeper#571 test file that are not already a case;
//   3. the parts the simulator cannot show: journal formats, a read too old to correct, configuration.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair, Transaction } from "@solana/web3.js";
import { loadLeanConfig } from "./config.ts";
import * as mod from "./liquidation.ts";
import { laneOf } from "./keepalive-fetch.ts";
import { buildLeanRpc } from "./rpc.ts";
import { txDefaults } from "./tx.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";
import { CASES, crashFuzz, randomWorlds, std } from "./sim/invariants.ts";
import { World, type Rev, type WorldOpt } from "./sim/world.ts";
import { BANK, SIDE, STATUS, fixtureVictim, flat, mkMarket, mkState, move, openLeg, payerKey, resetKeys, shavedVictim, taker, two, type PflState, type State } from "./sim/chain.ts";
import { add, fixtureMarkets, longs, need, relayish } from "./sim/replay.ts";

const saved = { ...txDefaults };
test.after(() => { Object.assign(txDefaults, saved); });
const rev: Rev = { name: "head", LeanLiquidator: mod.LeanLiquidator, txDefaults, laneOf }, { LONG, SHORT } = SIDE;
const W = (st: State, takers: PflState[], o: Partial<WorldOpt> = {}) => new World({ rev, st, takers: takers.map((p) => p.key), net: std(), ...o });

// ---- 1
for (const c of CASES) test(`${c.id} [${c.from}]`, async () => { resetKeys(); const r = await c.run(rev); assert.ok(r.ok, `${r.got} <- ${r.bad.join("; ")}`); });
test("60 random worlds: no second live signature, no silent wait, nothing servable left", async () => { const z = await randomWorlds(rev, 60, 7); assert.deepEqual(z.broken, []); assert.equal(z.doubleLive, 0); });
test("40 worlds of crashes, dropped forks, late confirmations and outages: never a second signature that could land, nothing servable left", async () => { const z = await crashFuzz(rev, 40, 1); assert.ok(z.crashes > 60 && z.signatures > 80, JSON.stringify(z)); assert.deepEqual([z.doubleLive, z.afterLanding, z.servableLeft], [0, 0, 0]); });

// ---- 2
test("both sides at risk on two markets, one long and one short portfolio: four legs, each into its own side", async () => {
  resetKeys(); const [s, a, b] = fixtureMarkets(), vs = [fixtureVictim(a, LONG), fixtureVictim(a, SHORT, 6), fixtureVictim(b, LONG), fixtureVictim(b, SHORT, 6)], L = taker(), H = taker(); add(s, ...vs, L, H);
  const w = await W(s, [H, L], { sides: { [L.key]: "long", [H.key]: "short" } }).run(20_000);
  assert.deepEqual(w.served.map((x) => [x.victim, x.to]).sort(), vs.map((v) => [v.key, v.legs[0].side === LONG ? L.key : H.key]).sort());
});
test("a side without capital: that side is named in the log and in health, the other side is served at once", async () => {
  resetKeys(); const [s, a] = fixtureMarkets(), lv = fixtureVictim(a, LONG), sv = fixtureVictim(a, SHORT), L = taker(), H = taker(1_000_000n); add(s, lv, sv, L, H);
  const w = await W(s, [L, H], { sides: { [L.key]: "long", [H.key]: "short" } }).run(12_000);
  assert.deepEqual(w.served.map((x) => x.victim), [lv.key]);
  assert.ok(w.lines.some((x) => /ALARM UNSERVED at-risk leg M0 short .*no short takeover portfolio can take this M0 leg; add capital to one or a funded portfolio as LIQ_PORTFOLIOS_SHORT/.test(x)), w.lines.join("\n"));
  const h = w.health[w.health.length - 1]; assert.equal(h.code, 1); assert.ok(h.reasons.some((r) => /^1 at-risk leg\(s\) unserved/.test(r))); assert.ok(h.reasons.some((r) => /^ALARM M0 short of .* at risk for \d+s: takeover impossible/.test(r)), h.reasons.join("\n"));
});
test("an untagged portfolio that holds a short on one market serves a long on another, never a long on the same one", async () => {
  resetKeys(); const [s, a, b] = fixtureMarkets(), same = fixtureVictim(a, LONG, 6), other = fixtureVictim(b, LONG), P = taker(); openLeg(s, P, s.m.get(a.key)!, SHORT, 50n); add(s, same, other, P);
  const w = await W(s, [P]).run(15_000); assert.deepEqual(w.served.map((x) => x.victim), [other.key]); assert.equal(w.sent.length, 1);
});
test("order of use: tagged for the side, then one that holds only this side, then a flat one", async () => {
  for (const [who, k] of [[["tagged", "holder", "flat"], 0], [["holder", "flat"], 0], [["flat"], 0]] as const) {
    resetKeys(); const [s, a, b] = fixtureMarkets(), v = fixtureVictim(a, LONG), all: Record<string, PflState> = { flat: taker(), holder: taker(), tagged: taker() }; openLeg(s, all.holder, s.m.get(b.key)!, LONG, 50n);
    const P = [...who].reverse().map((n) => all[n]); add(s, v, ...P); const w = await W(s, P, { sides: { [all.tagged.key]: "long" } }).run(8_000); assert.equal(w.served[0]?.to, all[who[k]].key, who.join());
  }
});
test("a portfolio tagged for one side that holds the other is reported; one owned by another key is never used", async () => {
  resetKeys(); const [s, a] = fixtureMarkets(), v = fixtureVictim(a, LONG), wrong = taker(), alien = { ...flat(2_000_000_000n) }, ok = taker(); openLeg(s, wrong, s.m.get(a.key)!, SHORT, 50n); add(s, v, wrong, alien, ok); assert.notEqual(alien.owner, payerKey);
  const w = await W(s, [alien, wrong, ok], { sides: { [wrong.key]: "long" } }).run(12_000); assert.equal(w.served[0]?.to, ok.key); assert.equal(w.sent.length, 1);
  assert.ok(w.health[w.health.length - 1].reasons.some((r) => /is a long takeover portfolio but holds a short leg on M0/.test(r)));
});
test("a portfolio with all 8 leg slots in use takes nothing on a ninth market, and more of a side it already holds", async () => {
  resetKeys(); const s = mkState(Array.from({ length: 9 }, (_, i) => mkMarket(i))), ms = [...s.m.values()], P = taker(4_000_000_000_000n); for (let i = 0; i < 8; i++) openLeg(s, P, ms[i], LONG, 1_000n);
  const v9 = shavedVictim(s, ms[8], LONG, 1_000_000n), v3 = shavedVictim(s, ms[3], LONG, 1_000_000n); add(s, v9, v3, P); const w = await W(s, [P]).run(15_000);
  assert.deepEqual(w.served.map((x) => x.victim), [v3.key]); assert.ok(w.lines.some((x) => /no free leg slot/.test(x)));
});
test("at most 4 liquidations are signed per tick and never two for one victim; a portfolio being liquidated is not refreshed", async () => {
  resetKeys(); const [s, a, b] = fixtureMarkets(), P = [taker(), taker()], vs = [two(fixtureVictim(a, LONG, 6), fixtureVictim(b, LONG, 6)), ...Array.from({ length: 9 }, () => fixtureVictim(a, LONG))]; add(s, ...vs, ...P);
  const per: { n: number; v: string[] }[] = []; let seen = 0;
  const w = await W(s, P, { onTick: (x) => { const now = x.sent.slice(seen); seen = x.sent.length; per.push({ n: now.length, v: now.map((y) => y.victim) }); } }).run(40_000);
  assert.ok(per.every((x) => x.n <= 4 && new Set(x.v).size === x.v.length), JSON.stringify(per.map((x) => x.n))); assert.equal(per[0].n, 4);
  for (const t of w.c.txs.values()) if (!t.liq) assert.fail("a refresh was signed for a victim being liquidated");
  assert.ok(vs.slice(1).every((v) => !w.open(v.key)));
});

// ---- the margin of a slice: 1 % on a fresh read, one step further for a refusal or an old read, never at the price of the takeover
const slack = async (o: Partial<WorldOpt>, capBps = 8_000n, keeper: Record<string, unknown> = {}) => {
  resetKeys(); const [s, m] = relayish(), [v] = longs(s, m, 1), P = taker(1n); add(s, v, P); move(s, m.key, -650n); P.capital = (need(v, s) * capBps) / 10_000n;
  const w = await W(s, [P], { ...o, keeper }).run(30_000, (x) => x.served.length > 0), p = w.c.st.p.get(P.key)!; return { w, bps: Number(((p.capital + p.totalLockedMm - p.totalIm) * 10_000n) / (p.capital + p.totalLockedMm)) };
};
test("margin: about 1 % is left on a fresh read, 5 % after one refusal, 5 % on a read known to be old", async () => {
  const fresh = await slack({}); assert.ok(fresh.bps >= 95 && fresh.bps < 200, `fresh ${fresh.bps}`);
  let n = 0; const again = await slack({ net: std({ refuse: (g) => g === "sim" && n++ === 0 }) }); assert.ok(again.bps >= 495 && again.bps < 600, `after a refusal ${again.bps}`);
  const old = await slack({ net: std({ lag: (q) => (q === "read" || q === "sim" ? 8 : 0) }) }); assert.ok(old.bps >= 495 && old.bps < 600, `old read ${old.bps}`);
});
test("margin: a whole leg that only fits with 1 % left is still taken on an old read", async () => {
  const r = await slack({ net: std({ lag: (q) => (q === "read" || q === "sim" ? 8 : 0) }) }, 10_200n, { slice: false }); assert.equal(r.w.served.length, 1); assert.ok(r.w.served[0].ms <= 1_600, `in the first tick, not ${r.w.served[0].ms} ms`);
});
test("the refusal count of a leg ends when it is healthy again", async () => {
  resetKeys(); const [s, m] = relayish(), [v] = longs(s, m, 1), P = taker(40_000_000_000n); add(s, v, P); move(s, m.key, -650n);
  const w = W(s, [P], { net: std({ refuse: (g) => g === "sim" }) }); let before = 0; w.clk.at(w.clk.t0 + 7_000, () => { before = w.l.refused.size; }); w.op(8_000, (q) => { q.p.get(v.key)!.capital += 1_000_000_000n; }); await w.run(14_000); assert.equal(before, 1); assert.equal(w.l.refused.size, 0);
});
test("an OK from a simulation bank older than the plan still counts as sent without a current simulation", async () => {
  for (const [lag, n] of [[0, 0], [5, 1]] as const) { resetKeys(); const [s, a] = fixtureMarkets(), P = taker(); add(s, fixtureVictim(a, LONG), P); const w = await W(s, [P], { net: std({ lag: (q) => (q === "sim" ? lag : 0) }) }).run(6_000); assert.equal(w.served.length, 1); assert.equal(w.l.stats.liqUnjudged, n, `lag ${lag}`); }
});
test("an open refresh does not speed the loop up: one read per poll interval while only refreshes are sent", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 4); for (const v of vs) v.capital += 1_000_000_000n; add(s, ...vs, P);
  const w = W(s, [P]); for (let t = 400; t < 20_000; t += 400) w.op(t, (q) => move(q, m.key, -20n)); await w.run(20_000);
  const n = w.c.txs.size; assert.ok(n >= 6 && n <= 11, `${n} refresh transactions`); assert.ok(w.cnt.reads <= 11, `${w.cnt.reads} reads in 20 s at a 2 s poll`);
});
test("a portfolio we are liquidating is never refreshed in the same tick or while its transaction is open", async () => {
  resetKeys(); const [s, m] = relayish(), vs = longs(s, m, 7), P = taker(40_000_000_000n); add(s, ...vs, P); move(s, m.key, -650n); const w = await W(s, [P], { net: std({ land: () => 6 }) }).run(25_000); let refs = 0;
  for (const t of w.c.txs.values()) if (!t.liq) for (const i of Transaction.from(t.raw).instructions.filter((x) => x.keys.length === 3)) { refs++; const k = i.keys[2].pubkey.toBase58(); assert.ok(![...w.c.txs.values()].some((x) => x.liq?.victim === k && x.signedMs <= t.signedMs), "refreshed after its liquidation was signed"); }
  assert.ok(refs > 0, "the queued ones were refreshed");
});

// ---- decision 2: sends without a verdict are counted, and the failed-sends alarm
test("sends without a simulation verdict are counted apart from the judged ones, and so are their failures", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 2); add(s, ...vs, P); move(s, m.key, -650n); let n = 0;
  const w = W(s, [P], { net: std({ fail: (q, ms) => (q === "sim" && ms < 3_000 ? "503 Service Unavailable" : null), refuse: (g, t) => g === "land" && t.victim === vs[0].key && n++ === 0 }) }); await w.run(60_000);
  const st = w.l.stats; assert.deepEqual([st.liqSent, st.liqUnjudged, st.liqUnjudgedFailed, st.liqFailedOnChain, st.liquidations.mode1], [3, 2, 1, 1, 2]);
  assert.ok(!w.health.some((h) => h.reasons.some((r) => /failed on chain/.test(r))), "one failure is no alarm");
});
test("free takeover capital per side is exposed; at zero health says so before anything is at risk", async () => {
  resetKeys(); const [s, m] = relayish(), L = taker(5_000_000n), H = taker(0n); add(s, ...longs(s, m, 1), L, H);
  const w = await W(s, [L, H], { sides: { [L.key]: "long", [H.key]: "short" } }).run(5_000);
  assert.deepEqual(w.l.stats.freeTakeover, { long: "5000000", short: "0" });
  const r = w.health[w.health.length - 1].reasons; assert.ok(r.some((x) => /no free takeover capital for shorts/.test(x)) && !r.some((x) => /for longs/.test(x)), r.join("\n"));
});

// ---- council round 1 of #576: what its mutants and probes showed no row for
test("the real RPC failover wrapper with only simulateTransaction rate-limited (429, retry-after 10): every leg is still signed in the outage", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 6), OUT = 60_000; add(s, ...vs, P); move(s, m.key, -650n); const texts = new Set<string>(); let rpc: any = null;
  const w = W(s, [P]), start = w.start.bind(w), ok = (id: unknown, result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: { "content-type": "application/json" } });
  for (let t = 2; t < 118; t += 2) w.op(t * 1000, (q) => { if (q.m.get(m.key)!.markPrice > 1_000n) move(q, m.key, -40n); });
  const base = async (_u: unknown, init?: RequestInit) => { const j = JSON.parse(String(init?.body)); await w.clk.sleep(40); const slot = w.tip(), context = { slot }; if (j.method === "getGenesisHash") return ok(j.id, GENESIS_HASH.devnet); if (j.method === "getSlot") return ok(j.id, slot); if (j.method === "isBlockhashValid") return ok(j.id, { context, value: true }); if (j.method === "simulateTransaction" && w.clk.ms < OUT) return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "10" } }); return ok(j.id, { context, value: null }); };
  w.start = () => { start(); const c = w.l.o.conn, sim = c.simulateTransaction; c.simulateTransaction = async (t: unknown, cfg: unknown) => { try { rpc ??= await buildLeanRpc({ cluster: "devnet", primary: "https://primary.example", env: { LEAN_RPC_FALLBACKS: "off" }, base: base as never, log: () => undefined }); const r = await rpc.conn._rpcRequest("simulateTransaction", ["AA==", { encoding: "base64" }]); if (r.error) throw new Error(r.error.message); } catch (e) { texts.add(String((e as Error).message)); throw e; } return sim(t, cfg); }; return w; };
  await w.run(120_000); assert.ok(texts.size > 0, "the outage reached the liquidator");
  assert.equal(w.sent.filter((x) => x.ms < OUT).length, 6); assert.equal(w.served.filter((x) => x.mode === 1).length, 6); assert.equal(w.bufferPaid(), 0); assert.ok(!w.health.some((h) => h.reasons.some((r) => /refused/.test(r))));
});
test("a leg that cannot use the portfolio takes no turn, and one that is always refused does not stall the others (rule 3)", async () => {
  for (const kind of ["too big", "refused"] as const) {
    resetKeys(); const s = mkState([mkMarket(0), mkMarket(1)]), [x, y] = [...s.m.values()], P = taker(0n); openLeg(s, P, x, LONG, 1_000n); const xs = Array.from({ length: 24 }, () => shavedVictim(s, x, LONG, 1_000_000n)), yv = shavedVictim(s, y, LONG, kind === "too big" ? 100_000_000n : 1_000_000n); P.capital = xs.reduce((t, v) => t + need(v, s), 0n) * 2n; add(s, P, yv);
    const w = W(s, [P], { sampleMs: 400, keeper: { discoverMs: 1_000, slice: false }, net: std({ land: () => 5, refuse: (g, t) => kind === "refused" && g === "sim" && t.victim === yv.key }) }); xs.forEach((v, i) => w.op(1_000 + i * 800, (q) => add(q, v))); await w.run(40_000);
    const worst = Math.max(...[...w.doneWaits, ...w.waits.values()].filter((k) => !k.key.startsWith(yv.key)).map((k) => k.maxRunMs)) / 1000; assert.ok(xs.every((v) => w.at(v.key) !== null), kind); assert.ok(worst <= (kind === "too big" ? 5 : 9), `${kind}: longest wait of another leg ${worst}s`);
  }
});
test("a turn ends with the leg it was given to: the leg recovers while it waits, the others go on at once", async () => {
  resetKeys(); const s = mkState([mkMarket(0), mkMarket(1)]), [x, y] = [...s.m.values()], P = taker(8_000_000_000_000n); openLeg(s, P, x, LONG, 1_000n); const [x1, x2] = [0, 1].map(() => shavedVictim(s, x, LONG, 1_000_000n)), yv = shavedVictim(s, y, LONG, 1_000_000n); add(s, x1, yv, P);
  const w = W(s, [P], { sampleMs: 400, keeper: { discoverMs: 500 }, net: std({ land: () => 16 }) }); w.op(5_000, (q) => { assert.equal(w.l.turns.size, 1, "y has its turn"); q.p.get(yv.key)!.capital += 1_000_000_000_000n; add(q, x2); }); await w.run(30_000); assert.equal(w.at(yv.key), null); assert.ok(w.at(x2.key) !== null && w.at(x2.key)! <= 13, `the next leg on the held market: ${w.at(x2.key)}s`);
});
test("hand-overs: as many at once as there are sockets for sends, half of them kept for liquidations; what finds no free hand is not signed; one that is under way is not repeated within 8 s", async () => {
  assert.equal(mod.LeanLiquidator.HANDS, laneOf("sendTransaction").sockets);
  const run = async (nLiq: number, nRef: number) => {
    resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, nLiq), calm = longs(s, m, nRef).map((v) => { v.capital *= 3n; return v; }); add(s, ...vs, ...calm, P); let liq = 0, ref = 0, calls7 = 0;
    const w: World = W(s, [P], { keeper: { refreshBatch: 1 }, net: std({ latency: (q) => (q === "pre" && w.clk.ms < 30_000 ? 1e9 : 40) }), onTick: (q) => { const R = q.l.recs as { kind: string }[]; if (q.clk.ms < 18_000) { liq = Math.max(liq, R.filter((x) => x.kind === "liq").length); ref = Math.max(ref, R.filter((x) => x.kind === "ref").length); } if (q.clk.ms < 8_500) calls7 = q.cnt.calls.pre ?? 0; } });
    w.op(1_000, (q) => move(q, m.key, -650n)); await w.run(100_000); assert.ok(vs.every((v) => w.at(v.key) !== null), "all are served after the outage"); return { liq, ref, calls7 };
  };
  const a = await run(20, 0), b = await run(0, 20), c = await run(3, 0);
  assert.equal(a.liq + a.ref, 12); assert.ok(a.liq >= 10); assert.equal(b.ref, 6); assert.equal(c.calls7, 3);
});
test("health speaks while the tick itself hangs: a read without an answer is reported after 6 s and one poll interval, with what the tick waits for; a normal pause between reads is not", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 1); add(s, ...vs, P); const w: World = W(s, [P], { net: std({ latency: (q) => (q === "read" && w.clk.ms > 10_000 && w.clk.ms < 38_000 ? 1e9 : 40) }) }), said: Record<number, string> = {};
  for (const t of [5, 9, 15, 22, 35, 60]) w.clk.at(w.clk.t0 + t * 1000, () => { said[t] = w.l.health(2_000).reasons.join(" / "); }); await w.run(62_000);
  for (const t of [5, 9, 15, 60]) assert.doesNotMatch(said[t], /reads stand still/, `${t} s`); for (const t of [22, 35]) assert.match(said[t], /ALARM reads stand still at slot \d+ for \d+s \(the tick waits for a read of the portfolios\)/, `${t} s: ${said[t]}`);
});
test("a leg on a market the portfolio already holds does not wait for the fate of a larger lost send into it (rule 3: only a new market would break the one that is open)", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), big = shavedVictim(s, m, LONG, 100_000_000n), small = shavedVictim(s, m, LONG, 1_000_000n); openLeg(s, P, m, LONG, 100n); add(s, big, P);
  const w = W(s, [P], { keeper: { discoverMs: 2_000 }, net: std({ land: (t) => (t.liq?.victim === big.key ? null : 2) }) }); w.op(16_000, (q) => add(q, small)); await w.run(30_000);
  assert.ok(w.at(small.key) !== null && w.at(small.key)! <= 22, `served at ${w.at(small.key)}s`);
});
test("simulations that got no answer do not keep their sockets: 10 s after the outage a new leg is judged again", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 6), late = longs(s, m, 1)[0]; add(s, ...vs, P); const w = W(s, [P], { keeper: { discoverMs: 2_000 }, net: std({ latency: (q) => (q === "sim" && w.clk.ms < 40_000 ? 1e9 : 40) }) });
  w.op(36_000, (q) => { move(q, m.key, -650n); }); w.op(50_000, (q) => add(q, late)); await w.run(60_000); assert.equal(w.sent.length, 7); assert.equal(w.l.stats.liqUnjudged, 6);
});
test("restart on a journal that does not say when a transaction was signed: it counts as lost for its portfolio 30 slots after the restart, never for its victim", async () => {
  resetKeys(); const [s, a, b] = fixtureMarkets(), v = fixtureVictim(a, LONG, 6), v2 = fixtureVictim(b, LONG), P = taker(); add(s, v, v2, P); const w = W(s, [P], { net: std({ land: (t) => (t.liq?.victim === v.key ? null : 2) }) });
  w.clk.at(w.clk.t0 + 2_000, () => { w.crash(); const f = path.join(w.dir!, "j.json"), j = JSON.parse(fs.readFileSync(f, "utf8")); for (const e of j.entries) delete e.atSlot; fs.writeFileSync(f, JSON.stringify(j)); w.start(); }); await w.run(55_000);
  const t = w.at(v2.key)!; assert.ok(t >= 13 && t <= 17, `second victim ${t}s`); assert.equal(w.sent.filter((x) => x.victim === v.key).length, 1);
});
test("alarm: reads over 15 slots behind the newest bank heard of, not 15", async () => {
  for (const [lag, on] of [[15, false], [18, true]] as const) { resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n); add(s, ...longs(s, m, 1), P); const w = await W(s, [P], { keeper: { discoverMs: 1_000 }, net: std({ lag: (q) => (q === "read" ? lag : 0) }) }).run(12_000); assert.equal(w.health[w.health.length - 1].reasons.some((r) => /slots behind the newest bank/.test(r)), on, `lag ${lag}`); }
});
test("alarm: the newest slot heard is remembered for at least 20 s, so reads far behind it are still reported when the window turns over", async () => {
  // only the scans (at 0 s and 19 s) come from the newest bank, everything else from one 45 slots behind; the window turns over at 20 s
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n); add(s, ...longs(s, m, 1), P); const w = await W(s, [P], { keeper: { discoverMs: 19_000 }, net: std({ lag: (q) => (q === "gpa" ? 0 : 45) }) }).run(30_000);
  const at = (a: number, b: number) => w.health.filter((h) => h.ms > a && h.ms < b).map((h) => h.reasons.some((r) => /slots behind the newest bank/.test(r))); assert.ok(at(19_500, 27_000).length >= 3 && at(19_500, 27_000).every(Boolean), JSON.stringify(at(19_500, 27_000)));
});
test("discovery: as long as no scan ever worked no tick counts as good; later a failed scan is repeated every 5 s, and its alarm ends with the outage", async () => {
  resetKeys(); let [s, m] = relayish(), P = taker(40_000_000_000n); add(s, ...longs(s, m, 1), P); let w = await W(s, [P], { net: std({ fail: (q) => (q === "gpa" ? "503 Service Unavailable" : null) }) }).run(30_000);
  assert.equal(w.l.stats.lastOkMs, null); assert.ok(w.health.every((h) => h.code >= 2 && /no successful tick yet/.test(h.reasons[0])), JSON.stringify(w.health[w.health.length - 1]));
  resetKeys(); [s, m] = relayish(); P = taker(40_000_000_000n); add(s, ...longs(s, m, 1), P); let asked = 0; w = await W(s, [P], { keeper: { discovery: "dex", discoverMs: 10_000 }, net: std({ fail: (q, ms) => (q === "gpa" && ms > 5_000 && ms < 65_000 ? (asked++, "503 Service Unavailable") : null) }) }).run(100_000);
  const says = (a: number, b: number) => w.health.filter((h) => h.ms > a && h.ms < b).map((h) => h.reasons.some((r) => /discovery failing/.test(r))); assert.ok(asked >= 9 && asked <= 13, `${asked} scans in 60 s`);
  assert.ok(says(20_000, 64_000).every(Boolean) && says(75_000, 100_000).length > 5 && !says(75_000, 100_000).some(Boolean));
});
test("alarm: a transaction whose fate is unknown for over 75 s", async () => {
  resetKeys(); const [s, a] = fixtureMarkets(), v = fixtureVictim(a, LONG), P = taker(); add(s, v, P); const w = await W(s, [P], { net: std({ fail: (q, ms) => ((q === "status" || q === "height") && ms > 500 && ms < 100_000 ? "503 Service Unavailable" : null) }) }).run(120_000);
  const first = w.health.find((h) => h.reasons.some((r) => /in flight > 75s/.test(r))); assert.ok(first && first.ms >= 75_000 && first.ms <= 80_000, `first at ${first?.ms}`); assert.equal(w.sent.length, 1); assert.ok(!w.health[w.health.length - 1].reasons.some((r) => /in flight/.test(r)));
});
test("alarm: failed sends need 6 failures AND 40 % of what was settled in the last 10 minutes", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(); add(s, ...longs(s, m, 1), P); const w = await W(s, [P]).run(3_000), t = w.clk.t, row = (bad: number, good: number, agoMs = 1_000) => { w.l.results = [...Array(bad).fill({ ms: t - agoMs, ok: false }), ...Array(good).fill({ ms: t - agoMs, ok: true })]; return w.l.health(2_000).reasons.some((r: string) => /failed on chain/.test(r)); };
  assert.deepEqual([row(6, 9), row(6, 10), row(5, 0), row(20, 0, 601_000)], [true, false, false, false]);
});
test("nodes 20 slots apart answer in turn after a landing: no read is refused as too old to correct", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n); add(s, ...longs(s, m, 3), P); move(s, m.key, -650n); let n = 0; const w = await W(s, [P], { net: std({ lag: (q) => (q === "read" ? [0, 20][n++ % 2] : 0) }) }).run(40_000); assert.equal(w.served.length, 3); assert.equal(w.l.stats.tickErrors, 0);
});
test("with more legs than the cap, a small bankrupt leg goes before solvent ones with a larger shortfall", async () => {
  resetKeys(); const [s, m] = relayish(), big = longs(s, m, 6), small = flat(1n); openLeg(s, small, s.m.get(m.key)!, LONG, 20n); small.capital = 1n; const P = taker(40_000_000_000n); add(s, ...big, small, P); move(s, m.key, -650n);
  const w = await W(s, [P]).run(10_000), first = w.sent.slice(0, 4); assert.ok(first.some((x) => x.victim === small.key && x.mode === 0), JSON.stringify(first.map((x) => [x.victim.slice(0, 6), x.mode])));
});
test("a swallowed transaction is handed over again about every 2 s, not in every tick; one that failed is only asked about at that pace", async () => {
  resetKeys(); const [s, a] = fixtureMarkets(), v = fixtureVictim(a, LONG), P = taker(); add(s, v, P); const w = await W(s, [P], { net: std({ land: (_t, _n, ms) => (ms < 20_000 ? null : 2) }) }).run(30_000), n = [...w.c.txs.values()][0].sends; assert.ok(n >= 7 && n <= 11, `${n} hand-overs in 20 s`);
  resetKeys(); const [s2, a2] = fixtureMarkets(), v2 = fixtureVictim(a2, LONG), P2 = taker(); add(s2, v2, P2); let k = 0; const w2 = await W(s2, [P2], { net: std({ refuse: (g) => g === "land" && k++ === 0 }) }).run(12_000); assert.ok(w2.cnt.calls.height <= 7, `${w2.cnt.calls.height} height lookups in 12 s while the failure is not final`);
});
test("a refresh whose simulation meets an outage of our own RPC layer waits for it and is not backed off", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n), vs = longs(s, m, 2); for (const v of vs) v.capital += 1_000_000_000n; add(s, ...vs, P); move(s, m.key, -500n); const w = await W(s, [P], { net: std({ fail: (q, ms) => (q === "sim" && ms < 20_000 ? "rpc-degraded: all devnet RPC endpoints are down" : null) }) }).run(26_000);
  const first = [...w.c.txs.values()][0]; assert.ok(first && first.signedMs >= 20_000 && first.signedMs <= 23_000, `signed at ${first?.signedMs}`); assert.ok(!w.health.some((h) => h.reasons.some((r) => /backing off/.test(r))));
});

// ---- 3
test("journal: a file of the previous version (no landing slot, no side, no quantity) is settled, holds its victim and its portfolio, and is dropped once reads have passed it", async () => {
  resetKeys(); const [s, a, b] = fixtureMarkets(), v = fixtureVictim(a, LONG), v2 = fixtureVictim(b, LONG), P = taker(); add(s, v, v2, P); let first = true;
  const w = W(s, [P], { net: std({ lag: (q, ms) => (["read", "sim", "pre"].includes(q) && ms > 500 && ms < 9_000 ? 15 : 0) }) });
  w.clk.at(w.clk.t0 + 450, () => { w.crash(); const f = path.join(w.dir!, "j.json"), j = JSON.parse(fs.readFileSync(f, "utf8")); j.entries = j.entries.filter((e: any) => e.victim === v.key).map(({ slot, side, qty, victim, err, unjudged, sentMs, ...old }: any) => old); assert.equal(j.entries.length, 1); fs.writeFileSync(f, JSON.stringify(j)); });
  w.clk.at(w.clk.t0 + 2_000, () => { w.start(); first = false; }); await w.run(40_000); assert.equal(first, false);
  assert.equal(w.sent.filter((x) => x.victim === v.key).length, 1, "the journaled signature is the only one"); assert.equal(w.cnt.landRefused, 0); assert.ok(w.at(v2.key) !== null);
});
test("a read from before a transaction of ours whose record is already dropped (512 slots later) is refused: the tick fails loudly", async () => {
  resetKeys(); const [s, m] = relayish(), P = taker(40_000_000_000n); add(s, ...longs(s, m, 1), P); move(s, m.key, -650n);
  const w = await W(s, [P], { net: std({ lag: (q, ms) => (q === "read" && ms > 215_000 && ms < 235_000 ? 600 : 0) }) }).run(250_000); assert.equal(w.served.length, 1);
  const during = w.health.filter((h) => h.ms > 225_000 && h.ms < 234_000); assert.ok(during.length && during.every((h) => h.code === 2), JSON.stringify(during[0])); assert.ok(w.lines.some((x) => /whose record is gone/.test(x))); assert.ok(w.health[w.health.length - 1].reasons.every((r) => /^HOLDING/.test(r)), "and recovers");
});
test("a winding-down market: its bankrupt leg is not touched and the log says why", async () => {
  resetKeys(); const s = mkState([mkMarket(0)]), m = [...s.m.values()][0], v = shavedVictim(s, m, LONG, 1_000_000n); add(s, v, taker(4_000_000_000_000n)); m.status = STATUS.WINDDOWN;
  const w = await W(s, [...s.p.values()].filter((p) => p.owner === payerKey)).run(8_000); assert.equal(w.sent.length, 0); assert.ok(w.lines.some((x) => /ALARM M0 market status 1/.test(x)));
});
test("DRY signs and sends nothing, and says what it would do", async () => {
  resetKeys(); const [s, a] = fixtureMarkets(), v = fixtureVictim(a, LONG), P = taker(); add(s, v, P);
  const w = await W(s, [P], { keeper: { live: false } }).run(6_000); assert.equal(w.c.txs.size, 0); assert.ok(w.lines.some((x) => /DRY would LIQUIDATE mode 1/.test(x)));
});

test("config: LIQ_PORTFOLIO_LONG / _SHORT (and the plural lists) tag portfolios; a key tagged both ways is refused; a plain duplicate of a tagged key keeps the tag; the 64 cap counts the union", () => {
  const key = () => new Keypair().publicKey.toBase58(), ks = Array.from({ length: 4 }, key), env = (e: Record<string, string>) => loadLeanConfig(BANK, { LEAN_CLUSTER: "local", ...e });
  const c = env({ LIQ_PORTFOLIO: ks[0], LIQ_PORTFOLIO_LONG: ks[1], LIQ_PORTFOLIOS_SHORT: `${ks[2]},${ks[3]}`, LIQ_PORTFOLIOS_LONG: ks[0] });
  assert.equal(c.takeoverPortfolios.length, 4); assert.deepEqual([...c.takeoverSides].sort(), [[ks[0], "long"], [ks[1], "long"], [ks[2], "short"], [ks[3], "short"]].sort());
  assert.throws(() => env({ LIQ_PORTFOLIO_LONG: ks[0], LIQ_PORTFOLIOS_SHORT: ks[0] }), /both long and short/); assert.equal(env({ LIQ_PORTFOLIO: ks[0] }).takeoverSides.size, 0);
  assert.throws(() => env({ LIQ_PORTFOLIOS_LONG: Array.from({ length: 33 }, key).join(), LIQ_PORTFOLIOS_SHORT: Array.from({ length: 32 }, key).join() }), /at most 64/);
  const m = { ...structuredClone(BANK), liquidator: { portfolios: { long: ks[0], short: ks[1], shared: ks[2] } } }, d = loadLeanConfig(m, { LEAN_CLUSTER: "local" });
  assert.deepEqual([...d.takeoverSides].sort(), [[ks[0], "long"], [ks[1], "short"]].sort()); assert.equal(d.takeoverPortfolios.length, 3); assert.equal(loadLeanConfig(m, { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0] }).takeoverSides.size, 0);
});
test("config: portfolio discovery is every 10 s with one scan on mainnet, every 30 s elsewhere; env overrides both", () => {
  const load = (cluster: string, e: Record<string, string> = {}) => { const c = loadLeanConfig(BANK, { LEAN_CLUSTER: cluster, LEAN_PRICE_SOURCE: "pyth", ...e }); return [c.discoverMs, c.discovery]; };
  assert.deepEqual(load("mainnet"), [10_000, "dex"]); assert.deepEqual(load("devnet"), [30_000, "legs"]); assert.deepEqual(load("local"), [30_000, "legs"]);
  assert.deepEqual(load("devnet", { LEAN_DISCOVER_MS: "10000", LEAN_DISCOVERY: "dex" }), [10_000, "dex"]); assert.deepEqual(load("mainnet", { LEAN_DISCOVER_MS: "30000", LEAN_DISCOVERY: "legs" }), [30_000, "legs"]);
});
