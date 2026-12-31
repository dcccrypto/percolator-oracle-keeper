/**
 * The room after a large day's volume, over a pool that holds little. Real pool reader (says), real Volumes (what DexScreener says), real Rooms, three providers that agree.
 * A day's volume stays at $40m all through; only the pool's vaults change. Copied into src/lean/price/ of the ref that is looked at (.github/workflows/scene-room-depth.yml).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as R from "./room.ts";
import { Volumes } from "./market.ts";
import { says, Plan, type MarketCfg } from "./pools.ts";
import { coin, pumpPools } from "./testkit.ts";
import { SOL_MINT, SOL_USD_LEG } from "../pushfeed/user-policy.ts";

const VOL = 40e6, DEEP = 400_000;
type Kind = "devnet" | "mainnet";
function world(kind: Kind) {
  let t = 1_800_000_000_000, disk: string | undefined;
  const mint = Keypair.generate().publicKey.toBase58(), made = pumpPools([{ mint, usd: 1 }]), pool = made.at[0]!;
  const env = { now: () => t, log: () => {}, sleep: async () => {}, store: { get: () => disk, set: (v: string) => { disk = v; } }, fetch: (async () => Response.json({ pairs: [{ pairAddress: pool, volume: { h24: VOL } }] })) as unknown as typeof fetch };
  const volumes = new Volumes(env);
  // the orders feed on devnet passes DEVNET_ROOM; a ref that has none takes its own devnet rule
  const Rooms = R.Rooms as unknown as new (e: typeof env, devnet: boolean, set?: object) => InstanceType<typeof R.Rooms>;
  const rooms = new Rooms(env, kind === "devnet", kind === "devnet" ? (R as { DEVNET_ROOM?: object }).DEVNET_ROOM : undefined);
  const vaults = [...made.accounts].filter(([, a]) => a.data.length === 165).map(([k]) => k);
  assert.equal(vaults.length, 2);
  const sol = new PublicKey(SOL_MINT).toBuffer();
  /** both sides of the pool together, in dollars: the token at $1, SOL at $200 */
  const fill = (depth: number) => {
    for (const k of vaults) {
      const isSol = made.accounts.get(k)!.data.subarray(0, 32).equals(sol);
      made.accounts.set(k, coin(isSol ? SOL_MINT : mint, BigInt(Math.round(isSol ? (depth / 2 / 200) * 1e9 : (depth / 2) * 1e6))));
    }
  };
  let said: ReturnType<typeof says>;
  const run = async (minutes: number): Promise<number> => {
    for (let i = 0; i < minutes; i++) {
      t += 60_000; if (i % 10 === 0) await volumes.read([pool]);
      const m: MarketCfg = { id: "A", pools: [{ dex: "pumpswap", pool, baseMint: mint, quoteMint: SOL_MINT, baseDecimals: 6, quoteDecimals: 9 }], quote: { ...SOL_USD_LEG }, maxSpreadBps: 200, dexVol24hUsd: volumes.usd([pool]) };
      assert.equal(m.dexVol24hUsd, VOL);
      for (const k of [0, 1, 2]) { said = says(m, made.accounts, new Plan(), true); rooms.say(m, k, said); }
      rooms.minute(["A"]);
    }
    return rooms.room("A");
  };
  return { fill, run, said: () => said };
}
const show = (row: string, o: Record<string, unknown>) => console.log(`SCENE ${process.env.SCENE_REF} | ${row} | ${Object.entries(o).map(([k, v]) => `${k}=${typeof v === "number" ? Math.round(v * 100) / 100 : v}`).join(" ")}`);
/** the most that may be left over a pool of `depth`: twice what the depth alone gives, and on devnet never under the floor of $200 */
const most = (kind: Kind, depth: number) => (kind === "devnet" ? Math.max(200, 2 * 0.1 * depth) : 2 * 0.0011 * depth);

for (const kind of ["devnet", "mainnet"] as const) {
  for (const left of [100, 10_000]) {
    test(`${kind}: $400,000 for 14 hours, then $${left}: a minute later the room is that of $${left}`, async () => {
      const w = world(kind); w.fill(DEEP); const before = await w.run(14 * 60);
      assert.equal(Math.round(w.said()!.depth), DEEP);
      w.fill(left); const after = await w.run(1);
      assert.equal(Math.round(w.said()!.depth), left);
      show(`${kind} ${DEEP}->${left}`, { before, after, atMost: most(kind, left), feeBp: w.said()!.feeBp });
      assert.ok(before >= 440 - 1e-6, `the room was not high before: $${before}`);
      assert.ok(after <= most(kind, left) + 1e-6, `$${after} a side over $${left}`);
    });
  }
  test(`${kind}: a pool of $100 from the start, 14 hours`, async () => {
    const w = world(kind); w.fill(100); const after = await w.run(14 * 60);
    show(`${kind} from-start 100`, { after, atMost: most(kind, 100), depth: w.said()!.depth });
    assert.ok(after <= most(kind, 100) + 1e-6, `$${after} a side over $100`);
  });
  test(`${kind}: $400,000, then nothing at all in the vaults`, async () => {
    const w = world(kind); w.fill(DEEP); const before = await w.run(14 * 60);
    w.fill(0); const one = await w.run(1), said = w.said(), three = await w.run(2);
    show(`${kind} ${DEEP}->0`, { before, after1min: one, after3min: three, saysNothing: said === undefined, price: said?.px ?? "none" });
    assert.ok(before >= 440 - 1e-6, `the room was not high before: $${before}`);
    assert.equal(said?.px, undefined, "a price over an empty pool");
    assert.ok(three <= most(kind, 0) + 1e-6, `$${three} a side over nothing`);
  });
}

