/**
 * What was traded in the last 24 hours must not lift the room past twice what the depth gives: it stays when the money has left the pools, and somebody who trades with himself makes as much of it as he likes.
 * What the room binds and what not: README, "The room". Real Volumes (what DexScreener says) and real Rooms, three honest providers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Rooms, REVIEWED, DEVNET_ROOM, capOf, type Limits } from "./room.ts";
import { Volumes } from "./market.ts";
import { says, Plan, type MarketCfg, type Says } from "./pools.ts";
import { coin, pumpPools } from "./testkit.ts";
import { SOL_MINT, SOL_USD_LEG } from "../pushfeed/user-policy.ts";
import { rng } from "./corpus/world.ts";
import { readFileSync } from "node:fs";
import { before, both, cost, examples } from "../../../scripts/room-figures.ts";

const POOL = "Poo1111111111111111111111111111111111111111", T0 = 1_800_000_000_000;
/** what the depth alone gives */
const byDepth = (depth: number, feeBp: number, l: Readonly<Limits> = REVIEWED) => capOf(depth, feeBp, 0, l);
function world(devnet = false, limits?: Partial<Limits>, disk?: string) {
  let t = T0, h24 = 0;
  const env = { now: () => t, log: () => {}, sleep: async () => {}, store: { get: () => disk, set: (v: string) => { disk = v; } }, fetch: (async () => Response.json({ pairs: [{ pairAddress: POOL, volume: { h24 } }] })) as unknown as typeof fetch };
  const volumes = new Volumes(env), rooms = new Rooms(env, devnet, limits);
  /** so many minutes with this in the pool, and this much traded in it in 24 hours; the room after them */
  return async (minutes: number, depth: number, feeBp: number, vol: number): Promise<number> => {
    h24 = vol;
    for (let i = 0; i < minutes; i++) {
      t += 60_000; if (i % 10 === 0) await volumes.read([POOL]);
      const m = { id: "A", pools: [{ pool: POOL }], maxSpreadBps: 200, dexVol24hUsd: volumes.usd([POOL]) } as unknown as MarketCfg;
      for (const k of [0, 1, 2]) rooms.say(m, k, { px: 1, depth, feeBp, share: 1 } as Says);
      rooms.minute(["A"]);
    }
    return rooms.room("A");
  };
}

test("mainnet: $40m were traded today and the pool is emptied from $400,000 to $100: a minute later the room is that of $100", async () => {
  const run = world(), was = await run(14 * 60, 400_000, 25, 40e6), now = await run(1, 100, 25, 40e6);
  assert.ok(was >= byDepth(400_000, 25), `$${was}`); assert.ok(now <= 2 * byDepth(100, 25), `$${now} a side over $100`);
});
test("the orders feed on devnet, the same: the floor of $200 is all that is left", async () => {
  const run = world(true, DEVNET_ROOM), was = await run(3, 400_000, 25, 40e6), now = await run(1, 100, 25, 40e6);
  assert.ok(was >= 40_000, `$${was}`); assert.equal(now, 200);
});

/** an example, not a bound (scripts/room-examples.md, 1): a doubling and back with empty hands, long up, short down, nobody trades against it; what he paid for his volume taken off */
const OWN: [string, number, number][] = [["control: none, 25 bp", 25, 0], ["control: none, 1 bp", 1, 0], ["$10m in a pool of 1 bp", 1, 10e6], ["$40m in a pool of 1 bp", 1, 40e6], ["$500,000 in a pool of 1 bp", 1, 500_000], ["$110,000 in a pool of 25 bp", 25, 110_000], ["$40m in a pool of 25 bp", 25, 40e6]];
for (const [name, feeBp, vol] of OWN) test(`volume that somebody makes over $50,000 of others to have more room: ${name}. For one doubling from empty hands it brings no more than none`, async () => {
  const r = await world()(14 * 60, 50_000, feeBp, vol), push = (room: number) => room * both(2) - cost(50_000, feeBp, 2), own = push(r) - (vol * feeBp) / 1e4, none = push(byDepth(50_000, feeBp)); assert.ok(own <= none + 0.01, `a room of $${r.toFixed(2)}, the push brings $${own.toFixed(2)}, without the volume $${none.toFixed(2)}`);
});
test("scripts/room-examples.md is what scripts/room-figures.ts prints, whole", () => assert.equal(readFileSync(new URL("../../../scripts/room-examples.md", import.meta.url), "utf8"), examples()));

