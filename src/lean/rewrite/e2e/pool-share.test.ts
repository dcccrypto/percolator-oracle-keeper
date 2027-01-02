/** Fees of launches with a pool share, and of markets that have ended, reach their owners. On the program files of the launch (programs/launch: launcher, risk_controller, feed_relay). */
import assert from "node:assert/strict";
import * as path from "node:path";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { LC, RC, U, World, core, test, type Launched, type Trader } from "./world.js";
import { Payouts } from "../payouts.js";

const PAID = "launcher:2", env = { LEAN_USER_SHARE: "90" }, file = (n: string) => path.join(import.meta.dirname, "programs", "launch", `${n}.so`);
const LAUNCH = { launcher: file("launcher"), risk_controller: file("risk_controller"), feed_relay: file("feed_relay") };
/** a launcher config as the launch makes it: protocol 20 %, buffer 16 %, the pool's liquidity 48 %, the creator the rest */
class Shared extends World {
  override launcherIx(cfg: PublicKey, registry: PublicKey) {
    return LC.initLauncher(this.ids.launcher, { cfg, registry, percolator: this.ids.percolator, dex: this.dex.publicKey, protocolOwner: this.owner.publicKey, insuranceModule: this.ids.insurance_module, oracleAdapter: this.ids.oracle_adapter,
      protocolBps: LC.FEE_SPLIT.protocolBps, bufferBps: LC.FEE_SPLIT.bufferBps, minTradeFeeBps: 5n, bufCooldown: 150n, bufDelay: 4_500n, feedOwners: [this.pythOwner], authority: this.admin.publicKey, feedRelay: this.ids.feed_relay, pythPushProg: this.pushProg,
      liquidity: { bps: LC.FEE_SPLIT.liquidityBps, riskController: this.ids.risk_controller } });
  }
}
const paid = (w: World) => w.landed.filter((x) => x.ok && x.ops.includes(PAID)), waits = (w: World, l: Launched) => w.M(l.market).rewardAccrued, record = (w: World, l: Launched) => LC.parseMarketRecord(w.get(l.record)!.data);
/** what the record says was paid, to whom */
const sums = (w: World, l: Launched) => { const r = record(w, l); return { protocol: r.cumProtocol, buffer: r.cumBuffer, liquidity: r.cumLiquidity, creator: r.cumCreator }; };
/** the two buy and sell back until so much of fees waits; nobody keeps a position */
const earn = (w: World, l: Launched, a: Trader, b: Trader, usd: bigint) => { const want = waits(w, l) + usd * U; for (let i = 0; waits(w, l) < want || i % 2; i++) { assert.ok(i < 300, `only ${waits(w, l)} after ${i} trades`); w.trade(l.market, i % 2 ? b : a, i % 2 ? a : b, 200n * U); } };
async function stage(w: World, n = 1) {
  const k = w.keeper({ env }), list = Array.from({ length: n }, (_, i) => w.launch(w.feed(`TOK${i}`, U))); await w.run(k, 60_000, () => list.every((l) => w.M(l.market).markPrice > 0n)); assert.ok(list.every((l) => w.M(l.market).markPrice > 0n), w.lines.slice(-20).join("\n"));
  return { k, list, a: w.trader(20_000n * U), b: w.trader(20_000n * U) };
}

test("SHARE_PAID a launch with a pool share is paid: with the creator's pool (which gets its part), before there is one, and while its config is only prepared", {}, async () => {
  const w = new Shared(LAUNCH), { k, list: [pooled, bare, begun], a, b } = await stage(w, 3), P = w.ids.risk_controller;
  const { lp } = w.controller(pooled, 1_000n * U);
  w.must(RC.prepareCfgIxs(P, { market: begun.market, creator: begun.creator.publicKey, payer: w.admin.publicKey, lamports: core.rentExempt(RC.RC_CFG_SIZE) }), [begun.creator]);
  assert.equal(record(w, pooled).liquidityBps, 4_800n); const before = w.P(lp).capital;
  for (const l of [pooled, bare, begun]) earn(w, l, a, b, 8n);
  const all = [pooled, bare, begun].map((l) => waits(w, l));
  await w.run(k, 120_000, () => [pooled, bare, begun].every((l) => waits(w, l) === 0n));
  assert.deepEqual([pooled, bare, begun].map((l) => waits(w, l)), [0n, 0n, 0n], w.lines.slice(-20).join("\n"));
  for (const [i, l] of [pooled, bare, begun].entries()) assert.deepEqual(sums(w, l), LC.feeParts(record(w, l), all[i], { buffer: false, pool: i === 0 }), `market ${i}`);
  assert.equal(w.P(lp).capital - before, sums(w, pooled).liquidity); assert.ok(sums(w, pooled).liquidity > 0n);
  assert.equal(w.landed.filter((x) => !x.ok && x.ops.includes(PAID)).length, 0); assert.equal(w.conserved(), 0n);
});

