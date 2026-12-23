/**
 * The move limit as a property: three real pushers on one modelled feed (posts, aggregation and pause as in PushFeed.lean), a source that jumps to any level at any time, and pauses, restarts,
 * gaps, slow reads, reads up to 2,200 slots old and one bad key in any order. No 60 s window of the published price moves by more than the README says, whatever the order, and no single write by more than 9 % (22 % when pushers restart on old reads).
 * The price is what a market keeps: during a pause that is the last one published.
 * More worlds: WORLDS=2000 WORLD_FROM=1000 node --import tsx/esm --test src/lean/pushfeed/move-limit.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import { aggregate, type PostRec } from "./client.ts";
import type { PusherConn } from "./endpoints.ts";
import { loadPolicy } from "./policy.ts";
import { PushFeedPusher, type Hub } from "./pusher.ts";
import { PROG, SET, feedAccount, setAccount } from "./testkit.ts";

const MINUTE = 150, SLOT_MS = 400, S0 = 100_000, T0 = 1_800_000_000_000, PARAMS = { k: 2n, maxAgeSlots: 75n, maxAgeSecs: 30n, maxFutureSecs: 10n, bandBps: 50n, confCapBps: 50n };
/** restart: a pusher forgets everything it has seen; after a pause it asks the history for the last price, which fails one time in three. lag: a read 30 to 750 slots behind, and half of the restarts begin with one 30 to 150 behind. old: 751 to 2,200. Both while the blockhash is fresh. bad: one key posts anything at any time, an honest one can fall
 * silent, and half of the pauses also remove the bad key. wrong: an answer names a slot 1 to 9,000,000 too high */
