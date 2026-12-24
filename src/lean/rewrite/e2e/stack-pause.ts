/**
 * rewrite/e2e/stack-pause.ts — a stranger's market and one of our own are paused, with old prices, while a BTC trader goes under. The installed keeper against a stack deployed on a LOCAL surfpool. Settings: stack.ts;
 * JOURNEY_CMD="…journey2 local --price-move-bps=0 --feed="   launches a market on the feed that is put behind it
 * First the keeper takes positions over in SOL (into a portfolio of ours) and in the launched market on the SOL feed (into a portfolio for users' markets). Then the guardian pauses both until their prices are too old for
 * every transaction that needs them. The BTC trader, who holds the stale launched market as well, must be taken over like anybody else, with money left and without the buffer.
 */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { parseRelayCfg, setHalt } from "../vendor/companions/feedrelay.js";
import { F, M, Service, U, age, cfg, command, conn, conserved, load, manifest, near, official, post, price, refresh, say, send, sleep, startFeeds, stopFeeds, trade, trader, until } from "./stack.js";

const { BTC, SOL } = official, usd = (x: bigint) => (Number(x) / 1e6).toFixed(2), holds = async (k: PublicKey, m: PublicKey) => (await F(k)).legs.some((l) => l.market.equals(m) && l.rawBasis > 0n);
const fall = async (s: string, bps: bigint, steps: number) => { const d = (price[s] * bps) / 10_000n / BigInt(steps); for (let i = 0; i < steps; i++) { price[s] -= d; await post(s); await sleep(3_000); } };
const relayOf = async (m: PublicKey) => { for (const { pubkey, account } of await conn.getProgramAccounts(cfg.pins.feedRelay!, "confirmed")) try { if (parseRelayCfg(account.data).market.equals(m)) return pubkey; } catch { /* another kind of account */ } throw new Error("no relay"); };

async function main() {
  await startFeeds(); const { s: K, takers, users } = await Service.make("pause", 2, 5_000, 1); K.start();
  try {
    await until("the keeper is well", 120, async () => K.health().code < 2 && K.health().markets.served >= 3);
    const j = await command(`${process.env.JOURNEY_CMD}SOL`, "journey"), k = /new market (\w{32,44}) number/.exec(j.out)?.[1]; assert.ok(k, j.out.slice(-300)); const J = new PublicKey(k), relayJ = await relayOf(J), relaySol = new PublicKey(manifest.markets.SOL.relayCfg); say(`launched on the SOL feed: ${k}`);
    await until("it is served and at its feed", 300, async () => { const m = (await M(J)).markPrice, d = m > price.SOL ? m - price.SOL : price.SOL - m; return K.log().includes(`SERVING ${k.slice(0, 8)}`) && d * 10_000n < price.SOL * 30n; });
    const rich = await trader("rich", 100_000n), a = await trader("a", 1_000n), b = await trader("b", 1_000n); await trade(SOL, a, rich, 9_500n); await trade(J, b, rich, 9_500n); say("a is long 9500 SOL, b 9500 of the launched market, each with 1000 USDC");
    const down = fall("SOL", 660n, 30); await until("a was taken over into a portfolio of ours", 900, async () => (await Promise.all(takers.map((t) => holds(t, SOL)))).some(Boolean)); await until("b was taken over into the users' portfolio", 1_200, () => holds(users[0], J)); await down;
    for (const t of takers) assert.equal(await holds(t, J), false); assert.equal(await holds(users[0], SOL), false); const inJ = ((await F(users[0])).legs.find((l) => l.market.equals(J))!.rawBasis * (await M(J)).markPrice) / U; say(`we hold ${usd(inJ)} USDC (units at the mark) of the launched market`); assert.ok(inJ <= 1_000n * U);
    const weak = await trader("weak", 1_000n), pays0 = (await M(BTC)).buffer; await trade(BTC, weak, rich, 8_500n); await trade(J, weak, rich, 400n);
    const guardian = load("protocol-owner"), halt = (relay: PublicKey, on: boolean) => send([setHalt(cfg.pins.feedRelay!, { cfg: relay, guardian: guardian.publicKey, halt: on })], [guardian]); await halt(relayJ, true); await halt(relaySol, true); say("the guardian paused SOL and the launched market");
    await until("both prices are too old", 900, async () => (await age(SOL)) > Number((await M(SOL)).maxStaleness) && (await age(J)) > Number((await M(J)).maxStaleness)); say(`health ${K.health().code}: ${K.health().reasons.join("; ").slice(0, 400)}`);
    const from = K.lines(/ TAKEN OVER /).length, d2 = fall("BTC", 800n, 30); await until("weak's BTC was taken over", 900, async () => (await Promise.all(takers.map((t) => holds(t, BTC)))).some(Boolean)); await d2; await until("BTC's mark is at its feed", 900, () => near("BTC", 12n)); await sleep(15_000);
    const took = K.lines(/ TAKEN OVER /).slice(from); for (const l of took) say(l.slice(25, 260)); assert.ok(took.length > 0 && !(await holds(users[0], BTC)));
    await halt(relayJ, false); await halt(relaySol, false); await until("both move again", 200, async () => (await age(SOL)) < 300 && (await age(J)) < 300);
    await send(refresh(await F(weak.pfl))); const w = await F(weak.pfl), money = w.capital + w.totalLockedMm; say(`weak keeps ${usd(money)} USDC of 1000 after a fall of 8 % on 8500; BTC's buffer paid ${usd(pays0 - (await M(BTC)).buffer)}`); assert.ok(money > 200n * U); assert.equal((await M(BTC)).buffer, pays0); for (const m of [BTC, SOL, J]) assert.equal((await M(m)).status, 0);
    assert.equal(K.lines(/SEND LIQUIDATE|WIND/).length, 0); assert.equal(await conserved(), 0n); say(`health ${K.health().code}: ${K.health().reasons.join("; ").slice(0, 300)}; rpc ${JSON.stringify(K.health().rpc).slice(0, 300)}`);
  } finally { await K.stop().catch((e) => say(String(e))); await stopFeeds(); }
  say("PASS");
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