// ---- three pools of one token, each filled by itself. The room counts the two smaller (their middle price is theirs) and the volume in that part of the whole ----
type Three = [number, number, number];
function three(kind: Kind, vol: number) {
  let t = 1_800_000_000_000, disk: string | undefined;
  const mint = Keypair.generate().publicKey.toBase58(), made = pumpPools([0, 1, 2].map(() => ({ mint, usd: 1 })));
  // DexScreener says the whole day's volume, all of it of the third pool
  const answer = (async () => Response.json({ pairs: made.at.map((pairAddress, i) => ({ pairAddress, volume: { h24: i === 2 ? vol : 0 } })) })) as unknown as typeof fetch;
  const env = { now: () => t, log: () => {}, sleep: async () => {}, store: { get: () => disk, set: (v: string) => { disk = v; } }, fetch: answer };
  const volumes = new Volumes(env);
  const Rooms = R.Rooms as unknown as new (e: typeof env, devnet: boolean, set?: object) => InstanceType<typeof R.Rooms>;
  const rooms = new Rooms(env, kind === "devnet", kind === "devnet" ? (R as { DEVNET_ROOM?: object }).DEVNET_ROOM : undefined);
  const sol = new PublicKey(SOL_MINT).toBuffer();
  /** both sides of each pool together, in dollars */
  const fill = (depths: Three) => made.at.forEach((pool, i) => {
    const d = made.accounts.get(pool)!.data;
    for (const o of [139, 171]) {
      const k = new PublicKey(d.subarray(o, o + 32)).toBase58(), isSol = made.accounts.get(k)!.data.subarray(0, 32).equals(sol);
      made.accounts.set(k, coin(isSol ? SOL_MINT : mint, BigInt(Math.round(isSol ? (depths[i]! / 2 / 200) * 1e9 : (depths[i]! / 2) * 1e6))));
    }
  });
  let said: ReturnType<typeof says>;
  /** so many minutes: the highest room of them and the one at their end */
  const run = async (minutes: number) => {
    let max = 0;
    for (let i = 0; i < minutes; i++) {
      t += 60_000; if (i % 10 === 0) await volumes.read(made.at);
      const m: MarketCfg = { id: "A", pools: made.at.map((pool) => ({ dex: "pumpswap" as const, pool, baseMint: mint, quoteMint: SOL_MINT, baseDecimals: 6, quoteDecimals: 9 })), quote: { ...SOL_USD_LEG }, maxSpreadBps: 200, dexVol24hUsd: volumes.usd(made.at) };
      assert.equal(m.dexVol24hUsd, vol);
      for (const k of [0, 1, 2]) { said = says(m, made.accounts, new Plan(), true); rooms.say(m, k, said); }
      rooms.minute(["A"]); max = Math.max(max, rooms.room("A"));
    }
    return { max, end: rooms.room("A") };
  };
  return { fill, run, said: () => said };
}
const twoSmaller = (d: number[]) => [...d].sort((a, b) => a - b).slice(0, 2).reduce((n, x) => n + x, 0);
/** 14 hours as `from`, then the third pool at `to` for 14 hours */
async function changed(kind: Kind, vol: number, from: Three, to: number) {
  const w = three(kind, vol); w.fill(from); const before = (await w.run(14 * 60)).end;
  assert.equal(Math.round(w.said()!.depth), twoSmaller(from), "depth that was read before");
  const after: Three = [from[0], from[1], to]; w.fill(after);
  const m1 = await w.run(1), h2 = await w.run(119), h4 = await w.run(120), rest = await w.run(10 * 60);
  const two = twoSmaller(after);
  assert.equal(Math.round(w.said()!.depth), two, "depth that was read after");
  assert.notEqual(w.said()!.px, undefined, "no price");
  return { before, after1min: m1.end, after2h: h2.end, after4h: h4.end, after14h: rest.end, highest: Math.max(m1.max, h2.max, h4.max, rest.max), two };
}
const CASES: { from: Three; vol: number; to: number[] }[] = [
  { from: [100_000, 100_000, 10_000_000], vol: 2e6, to: [1_000_000, 100_000, 50_000, 0] },
  { from: [100_000, 100_000, 10_000_000], vol: 40e6, to: [100_000] },
  { from: [100_000, 100_000, 100_000_000], vol: 2e6, to: [100_000] },
  { from: [4_600_000, 4_600_000, 1_000_000_000], vol: 40e6, to: [4_600_000] },
];
for (const kind of ["devnet", "mainnet"] as const) {
  for (const { from, vol, to } of CASES) {
    const name = `${kind}: three pools ${from.join("/")}, $${vol} a day`;
    test(`${name}: with another size of the third, the room stays within twice what the two smaller give, and within twice what it was`, async () => {
      for (const x of to) {
        const r = await changed(kind, vol, from, x), top = Math.min(kind === "mainnet" ? 20_000 : Infinity, most(kind, r.two));
        show(`${kind} ${from.join("/")} vol=${vol} third->${x}`, { before: r.before, after1min: r.after1min, after2h: r.after2h, after4h: r.after4h, after14h: r.after14h, highest: r.highest, times: r.highest / r.before, plusUsd: r.highest - r.before, atMost: top });
        assert.ok(r.highest <= top * (1 + 1e-9), `$${r.highest} over $${top}`);
        assert.ok(r.highest <= 2 * r.before * (1 + 1e-9), `$${r.highest} after $${r.before}`);
      }
    });
    test(`${name}: with another size of the third, the room is no higher than before`, async () => {
      for (const x of to) { const r = await changed(kind, vol, from, x); assert.ok(r.highest <= r.before * (1 + 1e-9), `third at $${x}: $${r.highest}, before $${r.before}`); }
    });
  }
}