export type Fault = "pause" | "restart" | "gap" | "slow" | "lag" | "old" | "bad" | "wrong";
/** one world of `slots` slots; `faults` says which kinds may happen */
async function world(seed: number, faults: readonly Fault[], slots = faults.includes("old") ? 3_000 : faults.includes("bad") ? 1_500 : 750) {
  let x = seed * 7919 + 1; const r = () => { x = (x * 48271) % 2147483647; return x / 2147483647; }, int = (n: number) => Math.floor(r() * n), one = <T>(xs: readonly T[]) => xs[int(xs.length)]!;
  const kps = [0, 1, 2].map(() => Keypair.generate()), feedKey = Keypair.generate().publicKey.toBase58();
  const lp = loadPolicy({ market: "U", feed: feedKey, class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 40, heartbeatSec: 8, maxMovePerMinBps: 1_000, sources: [{ kind: "fixed", price: 1, maxAgeSec: 30 }, { kind: "fixed", price: 2, maxAgeSec: 30 }] });
  const live = [true, true, true], sets = () => setAccount({ keys: kps.map((k, i) => ({ key: k.publicKey, live: live[i]! })) }); let set = sets(); const keys = kps.map((k) => ({ key: k.publicKey, activeFrom: 0n, gen: 1, live: true }));
  let slot = S0; const posts: PostRec[] = kps.map(() => ({ price: 1_000_000n, conf: 0n, pubTime: BigInt(T0 / 1000 - 1), postSlot: BigInt(S0 - 1), gen: 1 }));
  const f = { price: 1_000_000n, publishSlot: BigInt(S0 - 1), lastAgg: BigInt(S0 - 1), count: 1n, paused: false };
  const bytes = (): AccountInfo<Buffer> => { const a = feedAccount({ policyHash: lp.hash, price: f.price, publishSlot: f.publishSlot, paused: f.paused }), d = a.data; d.writeBigUInt64LE(f.lastAgg, 104); d.writeBigUInt64LE(f.count, 112);
    posts.forEach((p, i) => { const o = 120 + 40 * i; d.writeBigUInt64LE(p.price, o); d.writeBigUInt64LE(p.conf, o + 8); d.writeBigUInt64LE(p.pubTime, o + 16); d.writeBigUInt64LE(p.postSlot, o + 24); d.writeUInt32LE(p.gen, o + 32); }); return a; };
  const now = () => T0 + (slot - S0) * SLOT_MS, past: AccountInfo<Buffer>[] = [], flying: { at: number; i: number; price: bigint; conf: bigint; pubTime: bigint }[] = [];
  let level = 1, quiet = false, behind = 0, ahead = 0; const log = new Map<bigint, bigint>(), silent = [0, 0, 0], bad = faults.includes("bad") ? int(3) : -1, badFrom = int(400); /* from, to, how far, whom (3 = all) */ const old = [Infinity, 0, 0, 0] as [number, number, number, number]; const land = 1 + int(5), slowSends = faults.includes("slow") && int(2) === 0;
  const hub: Hub = { async fetch(ps) { return { obs: new Map(ps.map((p) => [p.market, [0, 1].map((n) => ({ kind: "fixed", id: `f${n}`, maxAgeSec: 30, ...(quiet ? { err: "down" } : { price: level, time: Math.floor(now() / 1000) }) }))])), kinds: new Map() }; } };
  const start = (i: number) => {
    const conn: PusherConn = {
      async getMultipleAccountsInfoAndContext(ks) { const at = Math.max(S0, slot - behind); return { context: { slot: at + ahead }, value: ks.map((k) => (k.equals(SET) ? set : k.toBase58() === feedKey ? past[at - S0]! : null)) }; },
      async getBalance() { return 2e9; }, async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9, slot }; }, async getSignatureStatuses(s) { return { value: s.map(() => null) }; },
      async sendRawTransaction(raw) { const b = Buffer.from(VersionedTransaction.deserialize(raw).message.compiledInstructions[0]!.data); flying.push({ at: slot + land + (slowSends ? int(20) : 0), i, price: b.readBigUInt64LE(40), conf: b.readBigUInt64LE(48), pubTime: b.readBigUInt64LE(56) }); return `${i}-${slot}`.padEnd(88, "x"); },
    };
    return new PushFeedPusher({ history: async (_feed, _slot, n) => (int(3) ? log.get(n) : undefined), conn, programId: PROG, set: SET, payer: kps[i]!, policies: [lp], hub, live: true, log: () => {}, now });
  };
  const ps = kps.map((_, i) => start(i)), tick = one([5, 15, 26, 38, 75]), phase = kps.map(() => int(tick)), seen: [number, bigint][] = [[S0 - 1, 1_000_000n]];
  const levels = [0.2, 0.5, 0.8, 0.9, 1, 1.1, 1.3, 2, 5], out = { minute: 0, write: 0, pauses: 0, moved: 0, writes: 0, back: 0, dark: 0, tick }; let next = 1, over = 0, dark = 0, unpause = Infinity; const gap = [Infinity, 0], slow = [Infinity, 0];
  for (const p of ps) await p.init();
  for (; slot < S0 + slots; slot++) {
    if (slot - S0 >= next) { next += 2 + Math.floor(r() ** 2 * 250); level = one(levels); }
    if (slot - S0 >= over) { over += 10 + int(120); const e = faults.length ? one(faults) : null; const len = 3 + int(100);
      if (e === "pause" && !f.paused) { f.paused = true; f.price = 0n; f.publishSlot = 0n; unpause = slot + (int(2) ? len : 1 + int(4)); out.pauses++; if (bad >= 0 && slot - S0 > badFrom && int(2)) { live[bad] = false; keys[bad]!.live = false; set = sets(); } }
      if (e === "restart") { const i = int(4); (i === 3 ? [0, 1, 2] : [i]).forEach((j) => { ps[j] = start(j); }); await Promise.all(ps.filter((_, j) => live[j]).map((p) => p.init())); }
      if (e === "restart" && faults.includes("lag") && int(2)) { old[0] = slot; old[1] = slot + tick; old[2] = 30 + int(121); old[3] = 3; }
      if (e === "lag") { old[0] = slot; old[1] = slot + (int(2) ? tick : len); old[2] = 30 + int(721); old[3] = int(4); }
      if (e === "old") { old[0] = slot; old[1] = slot + (int(2) ? tick : len); old[2] = 751 + int(1_450); old[3] = int(4); }
      if (e === "bad") { const i = (bad + 1 + int(2)) % 3; silent[i] = slot + 100 + int(300); }
      if (e === "gap") { gap[0] = slot; gap[1] = slot + len; } if (e === "slow") { slow[0] = slot; slow[1] = slot + len; } }
    if (slot >= unpause) { f.paused = false; unpause = Infinity; }
    quiet = slot >= gap[0]! && slot < gap[1]!;
    for (const p of flying.filter((q) => q.at === slot)) {
      const old = posts[p.i]!; if (p.pubTime < old.pubTime) continue;
      posts[p.i] = { price: p.price, conf: p.conf, pubTime: p.pubTime, postSlot: BigInt(slot), gen: 1 }; if (f.paused) continue; // recorded, not aggregated
      const a = aggregate(PARAMS as never, BigInt(slot), BigInt(Math.floor(now() / 1000)), keys as never, posts, f.publishSlot); if (!a) continue;
      if (f.price === 0n) out.back++; f.price = a.price; f.publishSlot = a.publishSlot; f.lastAgg = BigInt(slot); f.count++; log.set(f.count, a.price); out.writes++; const last = seen.at(-1)!;
      out.write = Math.max(out.write, Math.abs(Number(a.price) / Number(last[1]) - 1)); if (a.price !== last[1]) out.moved++;
      seen.push([slot, a.price]); let from = seen.length - 1; while (from > 0 && slot - seen[from]![0] < MINUTE) from--; // the price at the start of the minute counts too
      for (const [, was] of seen.slice(from)) out.minute = Math.max(out.minute, Math.abs(Number(a.price) / Number(was) - 1));
    }
    if (bad >= 0 && live[bad] && slot - S0 >= badFrom && int(12) === 0) { const near = [f.price, posts[(bad + 1) % 3]!.price, posts[(bad + 2) % 3]!.price][int(3)]!, price = [10_000n, 1n, near * 100n, (near * 996n) / 1_000n, (near * 1_004n) / 1_000n, (near * 97n) / 100n, (near * 103n) / 100n, near][int(8)]!; if (price > 0n) flying.push({ at: slot + land, i: bad, price, conf: 0n, pubTime: BigInt(Math.floor(now() / 1000)) }); }
    // how long the feed stays without a price although it is not paused and two honest pushers are up
    const up = [0, 1, 2].filter((i) => live[i] && slot >= silent[i]! && !(i === bad && slot - S0 >= badFrom)).length; dark = f.price === 0n && !f.paused && !quiet && up >= 2 ? dark + 1 : 0; out.dark = Math.max(out.dark, dark);
    past.push(bytes());
    for (const i of [0, 1, 2]) if ((slot - S0) % tick === phase[i]) { if (!live[i] || slot < silent[i]! || (i === bad && slot - S0 >= badFrom)) continue; behind = slot >= slow[0]! && slot < slow[1]! ? int(30) : 0; if (slot >= old[0] && slot < old[1] && (old[3] === 3 || old[3] === i) && slot - old[2] > S0) behind = old[2]; ahead = faults.includes("wrong") && int(6) === 0 ? one([1, 40, 200, 700, 800, 5_000, 9_000_000]) : 0; await ps[i]!.tick(); }
  }
  return out;
}

