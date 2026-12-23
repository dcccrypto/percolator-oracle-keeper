// the liquidator simulator itself: its account bytes, its RPC rules and its determinism (the scenarios live in replay.ts and invariants.ts)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { marketState, portfolioState } from "../vendor/percolator-cli/lean/index.js";
import { SIDE, encM, encP, fixtureVictim, mkMarket, mkState, move, resetKeys, shavedVictim, taker, type State } from "./chain.js";
import { World, type Net, type Rev } from "./world.js";
import { LeanLiquidator } from "../liquidation.js";
import { txDefaults } from "../tx.js";
import { laneOf } from "../keepalive-fetch.js";

const rev: Rev = { name: "head", LeanLiquidator, txDefaults, laneOf };
const setup = () => { resetKeys(); const s = mkState([mkMarket(0)]), m = [...s.m.values()][0], v = shavedVictim(s, m, SIDE.LONG, 1_000_000n), p = taker(4_000_000_000_000n); s.p.set(v.key, v); s.p.set(p.key, p); return { s, m, v, p }; };
/** a keeper that only hands its connection out */
const probe = (st: State, net: Net) => { let conn: any = null; const w = new World({ rev: { ...rev, LeanLiquidator: class { constructor(o: any) { conn = o.conn; } async run() { /* nothing */ } health() { return { code: 0, reasons: [] }; } } }, st, takers: [], net }); w.start(); return { w, conn }; };

test("account bytes round-trip through the vendored parsers", () => {
  const { s, m } = setup(); const v = fixtureVictim(m, SIDE.SHORT, 2); move(s, m.key, -37n);
  assert.deepEqual(marketState(m.key, encM(m)), m);
  const r = portfolioState(v.key, encP(v)); assert.deepEqual({ ...r, legs: r.legs.map((l) => ({ ...l })) }, v);
});

test("a read, a simulation and a preflight on a node below minContextSlot answer -32016, at or above it they answer", async () => {
  const { s, m, v } = setup(); const { w, conn } = probe(s, { lag: () => 3 }); const at = s.slot - 3, k = [new PublicKey(m.key), new PublicKey(v.key)];
  const behind = (e: any) => e.code === -32016;
  assert.equal((await conn.getMultipleAccountsInfoAndContext(k, { minContextSlot: at })).context.slot, at);
  await assert.rejects(conn.getMultipleAccountsInfoAndContext(k, { minContextSlot: at + 1 }), behind);
  const { Transaction, SystemProgram } = await import("@solana/web3.js"); const payer = Keypair.generate(), bh = await conn.getLatestBlockhash(), tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: bh.blockhash }).add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 })); tx.sign(payer);
  assert.equal((await conn.simulateTransaction(tx, { minContextSlot: at })).context.slot, at);
  await assert.rejects(conn.simulateTransaction(tx, { minContextSlot: at + 1 }), behind);
  await assert.rejects(conn.sendRawTransaction(tx.serialize(), { minContextSlot: at + 1 }), behind);
  await conn.sendRawTransaction(tx.serialize(), { minContextSlot: at });
  w.crash();
});

test("the same scenario gives the same timeline twice, and real time is restored", async () => {
  const once = async () => { const { s, v, p } = setup(); const w = await new World({ rev, st: s, takers: [p.key], net: { latency: () => 40, land: () => 2, lag: (_m, _t, n) => n % 3 }, sampleMs: 400 }).run(20_000); return { at: w.at(v.key), lines: w.lines, cnt: w.cnt }; };
  const a = await once(), b = await once(); assert.deepEqual(a, b); assert.ok(a.at !== null && a.at < 5); assert.ok(Math.abs(Date.now() - new Date().getTime()) < 1_000 && Date.now() > 1_760_000_000_000);
});

test("sockets: simulations without an answer hold up a read behind one pool of 3, not where they have their own; a request past its deadline fails and frees its socket", async () => {
  const { s, m } = setup(), k = [new PublicKey(m.key)], sim = { serialize: () => Buffer.alloc(0) };
  const run = async (lanes: Rev["laneOf"]) => {
    let conn: any = null, readMs = -1, simMs: number[] = []; const w = new World({ rev: { ...rev, laneOf: lanes, LeanLiquidator: class { constructor(o: any) { conn = o.conn; } async run() { for (let i = 0; i < 4; i++) conn.simulateTransaction(sim, {}).catch(() => { simMs.push(w.clk.ms); }); await conn.getMultipleAccountsInfoAndContext(k, "confirmed"); readMs = w.clk.ms; } health() { return { code: 0, reasons: [] }; } } }, st: s, takers: [], net: { latency: (q) => (q === "sim" ? 1e9 : 40) } });
    await w.run(100_000); return { readMs, simMs };
  };
  assert.deepEqual(await run(undefined), { readMs: 30_040, simMs: [30_000, 30_000, 30_000, 60_000] });
  assert.deepEqual(await run(laneOf), { readMs: 40, simMs: [8_000, 8_000, 8_000, 8_000] });
  assert.deepEqual((await run((q) => ({ name: q, sockets: 1, deadlineMs: 5_000 }))).simMs, [5_000, 5_000, 5_000, 5_000]);
});