test("SHARE_NONE a launch under a config without a pool share, on the same program files, is paid as before", {}, async () => {
  const w = new World(LAUNCH), { k, list: [l], a, b } = await stage(w); assert.equal(record(w, l).liquidityBps, 0n); earn(w, l, a, b, 8n); const all = waits(w, l);
  await w.run(k, 120_000, () => waits(w, l) === 0n); assert.equal(waits(w, l), 0n, w.lines.slice(-20).join("\n")); assert.deepEqual(sums(w, l), LC.feeParts(record(w, l), all, { buffer: false, pool: false })); assert.equal(w.conserved(), 0n);
});

test("SHARE_BARE_SOL a token account that is not made yet, with only SOL at its address, is made and paid", {}, async () => {
  const w = new World(LAUNCH), { k, list: [l], a, b } = await stage(w), split = LC.deriveSplitPda(w.ids.launcher, l.record)[0], at = [split, l.creator.publicKey].map((o) => getAssociatedTokenAddressSync(w.mint, o, true));
  for (const x of at) { assert.equal(w.get(x), null, "not made yet"); w.set(x, Buffer.alloc(0), SystemProgram.programId, 890_880); }
  // under $5 the creator's account is not made yet, with the SOL there as without it
  earn(w, l, a, b, 2n); const little = waits(w, l); assert.ok(little < 5n * U, `${little}`); await w.run(k, 60_000, () => false); assert.equal(waits(w, l), little);
  earn(w, l, a, b, 6n); const all = waits(w, l);
  await w.run(k, 400_000, () => waits(w, l) === 0n); assert.equal(waits(w, l), 0n, w.lines.slice(-20).join("\n")); assert.deepEqual(sums(w, l), LC.feeParts(record(w, l), all, { buffer: false, pool: false })); assert.equal(w.conserved(), 0n);
});

for (const kind of ["full", "launch"] as const) for (const [name, make, pool] of [["without a pool share", World, false], ["with a pool share", Shared, false], ["with a pool share and the creator's pool", Shared, true]] as const) test(`SHARE_ENDED ${kind} keeper, ${name}: a market that ended while nobody ran is paid out, then dropped`, { timeout: 300_000 }, async () => {
  const w = new make(LAUNCH), { list: [l], a, b } = await stage(w), P = w.ids.percolator, lp = pool ? w.controller(l, 1_000n * U).lp : undefined;
  earn(w, l, a, b, 8n); const all = waits(w, l), held = lp === undefined ? 0n : w.P(lp).capital;
  l.feed.live = false; w.pass(400_000); w.must([core.startWindDown(P, { market: l.market })]); w.must([core.resolveMarket(P, { market: l.market })]); assert.equal(w.M(l.market).status, core.STATUS.RESOLVED); assert.equal(waits(w, l), all);
  const again = kind === "full" ? w.keeper({ env }) : w.launchKeeper({ env });
  await w.run(again, 120_000, () => waits(w, l) === 0n); assert.equal(waits(w, l), 0n, w.lines.slice(-20).join("\n")); assert.deepEqual(sums(w, l), LC.feeParts(record(w, l), all, { buffer: false, pool }));
  if (lp !== undefined) { assert.ok(sums(w, l).liquidity > 0n); assert.equal(w.P(lp).capital - held, sums(w, l).liquidity, "the creator's pool got its part"); }
  await w.run(again, 60_000, () => w.lines.some((x) => x.includes("is resolved and empty"))); assert.ok(w.lines.some((x) => x.includes("is resolved and empty")), "once nothing waits, it is dropped"); assert.equal(paid(w).length, 1);
});

test("SHARE_TEN a market that has ended is kept for its fees while $1 or more can be paid, ten minutes at most", {}, () => {
  let now = 0; const p = new Payouts({ pins: { launcher: Keypair.generate().publicKey } as never, registry: { served: new Map([["a", { record: Keypair.generate().publicKey }], ["b", { record: Keypair.generate().publicKey }]]) } as never, batch: {} as never, budgets: {} as never, payer: Keypair.generate().publicKey, now: () => now, log: () => {} });
  const waits = (rewardAccrued: bigint) => ({ rewardAccrued }) as never;
  assert.equal(p.owes("b", waits(999_999n)), false); assert.equal(p.owes("a", waits(1_000_000n)), true); now = 599_000; assert.equal(p.owes("a", waits(1_000_000n)), true); now = 600_000; assert.equal(p.owes("a", waits(1_000_000n)), false);
});
