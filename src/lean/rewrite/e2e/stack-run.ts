/**
 * rewrite/e2e/stack-run.ts — every duty of the installed keeper against a stack that the deploy scripts put on a LOCAL surfpool. Settings: stack.ts. Not part of `npm test`: it needs that stack.
 *
 *   JOURNEY="<command>"   optional: a command that launches a market and trades in it (the deploy scripts' journey2)
 * Part 1, with takeover portfolios: BTC falls 14 % while a market is launched and the keeper is killed once. The trader below his margin is taken over with money left, the one with the same positions and more money is
 * not touched. Then ETH's feed stops, and the guardian pauses SOL while its feed moves on. Part 2, a keeper without takeover money: a broke trader is closed, and the side that this wipes out is cleared, so that others can open.
 */
import assert from "node:assert/strict";
import * as core from "../vendor/core2/index.js";
import { setHalt } from "../vendor/companions/feedrelay.js";
import { readMarket } from "../core.js";
import { PublicKey } from "@solana/web3.js";
import { F, KEEPER_RPC, M, P, Service, U, age, cfg, command, conn, conserved, dex, load, manifest, near, official, post, price, refresh, say, send, shape, silent, sleep, startFeeds, stopFeeds, trade, trader, until, type Trader } from "./stack.js";

const { BTC, SOL, ETH } = official, usd = (x: bigint) => (Number(x) / 1e6).toFixed(2), relay = (s: string) => new PublicKey(manifest.markets[s].relayCfg);
/** what he has when his gains and losses are booked */
const booked = async (t: Trader) => { const p = await F(t.pfl); await send(refresh(p)); const a = await F(t.pfl); return { p: a, money: a.capital + a.totalLockedMm, unpaid: a.legs.reduce((n, l) => n + l.posPnl, 0n) }; };
const fall = async (s: string, bps: bigint, steps: number, ms: number) => { const d = (price[s] * bps) / 10_000n / BigInt(steps); for (let i = 0; i < steps; i++) { price[s] -= d; await post(s); await sleep(ms); } };

