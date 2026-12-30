import { createPrices, capOf, REVIEWED, DEVNET_ROOM } from "../../src/lean/price/index.ts";
import { Rooms } from "../../src/lean/price/room.ts";
import { Node } from "../../src/lean/price/nodes.ts";
import { marketOf } from "../../src/lean/price/market.ts";
import { pumpPools } from "../../src/lean/price/testkit.ts";
import { rng } from "../../src/lean/price/corpus/world.ts";
import { Clock } from "../../src/lean/price/corpus/clock.ts";
import { Sim } from "../../src/lean/price/corpus/sim.ts";
import { expandUserPolicy, type FeedEvent } from "../../src/lean/pushfeed/user-policy.ts";
import { Keypair } from "@solana/web3.js";

const K = () => Keypair.generate().publicKey.toBase58();
const event = (p: FeedEvent["p"]): FeedEvent => ({ pf: 1, op: "feed", f: K(), m: K(), s: "TKN", d: 6, u: -6, p, t: "thin", g: [] });

async function main() {
  console.log("\n=== 10. n PumpSwap markets as the feed runs (provider 2: 100 accounts, 0.6 a second; 1 and 3 no limit), provider 3 (or 1) refuses for 15 minutes ===");
  for (const n of [32, 33, 34, 48]) for (const [ms1, jitter] of [[20, 0], [37, 0], [61, 0], [83, 0], [100, 0], [61, 3], [100, 3], [61, 30]] as const) { const who = "three", r = rng(5);
    const clock = new Clock(1_800_000_000_000), start = clock.t, mints = Array.from({ length: n }, K), pools = pumpPools(mints.map((mint) => ({ mint, usd: 1 })));
    const ms = mints.map((mint, i) => marketOf(`m${i}`, expandUserPolicy({ ...event([["ps", pools.at[i]!, "SOL"]]), m: mint }))!), slot = () => Math.floor(clock.t / 400), js = (a?: { owner: string; data: Buffer }) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null); let refuses = "none", two = 0;
    const env = { now: () => clock.t, sleep: (x: number) => clock.sleep(x + jitter * r()), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async (u: string, o: { body: string }) => { await clock.sleep(ms1); const j = JSON.parse(o.body); if (u.includes("two")) two++; if (u.includes(refuses)) return new Response("", { status: 429, headers: { "retry-after": "10" } }); return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(pools.accounts.get(k))) } }); }) as unknown as typeof fetch };
    const p = createPrices(env, { providers: [{ url: "https://one/" }, { url: "https://two/", maxAccounts: 100, callsPerSecond: 0.6 }, { url: "https://three/" }], markets: ms, devnet: false });
    try {
      await clock.run(start + 340_000); const before = ms.filter((m) => !(p.room(m.id) > 0)).length; refuses = who; const seen: number[] = [];
      for (let i = 1; i <= 60; i++) { await clock.run(start + 340_000 + i * 15_000); seen.push(ms.filter((m) => !(p.room(m.id) > 0)).length); }
      console.log(`  ${n} markets, answers after ${ms1} ms, timers late by up to ${jitter} ms: ${before} without a room before; then ${seen.filter((x) => x).length} of 60 looks with some, at worst ${Math.max(...seen)}, at the end ${seen.at(-1)}; provider 2 had ${two} calls`);
    } finally { p.stop(); }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