const WORLDS = Number(process.env.WORLDS ?? 24), FROM = Number(process.env.WORLD_FROM ?? 1), pct = (n: number) => `${(100 * n).toFixed(1)} %`;
/** the most any 60 s may move with these faults: README ("Worst found over any 60 s"), and in the 24 worlds of a normal run, which stay well below that (without the minute rule the first two reach 12.6 and 12.0 %) */
const CASES: [string, Fault[], number, number][] = [["no faults", [], 0.15, 0.11], ["pauses", ["pause"], 0.15, 0.11], ["pauses, gaps and slow reads", ["pause", "gap", "slow"], 0.15, 0.12], ["pauses, restarts, gaps and slow reads", ["pause", "restart", "gap", "slow"], 0.215, 0.12],
  ["reads 30 to 750 slots old", ["lag", "slow"], 0.15, 0.13], ["restarts that begin with an old read", ["restart", "lag"], 0.30, 0.17],
  ["very old reads", ["old"], 0.15, 0.13], ["very old reads that are said to be new", ["old", "wrong"], 0.15, 0.13], ["a bad key, silent keys and pauses", ["bad", "pause"], 0.15, 0.12], ["slots named too high", ["wrong", "slow"], 0.15, 0.11], ["everything", ["pause", "restart", "gap", "slow", "lag", "old", "bad", "wrong"], 0.30, 0.17]];
for (const [name, faults, readme, here] of CASES) { const most = process.env.WORLDS ? readme : here; test(`random order, ${name}: no 60 s window moves by more than ${pct(most)}`, async () => {
  let minute = 0, write = 0, pauses = 0, moved = 0, worst = 0, back = 0, dark = 0;
  for (let i = FROM; i < FROM + WORLDS; i++) { const w = await world(i, faults); if (w.minute > minute) { minute = w.minute; worst = i; } write = Math.max(write, w.write); pauses += w.pauses; moved += w.moved; back += w.back; if (w.tick < 75) dark = Math.max(dark, w.dark - 4 * w.tick); }
  const what = `worst minute ${pct(minute)} (world ${worst}), worst write ${pct(write)}, ${pauses} pauses, published again after ${back} (longest wait 4 ticks + ${dark} slots), ${moved} moves in ${WORLDS} worlds`; if (process.env.WORLDS || process.env.SAY) console.log(`${name}: ${what}`);
  assert.ok(minute <= most, what); assert.ok(write <= (!process.env.WORLDS ? 0.07 : faults.includes("restart") && faults.includes("lag") ? 0.22 : 0.09), what);
  assert.ok(dark <= (process.env.WORLDS ? 250 : 150), what); assert.ok(moved > WORLDS * (faults[0] === "bad" ? 4 : 10) && (!faults.includes("pause") || (pauses >= WORLDS && back > pauses / 4)), what);
}); }