test("whatever is traded, at any fee: the volume gives no more than the depth that is there does, 20 cents for a dollar of fees at the most, and with the same depth and fee the room is not over that of the rule before", () => {
  const rnd = rng(7); let some = 0;
  for (let i = 0; i < 20_000; i++) {
    const depth = 10 ** (8 * rnd()), feeBp = [0, 0.5, 1, 2, 4, 16, 25, 30, 100, 400][Math.floor(10 * rnd())]!, vol = 10 ** (9 * rnd()), own = byDepth(depth, feeBp), more = capOf(depth, feeBp, vol) - own, fees = (vol * feeBp) / 1e4, near = 1 + 1e-9;
    assert.ok(more >= 0 && more <= own * near + 1e-9, `$${more} for $${vol} over $${own}`); assert.ok(more <= 0.2 * fees * near + 1e-9, `$${more} for fees of $${fees}`); if (more > 0) some++;
    assert.ok(own + more <= before(depth, feeBp, vol) * near + 1e-9, `$${own + more}, before $${before(depth, feeBp, vol)}`);
    assert.ok(capOf(depth, feeBp, vol, DEVNET_ROOM) <= 2 * byDepth(depth, feeBp, DEVNET_ROOM) * near, "devnet");
  }
  assert.ok(some > 10_000, `${some}`);
});

/** three pools of one token, as the real reader sees them (testkit's PumpSwap pools, as room-three.test.ts): the call sets their depths, in dollars, and gives what `says` reads of them */
function threePools(): (depths: number[]) => Says {
  const mint = Keypair.generate().publicKey.toBase58(), made = pumpPools([0, 1, 2].map(() => ({ mint, usd: 1 })));
  const m: MarketCfg = { id: "A", pools: made.at.map((pool) => ({ dex: "pumpswap" as const, pool, baseMint: mint, quoteMint: SOL_MINT, baseDecimals: 6, quoteDecimals: 9 })), quote: { ...SOL_USD_LEG }, maxSpreadBps: 200, dexVol24hUsd: 0 };
  const sol = new PublicKey(SOL_MINT).toBuffer();
  return (depths) => {
    // both sides of each pool together, in dollars
    made.at.forEach((pool, i) => {
      const d = made.accounts.get(pool)!.data;
      for (const o of [139, 171]) {
        const k = new PublicKey(d.subarray(o, o + 32)).toBase58(), isSol = made.accounts.get(k)!.data.subarray(0, 32).equals(sol);
        made.accounts.set(k, coin(isSol ? SOL_MINT : mint, BigInt(Math.round(isSol ? (depths[i]! / 2 / 200) * 1e9 : (depths[i]! / 2) * 1e6))));
      }
    });
    const s = says(m, made.accounts, new Plan(), true); assert.ok(s, "no price"); return s;
  };
}

test("three pools: when the deepest one is emptied to a small rest that still lives the room does not rise, whatever was traded", () => {
  // 1,000 cases: each goes through the whole reader (0.3 ms), and the tests beside it run on a clock
  // the real reader gives the share of three pools: 0 (`says`, pools.ts), so what was traded counts for nothing, whatever it is
  const rnd = rng(11), pools = threePools(); let rose = 0;
  for (let i = 0; i < 1_000; i++) {
    const d = [0, 1, 2].map(() => 10 ** (2 + 5 * rnd())).sort((a, b) => a - b), vol = 10 ** (9 * rnd()), feeBp = [1, 5, 25, 100][Math.floor(4 * rnd())]!;
    const full = pools(d), less = pools([d[0]!, d[1]!, Math.max(0.001, 0.001 * d[0]! * rnd())]);
    assert.equal(full.share, 0); assert.equal(less.share, 0);
    if (capOf(less.depth, feeBp, vol * less.share) > capOf(full.depth, feeBp, vol * full.share) * (1 + 1e-9)) rose++;
  }
  assert.equal(rose, 0, `it rose in ${rose} of 1,000`);
});

