import { createPrices, capOf, REVIEWED, DEVNET_ROOM } from "../../src/lean/price/index.ts";
import { Rooms } from "../../src/lean/price/room.ts";
import { Node } from "../../src/lean/price/nodes.ts";
import { marketOf } from "../../src/lean/price/market.ts";
import { pumpPools } from "../../src/lean/price/testkit.ts";
import { Clock } from "../../src/lean/price/corpus/clock.ts";
import { Sim } from "../../src/lean/price/corpus/sim.ts";
import { expandUserPolicy, type FeedEvent } from "../../src/lean/pushfeed/user-policy.ts";
import { Keypair } from "@solana/web3.js";

const K = () => Keypair.generate().publicKey.toBase58();
const event = (p: FeedEvent["p"]): FeedEvent => ({ pf: 1, op: "feed", f: K(), m: K(), s: "TKN", d: 6, u: -6, p, t: "thin", g: [] });

async function main() {
  console.log("=== 1. #657: 3-pool partial emptying STILL raises room ===");
  const cap3 = (d: number[], feeBp: number, vol: number) => {
    const s = [...d].sort((a, b) => a - b), two = s[0]! + s[1]!, whole = two + s[2]!;
    return capOf(two, feeBp, (vol * two) / whole);
  };
  const base3 = cap3([100_000, 100_000, 10_000_000], 25, 2_000_000);
  for (const rem of [100_001, 50_000, 10_000, 100]) {
    const after = cap3([100_000, 100_000, rem], 25, 2_000_000);
    console.log(`  d2=$10M -> $${rem}: cap $${base3.toFixed(2)} -> $${after.toFixed(2)} (${((after / base3 - 1) * 100).toFixed(1)}%)`);
  }

  console.log("\n=== 2. #657: fee=0 (Meteora DAMM v2 dynamic fee) & organic volume attack profit ===");
  console.log(`  Meteora DAMM v2 dynamic fee (feeBp=0), depth=$1M, vol=$2M: old=$1000.00, new=$${capOf(1_000_000, 0, 2_000_000).toFixed(2)}`);
  const best = (room: number, depth: number, feeBp: number, paidVol: number, maxM = 1) =>
    room * (maxM - 0.011) - (depth * (Math.sqrt(1 + maxM) - 1) * feeBp) / 1e4 - (paidVol * feeBp) / 1e4;
  const r1bp = capOf(2_000_000, 1, 4_400_000), r25bp = capOf(1_000_000, 25, 2_200_000);
  console.log(`  $2M 1bp pool with $4.4M organic vol: room=$${r1bp.toFixed(2)}, 1-push (m=1) profit=$${best(r1bp, 2_000_000, 1, 0, 1).toFixed(2)}`);
  console.log(`  $1M 25bp pool with $2.2M organic vol: room=$${r25bp.toFixed(2)}, 1-push (m=1) profit=$${best(r25bp, 1_000_000, 25, 0, 1).toFixed(2)}`);
  console.log(`  $50k 1bp pool buying $110k vol ($11 fee) at m=6 (+600%): room=$${capOf(50_000, 1, 110_000).toFixed(2)}, profit=$${best(capOf(50_000, 1, 110_000), 50_000, 1, 110_000, 6).toFixed(2)}`);

  console.log("\n=== 3. #661: Price robot (rooms: false) restart during/after halt loses slot history ===");
  {
    const sim = await Sim.make({ markets: [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], seed: 1, slotMs: 400, devnet: true });
    (sim.cfg as { rooms?: boolean }).rooms = false;
    const on = 90 + 100; // 100s halt (t=90 to t=190)
    const read: { s: number; px: number }[] = [];
    const own = sim as unknown as { make: (...a: unknown[]) => any }, origMake = own.make;
    own.make = (...a: unknown[]) => {
      const p = origMake(...a);
      p.onReading = (_: string, r: any) => read.push({ s: sim.s - on, px: r.px });
      return p;
    };
    try {
      sim.start();
      sim.at(90, () => { sim.chain.pace(0); sim.solPool.set(sim.slot + 20, { price: sim.solPool.last.price * 1.2 }); });
      sim.at(140, () => { console.log(`  [rooms:false] disk at t=140s (50s into 100s halt): ${sim.stored}`); sim.restart(false); });
      sim.at(on, () => sim.chain.pace(400));
      await sim.run(on + 40);
      const stale = read.filter((r) => r.s > 0 && r.s < 55 && Math.abs(r.px - 1) < 0.01);
      console.log(`  [rooms:false] restart 50s into 100s halt -> stale pre-halt readings in [0,55s]: ${stale.length} (first at +${stale[0]?.s.toFixed(1)}s, px=$${stale[0]?.px.toFixed(4)})`);
    } finally { sim.close(); }
  }

  console.log("\n=== 4. #661: Orders feed (rooms: true) down during 180s halt (30s after last minute save) ===");
  {
    const sim = await Sim.make({ markets: [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], seed: 1, slotMs: 400, devnet: false });
    const on = 90 + 180; // 180s halt (t=90 to t=270)
    const read: { s: number; px: number }[] = [];
    const own = sim as unknown as { make: (...a: unknown[]) => any }, origMake = own.make;
    own.make = (...a: unknown[]) => {
      const p = origMake(...a);
      p.onReading = (_: string, r: any) => read.push({ s: sim.s - on, px: r.px });
      return p;
    };
    try {
      sim.start();
      sim.at(90, () => {
        sim.chain.pace(0);
        sim.solPool.set(sim.slot + 20, { price: sim.solPool.last.price * 1.2 });
        sim.impl.stop(); // process actually goes down at t=90s
      });
      sim.at(on, () => sim.chain.pace(400));
      sim.at(on + 5, () => {
        console.log(`  [rooms:true] disk when restarting 5s after 180s halt: more=${JSON.stringify(JSON.parse(sim.stored!).more)}`);
        sim.restart(false);
      });
      await sim.run(on + 30);
      const stale = read.filter((r) => r.s > 0 && r.s < 55 && Math.abs(r.px - 1) < 0.01);
      console.log(`  [rooms:true] down during 180s halt, up at +5s -> stale readings in [0,55s]: ${stale.length} (first at +${stale[0]?.s.toFixed(1)}s, px=$${stale[0]?.px.toFixed(4)})`);
    } finally { sim.close(); }
  }

  console.log("\n=== 5. #661: Rooms ignores nodes[i].stood (frozen provider crushes honest room, and room warms during halt) ===");
  {
    const sim = await Sim.make({ markets: [{ id: "A", dexVol: 0, pools: [{ kind: "cp", depth: 100_000 }] }], seed: 1, slotMs: 400, devnet: false });
    try {
      sim.start();
      sim.at(120, () => { sim.chain.pace(0); }); // halt from t=120 to t=3720 (1 hour!)
      await sim.run(120);
      const rBefore = sim.impl.room("A");
      await sim.run(3720);
      const rDuring = sim.impl.room("A");
      const h = JSON.parse(sim.impl.health());
      console.log(`  During 1h halt (all 3 nodes stood=${h.nodes.map((n: any) => n.stood).join(",")}): room warmed from $${rBefore.toFixed(2)} -> $${rDuring.toFixed(2)}`);
    } finally { sim.close(); }
  }
  {
    const sim = await Sim.make({ markets: [{ id: "A", dexVol: 0, pools: [{ kind: "cp", depth: 10_000 }] }], seed: 1, slotMs: 400, devnet: true });
    try {
      sim.start();
      await sim.run(130);
      // Provider 1 freezes at depth $10k; pool grows to $500k; Provider 0 hangs
      const freezeSlot = sim.slot;
      sim.world.providers[1]!.fault = { frozen: freezeSlot };
      sim.m("A").pools[0]!.set(sim.slot + 1, { depth: 500_000 });
      sim.world.providers[0]!.fault = { hang: true };
      await sim.run(400);
      const h = JSON.parse(sim.impl.health());
      console.log(`  Frozen node 2 (stood=${h.nodes[1].stood}) at $10k while real depth=$500k & node 1 hangs: devnet room=$${sim.impl.room("A").toFixed(2)} (should be ~$550 or $200 floor, not capped by frozen node)`);
    } finally { sim.close(); }
  }

  console.log("\n=== 6. #662: Provider 0 refusing (Retry-After: 10) blocks depths() / rooms.minute() ===");
  {
    const clock = new Clock(1_800_000_000_000), start = clock.t;
    const mints = Array.from({ length: 48 }, K), pools = pumpPools(mints.map((mint) => ({ mint, usd: 1 })));
    const ms = mints.map((mint, i) => marketOf(`m${i}`, expandUserPolicy({ ...event([["ps", pools.at[i]!, "SOL"]]), m: mint }))!);
    const slot = () => Math.floor(clock.t / 400), js = (a?: { owner: string; data: Buffer }) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null);
    let refuses = "none", saves = 0;
    const env = {
      now: () => clock.t, sleep: (n: number) => clock.sleep(n), log: () => {},
      store: { get: () => undefined, set: () => { saves++; } },
      fetch: (async (u: string, o: { body: string }) => {
        await clock.sleep(50); const j = JSON.parse(o.body);
        if (u.includes(refuses)) return new Response("", { status: 429, headers: { "retry-after": "10" } });
        return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(pools.accounts.get(k))) } });
      }) as unknown as typeof fetch,
    };
    // Provider 0 with maxAccounts:10 (24 calls) or 100 (2 calls) -> simulate 100 markets / 10 calls by maxAccounts: 15 (12 calls)
    const p = createPrices(env, { providers: [{ url: "https://one/", maxAccounts: 15 }, { url: "https://two/", maxAccounts: 100 }, { url: "https://three/", maxAccounts: 100 }], markets: ms, devnet: false });
    try {
      await clock.run(start + 130_000);
      const r0 = p.room("m0"), s0 = saves;
      refuses = "one";
      await clock.run(start + 130_000 + 600_000); // 10 minutes
      const r1 = p.room("m0"), s1 = saves;
      console.log(`  Provider 0 refusing 12 calls x 10s = 120s/loop over 10 min: rooms.minute() ran ${s1 - s0} times (expected 10), room rose $${r0.toFixed(2)} -> $${r1.toFixed(2)}`);
    } finally { p.stop(); }
  }

  console.log("\n=== 7. #662: THIRD_AHEAD_MS=15s too short for publicnode (maxAccounts:10, callsPerSecond:0.9) ===");
  {
    const clock = new Clock(1_800_000_000_000), start = clock.t;
    const mints = Array.from({ length: 48 }, K), pools = pumpPools(mints.map((mint) => ({ mint, usd: 1 })));
    const ms = mints.map((mint, i) => marketOf(`m${i}`, expandUserPolicy({ ...event([["ps", pools.at[i]!, "SOL"]]), m: mint }))!);
    const slot = () => Math.floor(clock.t / 400), js = (a?: { owner: string; data: Buffer }) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null);
    let refuses = "none";
    const env = {
      now: () => clock.t, sleep: (n: number) => clock.sleep(n), log: () => {},
      store: { get: () => undefined, set: () => {} },
      fetch: (async (u: string, o: { body: string }) => {
        await clock.sleep(50); const j = JSON.parse(o.body);
        if (u.includes(refuses)) return new Response("", { status: 429, headers: { "retry-after": "10" } });
        return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(pools.accounts.get(k))) } });
      }) as unknown as typeof fetch,
    };
    const p = createPrices(env, { providers: [{ url: "https://one/" }, { url: "https://two/", maxAccounts: 10, callsPerSecond: 0.6 }, { url: "https://three/", maxAccounts: 10, callsPerSecond: 0.9 }], markets: ms, devnet: false });
    try {
      await clock.run(start + 340_000);
      refuses = "two";
      let worst = 0, times = 0;
      for (let i = 1; i <= 120; i++) {
        await clock.run(start + 340_000 + i * 5_000);
        const n = ms.filter((m) => !(p.room(m.id) > 0)).length;
        worst = Math.max(worst, n); if (n) times++;
      }
      console.log(`  48 markets, Provider 2=publicnode (10 accts, 0.9/s, 0% refusals), Provider 1 refuses: ${times}/120 looks had up to ${worst}/48 markets at $0 room!`);
    } finally { p.stop(); }
  }

  console.log("\n=== 8. #662: Dead market causes third() to hammer Provider 2 every 5s ===");
  {
    const clock = new Clock(1_800_000_000_000), start = clock.t;
    const mints = Array.from({ length: 5 }, K), pools = pumpPools(mints.map((mint) => ({ mint, usd: 1 })));
    // Empty pool 0 (dead pool)
    const p0 = pools.accounts.get(pools.at[0]!)!;
    const vA = new (await import("@solana/web3.js")).PublicKey(p0.data.subarray(139, 171)).toBase58();
    const vaAcct = pools.accounts.get(vA)!;
    const zeroBuf = Buffer.from(vaAcct.data); zeroBuf.writeBigUInt64LE(0n, 64);
    pools.accounts.set(vA, { ...vaAcct, data: zeroBuf });
    const ms = mints.map((mint, i) => marketOf(`m${i}`, expandUserPolicy({ ...event([["ps", pools.at[i]!, "SOL"]]), m: mint }))!);
    const slot = () => Math.floor(clock.t / 400), js = (a?: { owner: string; data: Buffer }) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null);
    let calls3 = 0;
    const env = {
      now: () => clock.t, sleep: (n: number) => clock.sleep(n), log: () => {},
      store: { get: () => undefined, set: () => {} },
      fetch: (async (u: string, o: { body: string }) => {
        await clock.sleep(50); const j = JSON.parse(o.body);
        if (u.includes("three")) calls3++;
        return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(pools.accounts.get(k))) } });
      }) as unknown as typeof fetch,
    };
    const p = createPrices(env, { providers: [{ url: "https://one/" }, { url: "https://two/" }, { url: "https://three/" }], markets: ms, devnet: false });
    try {
      await clock.run(start + 300_000); // 5 minutes, all 3 providers healthy, 1 dead pool
      console.log(`  1 dead pool, all 3 providers healthy, 5 min: Provider 2 called ${calls3} times (before #662: ~5 depth calls vs ~60 with every-5s third())`);
    } finally { p.stop(); }
  }

  console.log("\n=== 9. 3-way merge (#657 + #661 + #662): old bought $20k room survives 117s if Provider 0 refuses at boot ===");
  {
    const clock = new Clock(1_800_000_000_000), start = clock.t;
    const mint = K(), pools = pumpPools([{ mint, usd: 1 }]);
    const m = { ...marketOf("A", expandUserPolicy({ ...event([["ps", pools.at[0]!, "SOL"]]), m: mint }))!, dexVol24hUsd: 40_000_000 };
    const slot = () => Math.floor(clock.t / 400), js = (a?: { owner: string; data: Buffer }) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null);
    let disk: string | undefined = JSON.stringify({
      mark: ["", false, ...Object.values(REVIEWED)].join(" "),
      rooms: { A: { v: 20_000, t: start, low: [[Math.floor(start / 60_000), 20_000]], words: [{ cap: 20_000, t: start }, { cap: 20_000, t: start }, null] } },
    });
    const env = {
      now: () => clock.t, sleep: (n: number) => clock.sleep(n), log: () => {},
      store: { get: () => disk, set: (v: string) => { disk = v; } },
      fetch: (async (u: string, o: { body: string }) => {
        await clock.sleep(50); const j = JSON.parse(o.body);
        if (u.includes("one") || u.includes("two")) return new Response("", { status: 429, headers: { "retry-after": "10" } });
        return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(pools.accounts.get(k))) } });
      }) as unknown as typeof fetch,
    };
    const p = createPrices(env, { providers: [{ url: "https://one/" }, { url: "https://two/", callsPerSecond: 0.6 }, { url: "https://three/" }], markets: [m], devnet: false });
    try {
      await clock.run(start + 100_000);
      console.log(`  At t=100s after deploy with old .room (Provider 0&1 429ing, Provider 2 healthy): room=$${p.room("A").toFixed(2)}`);
    } finally { p.stop(); }
  }

  console.log("\n=== 10. n PumpSwap markets as the feed runs (provider 2: 100 accounts, 0.6 a second; 1 and 3 no limit), provider 3 (or 1) refuses for 15 minutes ===");
  for (const [n, who] of [[32, "three"], [34, "three"], [48, "three"], [34, "one"]] as const) {
    const clock = new Clock(1_800_000_000_000), start = clock.t, mints = Array.from({ length: n }, K), pools = pumpPools(mints.map((mint) => ({ mint, usd: 1 })));
    const ms = mints.map((mint, i) => marketOf(`m${i}`, expandUserPolicy({ ...event([["ps", pools.at[i]!, "SOL"]]), m: mint }))!), slot = () => Math.floor(clock.t / 400), js = (a?: { owner: string; data: Buffer }) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null); let refuses = "none", two = 0;
    const env = { now: () => clock.t, sleep: (x: number) => clock.sleep(x), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async (u: string, o: { body: string }) => { await clock.sleep(50); const j = JSON.parse(o.body); if (u.includes("two")) two++; if (u.includes(refuses)) return new Response("", { status: 429, headers: { "retry-after": "10" } }); return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(pools.accounts.get(k))) } }); }) as unknown as typeof fetch };
    const p = createPrices(env, { providers: [{ url: "https://one/" }, { url: "https://two/", maxAccounts: 100, callsPerSecond: 0.6 }, { url: "https://three/" }], markets: ms, devnet: false });
    try {
      await clock.run(start + 340_000); const before = ms.filter((m) => !(p.room(m.id) > 0)).length; refuses = who; const seen: number[] = [];
      for (let i = 1; i <= 60; i++) { await clock.run(start + 340_000 + i * 15_000); seen.push(ms.filter((m) => !(p.room(m.id) > 0)).length); }
      console.log(`  ${n} markets, ${who} refuses: ${before} without a room before; then ${seen.filter((x) => x).length} of 60 looks with some, at worst ${Math.max(...seen)}, at the end ${seen.at(-1)}; provider 2 had ${two} calls`);
    } finally { p.stop(); }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
