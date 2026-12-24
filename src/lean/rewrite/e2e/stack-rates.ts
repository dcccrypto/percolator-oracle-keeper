/**
 * rewrite/e2e/stack-rates.ts — how many requests the installed keeper makes with 3 and with 6 relay markets, and what a small budget costs in freshness. Settings: stack.ts; the stack should be a new one (no positions).
 *
 *   SECS=150        length of each measurement      GATEWAY=http://127.0.0.1:PORT   optional: a copy of the gateway that KEEPER_RPC points to; its own count is printed too      JOURNEY_CMD="…journey2 local --price-move-bps=0 --feed="
 * Calm = every feed moves by up to 3 bps at a post. Fast = every feed falls about 1.2 % a minute, which no budget can follow at 6 bps a step if the keeper takes more than 3 s for one.
 */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { F, KEEPER_RPC, M, Service, age, command, conserved, motion, official, price, say, send, refresh, sleep, startFeeds, stopFeeds, trade, trader, until } from "./stack.js";

const SECS = Number(process.env.SECS ?? 150), GW = process.env.GATEWAY; assert.ok(!GW || !/:8821/.test(GW));
const gateway = async () => (GW ? ((await (await fetch(`${GW}/stats`)).json()) as any) : null), label = new URL(KEEPER_RPC).pathname.slice(1), rows: string[] = [];
const calm = () => { for (const s of Object.keys(price)) price[s] += (price[s] * BigInt(Math.round((Math.random() - 0.5) * 60))) / 100_000n; }, fast = () => { for (const s of Object.keys(price)) price[s] -= (price[s] * 8n) / 10_000n; };

async function measure(name: string, K: Service, markets: { k: PublicKey; feed: string }[], f: () => void) {
  motion.f = f; await sleep(20_000); const a = K.health(), g = await gateway(), t = Date.now(); let oldest = 0, widest = 0, slow = 0, n = 0;
  while (Date.now() - t < SECS * 1000) { for (const x of markets) { const m = await M(x.k), d = Number(((m.markPrice > price[x.feed] ? m.markPrice - price[x.feed] : price[x.feed] - m.markPrice) * 10_000n) / price[x.feed]); widest = Math.max(widest, d); oldest = Math.max(oldest, await age(x.k)); } const h = K.health(); slow += h.roundMs; n++; await sleep(5_000); }
  const b = K.health(), g2 = await gateway(), min = (b.uptimeSec - a.uptimeSec) / 60, d = Object.fromEntries(Object.entries(b.rpc.calls as Record<string, number>).map(([k, v]) => [k, Number(((v - (a.rpc.calls[k] ?? 0)) / min).toFixed(1))]).filter(([, v]) => v)), sum = (Object.values(d) as number[]).reduce((x, y) => x + y, 0);
  const up = (x: any): number => { const v = x.upByLabel[label] ?? 0; return typeof v === "number" ? v : (Object.values(v) as number[]).reduce((q, y) => q + y, 0); }, line = `${name}: ${sum.toFixed(0)}/min = ${(sum / 60).toFixed(2)}/s ${JSON.stringify(d)}; cranks ${((b.cranks.sent - a.cranks.sent) / min).toFixed(1)} tx/min, widest gap ${widest} bps, oldest price ${oldest} slots, round ${(slow / n / 1000).toFixed(1)} s, rounds failed ${b.roundsFailed - a.roundsFailed} of ${b.rounds - a.rounds}, not sent ${b.cranks.noVerdict - a.cranks.noVerdict}, health ${b.code} ${b.reasons.join("; ").slice(0, 200)}${g ? `; gateway upstream ${((up(g2) - up(g)) / min).toFixed(0)}/min for /${label}, ${((g2.upstreamCalls - g.upstreamCalls) / min).toFixed(0)}/min in all, expired ${g2.expired - g.expired}` : ""}`;
  rows.push(line); say(line);
}
async function main() {
  await startFeeds(); const { s: K } = await Service.make("rates", 2), three = Object.entries(official).map(([s, k]) => ({ k, feed: s })), only = (process.env.PHASES ?? "idle3,calm3,fast3,calm6,fast6").split(","); K.start();
  try {
    await until("the keeper is well", 120, async () => K.health().code < 2 && K.health().markets.served >= 3); if (only.includes("idle3")) await measure(`${three.length} markets, no positions, calm`, K, three, calm);
    const a = await trader("a", 100_000n), b = await trader("b", 100_000n); for (const x of three) await trade(x.k, a, b, 5_000n); await sleep(15_000);
    if (only.includes("calm3")) await measure("3 markets with positions, calm", K, three, calm); if (only.includes("fast3")) { await measure("3 markets with positions, fast", K, three, fast); motion.f = calm; }
    if (only.some((x) => /6/.test(x))) {
      const more: { k: PublicKey; feed: string }[] = []; for (const feed of Object.keys(official)) { const j = await command(`${process.env.JOURNEY_CMD}${feed}`, `journey-${feed}`), k = /new market (\w{32,44}) number/.exec(j.out)?.[1]; assert.ok(k, j.out.slice(-300)); more.push({ k: new PublicKey(k), feed }); }
      await until("6 markets are served", 90, async () => K.health().markets.served >= 6); await until("every mark is at its feed", 600, async () => { for (const x of [...three, ...more]) { const m = (await M(x.k)).markPrice, d = m > price[x.feed] ? m - price[x.feed] : price[x.feed] - m; if (d * 10_000n > price[x.feed] * 26n) return false; } return true; });
      for (const x of more) { await send(refresh(await F(a.pfl))); await trade(x.k, a, b, 5_000n); } await sleep(15_000);
      if (only.includes("calm6")) await measure("6 markets with positions, calm", K, [...three, ...more], calm); if (only.includes("fast6")) await measure("6 markets with positions, fast", K, [...three, ...more], fast);
    }
    assert.equal(await conserved(), 0n);
  } finally { await K.stop(); await stopFeeds(); }
  say(`PASS\n${rows.join("\n")}`);
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