async function main() {
  await startFeeds(); const { s: K, takers } = await Service.make("one", 2); say(`the keeper asks ${KEEPER_RPC}, budget ${process.env.LEAN_RPC_PER_MIN ?? "default"}/min`);
  K.start(); let K2: Service | null = null;
  try {
    await until("all markets of the manifest have a young price and the keeper is well", 90, async () => K.health().code < 2 && (await Promise.all(Object.values(official).map(age))).every((a) => a < 300));
    const second = K.again(); assert.equal(second.status, 1); assert.match(second.stdout, /already running/); say("a second instance on the same folder is refused");
    const weak = await trader("weak", 1_000n), strong = await trader("strong", 5_000n), short = await trader("short", 50_000n); for (const t of [weak, strong]) { await trade(BTC, t, short, 6_000n); await trade(SOL, t, short, 2_500n); } const calm = shape(await F(strong.pfl)); say("weak (1000 USDC) and strong (5000 USDC) are both long 6000 BTC and 2500 SOL");
    // ---- a launch while it runs
    const seen = K.lines(/SERVING/).length, journey = process.env.JOURNEY ? command(process.env.JOURNEY, "journey") : null;
    const t1 = Date.now(), down = fall("BTC", 1_400n, 40, 3_000);
    if (journey) { await until("the launched market is served", 60, async () => K.lines(/SERVING/).length > seen); }
    await sleep(Math.max(0, 40_000 - (Date.now() - t1))); const starts = K.lines(/rewrite keeper "/).length, pid = K.pid(); process.kill(pid, "SIGKILL"); say(`keeper process ${pid} killed`); await until("the service started it again", 60, async () => K.lines(/rewrite keeper "/).length > starts);
    await down; say(`BTC feed ${price.BTC / U}, mark ${(await M(BTC)).markPrice / U}`); await until("weak was taken over", 900, async () => K.lines(/TAKEN OVER/).length > 0); await until("BTC's mark reached the feed", 900, () => near("BTC", 12n)); await sleep(10_000);
    const w = await booked(weak), s = await booked(strong), sh = await booked(short); assert.equal(shape(s.p), calm, "strong was touched"); assert.ok(w.money > 0n); say(`weak has ${usd(w.money)}, strong ${usd(s.money)} (untouched), short ${usd(sh.money)} and ${usd(sh.unpaid)} not paid yet`);
    const took = K.lines(/ TAKEOVER /), bad = took.filter((l) => !l.includes(weak.pfl.toBase58())); assert.deepEqual(bad, [], "somebody else was taken over"); say(`${took.length} takeovers, all of weak; ${K.lines(/ TAKEN OVER /).length} landed`); assert.ok(sh.money + sh.unpaid > 50_000n * U);
    if (journey) { const j = await journey; say(`journey ended with ${j.code}: ${j.out.trim().split("\n").pop()?.slice(0, 160)}`); const ser = K.lines(/SERVING .*launched/)[0], at = /^\[(\d\d:\d\d:\d\d).*create \+ LaunchMarket/m.exec(j.out)?.[1]; say(`launch confirmed at ${at}, ${ser?.slice(0, 80)}`); }
    // ---- a stale feed (ETH) and a paused market (SOL), BTC goes on
    const guardian = load("protocol-owner"), halt = (on: boolean) => send([setHalt(cfg.pins.feedRelay!, { cfg: relay("SOL"), guardian: guardian.publicKey, halt: on })], [guardian]);
    silent.add("ETH"); await halt(true); await until("the pause shows in the keeper", 30, async () => K.lines(/PAUSED SOL/).length > 0 && /guardian stopped/.test(K.health().reasons.join())); const solMark = (await M(SOL)).markPrice, ethMark = (await M(ETH)).markPrice, ethFeed = price.ETH;
    price.SOL = (price.SOL * 97n) / 100n; price.BTC = (price.BTC * 1_005n) / 1_000n; await until("BTC goes on meanwhile", 120, () => near("BTC", 12n));
    await until("the stale feed is named", 200, async () => /price of ETH: .*feed price is \d+ s old/.test(K.health().reasons.join())); assert.equal((await M(SOL)).markPrice, solMark); say(`SOL stood still for the pause; health ${K.health().code}: ${K.health().reasons.join("; ").slice(0, 300)}`);
    await halt(false); await until("SOL moves again", 60, async () => (await M(SOL)).markPrice !== solMark); price.ETH = (ethFeed * 995n) / 1_000n; silent.delete("ETH"); await until("ETH moves again", 60, async () => (await M(ETH)).markPrice !== ethMark); await until("SOL and ETH are at their feeds", 400, async () => (await near("SOL", 12n)) && (await near("ETH", 26n)));
    assert.equal(shape(await F(strong.pfl)), calm, "strong was touched"); await until("the RiskControllers are cranked", 200, async () => K.health().controllers.cranks >= 3); const h = K.health(); say(`controllers ${JSON.stringify(h.controllers)}; cranks ${JSON.stringify(h.cranks)}; positions ${JSON.stringify(h.positions)}; rpc ${JSON.stringify(h.rpc)}; health ${h.code} ${h.reasons.join("; ")}`);
    for (const k of takers) { const p = await F(k); say(`takeover portfolio: ${p.legs.length} places, ${usd(p.capital + p.totalLockedMm)} USDC`); } assert.equal(await conserved(), 0n); say("vault = books"); await K.stop();

    // ---- part 2: no takeover money
    ({ s: K2 } = await Service.make("two", 0)); K2.start(); const e1 = await trader("e1", 1_000n), e2 = await trader("e2", 20_000n), e3 = await trader("e3", 5_000n); await until("the second keeper is well", 60, async () => K2!.health().code < 2); await trade(ETH, e1, e2, 9_000n); const mark0 = (await M(ETH)).markPrice, bufferBefore = (await M(ETH)).buffer; say("e1 (1000 USDC) is long 9000 ETH, alone on that side");
    const d2 = fall("ETH", 1_300n, 30, 3_000); await until("e1 is broke and closed", 900, async () => K2!.lines(/SEND LIQUIDATE/).length > 0 && (await F(e1.pfl)).legs.every((l) => l.rawBasis === 0n)); const x = await M(ETH), lost = Number((mark0 - x.markPrice) * 10_000n / mark0) / 100; assert.ok(lost > 9, `closed after a fall of only ${lost} %`); say(`closed ${lost} % down: ${K2.lines(/SEND LIQUIDATE/)[0].slice(25, 140)}; the buffer paid ${usd(bufferBefore - x.buffer)}`);
    await until("the wiped-out side is cleared", 60, async () => { const m = await M(ETH); return m.oiShort > 0n || m.rawBasisShort === 0n; }); say(K2.lines(/SEND CLEAR/).map((l) => l.slice(25, 160)).join(" | ") || "it was not wiped out"); await d2; await trade(ETH, e3, e2, 500n); say("somebody else opens in it again");
    assert.equal((await M(ETH)).status, 0); assert.equal(await conserved(), 0n); const gone = (await conn.getProgramAccounts(P, { commitment: "confirmed", filters: [{ dataSize: core.MARKET_SIZE }] })).map((a) => readMarket(a.pubkey, a.account.data)).filter((m) => m.dex.equals(dex) && m.status !== 0); assert.equal(gone.length, 0);
    for (const [n, k] of Object.entries(official)) assert.ok(await age(k) < 600, `${n}'s price is too old`); assert.equal(K2.lines(/ TAKEOVER /).length, 0);
  } finally { await K.stop().catch((e) => say(String(e))); await K2?.stop().catch((e) => say(String(e))); await stopFeeds(); }
  say("PASS");
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