test("three pools: whatever is left in the deepest one, the room is never more than twice what the depth of the pools that have to be moved gives; the room never grows by it, and that depth never grows by it", () => {
  // the real reader gives the share (0) and the depth of the two smaller pools: the room is what those give, whatever was traded
  const rnd = rng(12), pools = threePools(); let rose = 0;
  for (let i = 0; i < 1_000; i++) {
    const d = [0, 1, 2].map(() => 10 ** (2 + 5 * rnd())).sort((a, b) => a - b), vol = 10 ** (9 * rnd()), feeBp = [1, 5, 25, 100][Math.floor(4 * rnd())]!, less = [d[0]!, d[1]!, d[2]! * rnd()];
    const full = pools(d), part = pools(less), cap = (s: Says) => capOf(s.depth, feeBp, vol * s.share);
    assert.ok(part.depth <= full.depth * (1 + 1e-9), `${d} to ${less[2]}`); assert.ok(cap(part) <= 2 * byDepth(full.depth, feeBp) * (1 + 1e-9), `${d} to ${less[2]}`); if (cap(part) > cap(full) * (1 + 1e-9)) rose++;
  }
  assert.equal(rose, 0, "the room rose when the deepest was emptied");
});
test("what the feed remembers from before this rule: bought room is gone with the first minute, honest room does not start from nothing", async () => {
  // as the head before wrote it: $1m at 25 bp with $2m a day has $2,100; $50,000 at 1 bp with $40m a day had $20,000
  const memory = (v: number) => JSON.stringify({ mark: ["", false, ...Object.values(REVIEWED)].join(" "), rooms: { A: { v, t: T0, low: [[Math.floor(T0 / 60_000), v]], words: [{ cap: v, t: T0 }, { cap: v, t: T0 }, null] } } });
  assert.equal(await world(false, undefined, memory(2_100))(1, 1_000_000, 25, 2e6), 2_100); const r = await world(false, undefined, memory(20_000))(1, 50_000, 1, 40e6); assert.ok(r <= 2 * byDepth(50_000, 1), `$${r}`);
});

test("a start in a minute when nobody answers: words that were worked out by the rule before do not hold bought room up, words by this rule do hold", async () => {
  const t = T0, old = { mark: ["", false, ...Object.values(REVIEWED)].join(" "), rooms: { A: { v: 20_000, t, low: [[Math.floor(t / 60_000), 20_000]], words: [{ cap: 20_000, t }, { cap: 20_000, t }, null] } } };
  const room = (disk: unknown) => new Rooms({ now: () => t + 1_000, log: () => {}, sleep: async () => {}, store: { get: () => JSON.stringify(disk), set: () => {} }, fetch }, false).room("A");
  assert.equal(room(old), 0); assert.equal(room({ ...old, rule: 2 }), 20_000);
});

/** 26 Dec 2026 06:09Z, slot 486091801: what lay in the pools of the launch's tokens, USD, and what was traded in them in 24 hours; the lowest fee is 25 bp (pm-cost-0126) */
const SEEN: [string, number, number][] = [["PENGU", 1_713_704, 33_370], ["Fartcoin", 3_936_250, 116_973], ["WIF", 3_317_674, 44_213], ["jellyjelly", 2_557_343, 154_962], ["USELESS", 2_927_161, 924_697], ["CLAUDIA", 436_595, 276_676], ["AgenC", 189_806, 113_325], ["RAY", 9_010_946, 481_059]];
test("honest tokens with a fee of 25 bp keep the room they had: what was really traded in them is under the limit", () => { for (const [name, depth, vol] of SEEN) assert.ok(Math.abs(capOf(depth, 25, vol) - Math.min(20_000, 0.0011 * depth + 0.0005 * vol)) < 1e-6, name); });
