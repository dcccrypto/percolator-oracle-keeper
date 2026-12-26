/** The looks at the pools between two beats: with two readings in a window of 20 s, whoever moves a pool for the moment of a beat, which anybody can see on the chain, moves the whole average (review of 26 Dec 2026, finding 4). */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { loadPolicy, type PoolLeg } from "./policy.ts";
import { GLANCE_LAST_MS, GLANCE_MS, PushFeedPusher, type Hub } from "./pusher.ts";
import { firstOf, type PoolNode } from "./sources/pool-nodes.ts";
import { SourceHub } from "./sources/index.ts";
import { legKey, MAX_KEYS_PER_READ, PoolReader, WHIRLPOOL_PROGRAM, type PoolConn } from "./sources/pool.ts";
import { feedAccount, PROG, SET, setAccount } from "./testkit.ts";

const WP = Buffer.from(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools.json"), "utf8")).orca_sol_usdc.data, "base64"), T0 = 1_800_000_000_000;
const SOL = "So11111111111111111111111111111111111111112", USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const leg = (): PoolLeg => ({ dex: "orca-whirlpool", pool: Keypair.generate().publicKey.toBase58(), baseMint: SOL, quoteMint: USDC, baseDecimals: 9, quoteDecimals: 6 });
const at = (price: number): AccountInfo<Buffer> => { const d = Buffer.from(WP), q = BigInt(Math.round(Math.sqrt(price / 1_000) * 2 ** 40)) << 24n; d.writeBigUInt64LE(q & (2n ** 64n - 1n), 65); d.writeBigUInt64LE(q >> 64n, 73); return { data: d, owner: new PublicKey(WHIRLPOOL_PROGRAM), lamports: 1, executable: false }; };
/** numbers that look like chance, the same in every run */
const dice = (seed: number) => () => { seed = (seed * 16_807) % 2_147_483_647; return seed / 2_147_483_647; };

/** the real loop of the robot on a made-up clock: the average that it publishes at every beat, and when it looked in between */
async function loop(price: (s: number) => number, o: { look?: boolean; seed?: number; beats?: number } = {}) {
  let now = T0 + 1; const l = leg(), got: number[] = [], looks: number[] = [], beats: number[] = [], kp = Keypair.generate(), lp = loadPolicy({ market: "M", feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8, sources: [{ kind: "pool", ...l, twapSec: 20, maxAgeSec: 20 }, { kind: "jupiter-v3", mint: SOL, maxAgeSec: 30 }] } as never); let p: PushFeedPusher;
  const reader = new PoolReader({ async getMultipleAccountsInfo(ks) { return ks.map(() => at(price((now - T0) / 1000))); } }, () => now, undefined, 8, 15_000);
  const hub: Hub = { async fetch() { beats.push(now); await reader.sample([l]); const w = reader.twap(l, 20); if (!(w instanceof Error) && beats.length > 4) got.push(w.price); if (beats.length === (o.beats ?? 100)) p.stop(); return { obs: new Map(), kinds: new Map() }; } };
  if (o.look !== false) hub.glance = async () => { looks.push(now); assert.equal(await reader.glance([l]), true); };
  const conn = { async getMultipleAccountsInfoAndContext(ks: PublicKey[]) { return { context: { slot: 1 }, value: ks.map((k) => (k.equals(SET) ? setAccount({ keys: [{ key: kp.publicKey }] }) : k.toBase58() === lp.policy.feed ? feedAccount({ policyHash: lp.hash }) : null)) }; }, async getBalance() { return 2e9; } };
  p = new PushFeedPusher({ conn: conn as never, programId: PROG, set: SET, payer: kp, policies: [lp], hub, live: false, log: () => {}, now: () => now, sleep: async (ms) => { now += ms; await new Promise((r) => setImmediate(r)); }, tickMs: 10_000, tickPhaseMs: 0, random: dice(o.seed ?? 7) });
  await p.init(); await p.run(); return { got, looks, beats };
}

test("a pool that is pushed for the moment of every beat publishes about the share of the time that it is pushed, not the push", async () => {
  // 1.5 % for so many seconds of every ten, around the beat, which others can see coming
  for (const [len, mean, most] of [[0.6, 0.35, 0.6], [4, 0.65, 0.85]] as const) {
    const push = (s: number) => ((s + 0.3) % 10 < len ? 101.5 : 100), part = (x: number) => (x - 100) / 1.5;
    const alone = await loop(push, { look: false }); assert.ok(alone.got.every((x) => part(x) > 0.99), "read at the beats only, the whole push is the average");
    const all = (await Promise.all([1, 2, 3].map((seed) => loop(push, { seed })))).flatMap((r) => r.got), avg = part(all.reduce((a, b) => a + b, 0) / all.length), top = part(Math.max(...all));
    assert.ok(all.length > 250 && avg < mean && top < most, `${len} s of 10: ${avg.toFixed(2)} of the push on average, ${top.toFixed(2)} at most`);
  }
});
test("nobody can know when the looks are, and none is on its way when the beat comes", async () => {
  const { looks, beats } = await loop(() => 100, { beats: 60 }), after = looks.map((t) => (t - T0) % 10_000); assert.ok(looks.length > 2 * beats.length, `${looks.length} looks, ${beats.length} beats`);
  assert.ok(after.every((ms) => ms <= 10_000 - GLANCE_LAST_MS && ms >= GLANCE_MS / 2 - 1), `${Math.min(...after)} to ${Math.max(...after)}`);
  for (let s = 1; s < 7; s++) { const n = after.filter((ms) => ms >= s * 1_000 && ms < (s + 1) * 1_000).length; assert.ok(n > 5 && n < looks.length / 2, `second ${s}: ${n} of ${looks.length}`); }
});
test("a look costs one call, only when the next round does not have to wait for it, and all pools have their turn", async () => {
  let now = T0; const calls: { t: number; keys: string[] }[] = [], node = (): PoolConn => ({ async getMultipleAccountsInfo(ks) { calls.push({ t: now, keys: ks.map((k) => k.toBase58()) }); return ks.map(() => at(100)); } });
  const legs = Array.from({ length: 250 }, leg), quote = legs[200]!, shared = new Set([legKey(quote)]);
  const small = new PoolReader(node(), () => now, undefined, 4); for (let i = 0; i < 6; i++) { await small.sample(legs); for (const ms of [2_500, 5_000]) { now += ms; await small.glance(legs); } now += 2_500; assert.equal(small.resting, false, "the round comes as if nobody had looked"); }
  for (const c of calls) assert.ok(calls.filter((x) => x.t > c.t - 10_000 && x.t <= c.t).length <= 4); assert.ok(calls.length > 18, "and one look fits in");
  const none = new PoolReader(node(), () => now, undefined, 3); await none.sample(legs); now += 5_000; assert.equal(await none.glance(legs), false);
  calls.length = 0; const r = new PoolReader(node(), () => now, undefined, 8); for (let i = 0; i < 3; i++) { now += 3_000; assert.equal(await r.glance(legs, shared), true); } assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.keys.length < MAX_KEYS_PER_READ && c.keys[0] === quote.pool), "the quote's own price in each"); assert.equal(new Set(calls.flatMap((c) => c.keys)).size, 250);
});
test("a look that fails, or is still on its way, takes nothing from the round", async () => {
  let now = T0, bad = false, free: (() => void) | undefined; const l = leg(), r = new PoolReader({ async getMultipleAccountsInfo(ks) { if (bad) throw new Error("no"); if (free) await new Promise<void>((ok) => { free = ok; }); return ks.map(() => at(100)); } }, () => now, undefined, 8);
  await r.sample([l]); now += 3_000; bad = true; await assert.rejects(r.glance([l])); bad = false; now += 3_000; free = () => {}; const slow = r.glance([l]); assert.equal(await r.glance([l]), false, "one at a time"); const go = free; free = undefined; now += 3_000; assert.equal((await r.sample([l])).get(legKey(l)), null); go(); assert.equal(await slow, true);
  assert.equal(r.latest(l)!.toFixed(3), "100.000");
});
test("the looks of ten seconds and the round after them stay inside the budget together, also when the rounds are 20 s apart", async () => {
  let now = T0; const r = new PoolReader({ async getMultipleAccountsInfo(ks) { return ks.map(() => at(100)); } }, () => now, undefined, 4), legs = Array.from({ length: 250 }, leg); await r.sample(legs); // three calls of four
  now += 7_600; assert.equal(await r.glance(legs), true); now += 1_000; assert.equal(await r.glance(legs), false, "the fifth call in 10 s"); now += 3_000; assert.equal(await r.glance(legs), false, "the round is over ten seconds old, the next one needs as much"); now += 6_100; assert.equal(await r.glance(legs), true);
});
test("the hub: no look at a pool that counts for nothing, none for a while after the node said 429, but the beat reads as ever", async () => {
  let now = T0, bad = false; const seen: string[][] = [], good = leg(), mute = { ...leg(), dex: "meteora-dlmm" as const }, conn: PoolConn = { async getMultipleAccountsInfo(ks) { seen.push(ks.map((k) => k.toBase58())); if (bad) throw new Error("429 Too Many Requests"); return ks.map(() => at(100)); } };
  const hub = new SourceHub({ fetchFn: (async () => new Response("{}")) as never, nowMs: () => now, timeoutMs: 1_000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, pool: new PoolReader(conn, () => now), allowFixed: false });
  const p = { feed: "f", market: "M", token: { mint: SOL }, sources: [good, mute].map((l) => ({ kind: "pool", ...l, twapSec: 20, maxAgeSec: 20 })) } as never; await hub.glance([p]); assert.deepEqual(seen, [[good.pool]]);
  bad = true; now += 3_000; await hub.glance([p]); now += 3_000; await hub.glance([p]); assert.equal(seen.length, 2); bad = false; await hub.fetch([p]); const n = seen.length; assert.ok(n > 2); now += 1; await hub.glance([p]); assert.equal(seen.length, n); now += 10_000; await hub.glance([p]); assert.equal(seen.length, n + 1);
});
test("looks go to the nodes that take a whole call, in their order; a refused one changes nothing for the beats, and with none of them there is no look", async () => {
  let now = T0; const bad = new Set<string>(), calls: string[] = [], said: string[] = [], l = leg(), node = (name: string, most?: number): PoolNode => ({ ...(most ? { most } : {}), async getMultipleAccountsInfoAndContext(ks) { calls.push(name); if (bad.has(name)) throw new Error("429"); return { context: { slot: 1_000 + Math.floor((now - T0) / 216) }, value: ks.map(() => at(100)) }; } });
  const o = { now: () => now, log: (x: string) => said.push(x) }, r = new PoolReader(firstOf([node("free", 10), node("beta"), node("paid", 100)], o), () => now), did = () => calls.splice(0).join(); await r.sample([l]); assert.equal(did(), "free");
  now += 3_000; assert.equal(await r.glance([l]), true); assert.equal(did(), "beta"); bad.add("beta"); now += 3_000; await r.glance([l]); assert.equal(did(), "beta,paid"); now += 3_000; await r.glance([l]); assert.equal(did(), "paid", "the one that refused rests");
  bad.add("free"); now += 1_000; await r.sample([l]).catch(() => {}); assert.equal(did(), "free,beta,paid", "for the beats beta was not left alone"); assert.deepEqual(said, ["PFP POOLNODE now=2"]);
  bad.clear(); const small = new PoolReader(firstOf([node("free", 10)], o), () => now); await small.sample([l]); assert.equal(await small.glance([l]), false);
});
