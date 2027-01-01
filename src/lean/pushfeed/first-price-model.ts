/**
 * Three robots, or two of them, in made time and a feed that appears: the real pusher against a made chain with the program's rules (lower median, two posts within 0.5 %, a post counts 75 slots).
 * Only the pool's readings are made. Answers: when the first price is agreed, and what it is when some readings differ from the rest. Used by first-price-*.test.ts.
 */
import { Keypair, SYSVAR_CLOCK_PUBKEY, VersionedTransaction, type PublicKey } from "@solana/web3.js";
import { loadPolicy } from "./policy.ts";
import { firstOf, MEAN_MS, type Look } from "../price/index.ts";
import type { PushFeedPusher, PusherOpts } from "./pusher.ts";
import { clockAccount, feedAccount, PROG, SET, setAccount } from "./testkit.ts";

const T0 = 1_800_000_000_000, SLOT_MS = 236, STEP = 100, BEAT = 10_000, LOOK = 3_000;
const rng = (s: number) => () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
/** the same keys in every run, so the same numbers */
const key = (n: number) => Keypair.fromSeed(Buffer.alloc(32, n));
const mk = (m: string, n: number) => loadPolicy({ market: m, feed: key(n).publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 40, heartbeatSec: 8, sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }] });
/** E is an old market beside it, N the new one */
const E = mk("E", 1), N = mk("N", 2), KEYS = [3, 4, 5].map(key);
export type Make = (o: PusherOpts) => PushFeedPusher;
export interface World { seed: number; robots: 2 | 3; /** readings of N from `from` after the feed is there, for `ms`, are `by` times the rest; again after each `every`, with no price in between when `gone` */ other?: Other & { from: number } }
export interface Other { ms: number; by: number; every?: number; gone?: boolean }

/** ms from the feed to its first agreed price, and that price (the pool's own is 100); undefined: none in a minute */
export async function firstPrice(make: Make, w: World): Promise<{ ms: number; px: number } | undefined> {
  const r = rng(w.seed), draw = rng(w.seed * 7919 + 13), born = 12_000 + Math.floor(r() * BEAT), away = w.robots === 2 ? Math.floor(r() * 3) : -1; let t = 0;
  const px = (m: string, at: number) => { const o = w.other, d = at - born - (o?.from ?? 0); if (m !== "N" || !o || d < 0) return 100; return (o.every ? d % o.every : d) < o.ms ? 100 * o.by : o.gone ? undefined : 100; };
  const set = setAccount({ keys: KEYS.map((k) => ({ key: k.publicKey })) }), feeds = new Map([[E.policy.feed, feedAccount({ policyHash: E.hash, aggCount: 5n })], [N.policy.feed, feedAccount({ policyHash: N.hash })]]);
  let agreed: { ms: number; px: number } | undefined, land: { at: number; f: () => void }[] = []; const slotOf = () => 1_000 + Math.floor(t / SLOT_MS);
  const bots = KEYS.flatMap((kp, i) => {
    let n = 0; const looks: Record<string, Look[]> = { E: [], N: [] }; if (i === away) return [];
    const conn = {
      async getMultipleAccountsInfoAndContext(keys: PublicKey[]) { return { context: { slot: slotOf() }, value: keys.map((k) => { if (k.equals(SYSVAR_CLOCK_PUBKEY)) return clockAccount((T0 + t) / 1000); if (k.equals(SET)) return set; const id = k.toBase58(), f = feeds.get(id); return f && (id !== N.policy.feed || t >= born) ? { ...f, data: Buffer.from(f.data) } : null; }) }; },
      async getBalance() { return 2e9; }, async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9 }; }, async getSignatureStatuses(s: string[]) { return { value: s.map(() => null) }; },
      async sendRawTransaction(raw: Uint8Array) {
        const m = VersionedTransaction.deserialize(raw).message, ix = m.compiledInstructions[0]!, d = Buffer.from(ix.data), keys = m.getAccountKeys();
        land.push({ at: t + 500 + Math.floor(r() * 900), f: () => { for (let j = 0; j < d[2]!; j++) {
          const id = keys.get(ix.accountKeyIndexes[2 + j]!)!.toBase58(), f = feeds.get(id)!.data, e = 40 + 32 * j, off = 120 + 40 * d[1]!, slot = BigInt(slotOf());
          if (d.readBigUInt64LE(e + 16) < f.readBigUInt64LE(off + 16) || slot <= f.readBigUInt64LE(off + 24)) continue;
          for (let k = 0; k < 3; k++) f.writeBigUInt64LE(d.readBigUInt64LE(e + 8 * k), off + 8 * k); f.writeBigUInt64LE(slot, off + 24); f.writeUInt32LE(1, off + 32);
          const fresh = [0, 1, 2].map((k) => ({ p: f.readBigUInt64LE(120 + 40 * k), s: f.readBigUInt64LE(144 + 40 * k) })).filter((x) => x.p > 0n && slot - x.s <= 75n).sort((a, b) => Number(a.p - b.p)); if (fresh.length < 2) continue;
          const med = fresh[(fresh.length - 1) >> 1]!.p, near = (x: bigint) => (x > med ? x - med : med - x) * 10_000n <= 50n * med; if (!near(d.readBigUInt64LE(e)) || fresh.filter((x) => near(x.p)).length < 2) continue;
          f.writeBigUInt64LE(med, 8); f.writeBigUInt64LE(f.readBigUInt64LE(112) + 1n, 112); if (id === N.policy.feed) agreed ??= { ms: t - born, px: Number(med) / 1e6 };
        } } });
        return `s${i}_${++n}`.padEnd(88, "x");
      },
    };
    const now = () => T0 + t, mean = (m: string) => { const of = looks[m]!.filter((x) => now() - x.at <= 23_000), l = of.at(-1); return !l || of.length < 3 || l.at - of[0]!.at < 8_000 ? undefined : { px: of.reduce((a, x) => a + x.px, 0) / of.length, at: l.at, low: Math.min(...of.map((x) => x.px)), high: Math.max(...of.map((x) => x.px)) }; };
    const pusher = make({ conn: conn as never, programId: PROG, set: SET, payer: kp, policies: [E], live: true, log: () => {}, now, landWaitMs: 5_000, random: draw, salt: Buffer.from([i, ...w.seed.toString()].join()), prices: { mean, last: (m: string) => looks[m]!.at(-1), first: (m: string, n: number) => firstOf(looks[m]!.filter((x) => now() - x.at <= MEAN_MS), now(), n), health: () => "{}" } as never });
    return [{ pusher, looks, phase: Math.floor((i * BEAT) / 3 / STEP) * STEP, poll: Math.floor(r() * (LOOK / STEP)) * STEP, next: { E: Math.floor(r() * 3) * 1_000, N: Infinity } as Record<string, number>, due: [] as { m: string; look: Look }[] }];
  });
  for (const b of bots) await b.pusher.init();
  for (t = 0; t < born + 60_000 && !agreed; t += STEP) {
    const here = land.filter((x) => x.at <= t); land = land.filter((x) => x.at > t); for (const l of here) l.f();
    for (const b of bots) {
      if (b.next.N === Infinity && t % LOOK === b.poll && t > born + 700) { b.pusher.setPolicies([E, N]); b.next.N = Math.ceil(t / 1000) * 1000; }
      // a look that finds no price stays open and asks again
      for (const m of ["E", "N"]) if (t >= b.next[m]!) { const p = px(m, t + 100); if (p === undefined) { b.next[m] = t + 500; continue; } b.next[m] = Math.ceil((t + LOOK - 200) / 1000) * 1000; b.due.push({ m, look: { at: T0 + t, to: T0 + t + 200 + Math.floor(r() * 6) * 100, px: p } }); }
      const come = b.due.filter((x) => x.look.to <= T0 + t); b.due = b.due.filter((x) => x.look.to > T0 + t);
      for (const x of come) { b.looks[x.m]!.push(x.look); if (b.pusher.waits(x.m)) await b.pusher.tick(); }
      if (t % BEAT === b.phase) await b.pusher.tick();
    }
  }
  return agreed;
}

const SEEDS = 200, seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);
/** when those readings start, after the feed is there: the worst of these counts */
const FROM = [-1_000, 0, 1_000, 2_000, 3_000, 4_000];
/** seconds to the first agreed price of a pool that stands still: the middle and the longest of all seeds */
export async function wait(make: Make, robots: 2 | 3): Promise<{ p50: number; max: number }> {
  const ms: number[] = []; for (const seed of seeds) ms.push((await firstPrice(make, { seed, robots }))?.ms ?? Infinity); ms.sort((a, b) => a - b); return { p50: ms[SEEDS >> 1]! / 1000, max: ms.at(-1)! / 1000 };
}
/** the share (%) of feeds whose first price is more than 1 % off the rest */
export async function share(make: Make, robots: 2 | 3, other: Other): Promise<number> {
  let worst = 0; for (const from of other.ms ? FROM : [0]) { let off = 0; for (const seed of seeds) { const x = await firstPrice(make, { seed, robots, other: { ...other, from } }); if (x && Math.abs(x.px - 100) > 1.00001) off++; } worst = Math.max(worst, off); } return Math.round((100 * worst) / SEEDS);
}
/** readings that are `by` times the rest: once for so many seconds; and for so many seconds of every so many */
const once = (sec: number, by: number): Other => ({ ms: sec * 1000, by }), again = (sec: number, every: number, by: number): Other => ({ ms: sec * 1000, every: every * 1000, by });
export const ONCE: Record<string, Other> = Object.fromEntries([0, 2, 4, 6, 8, 10].map((s) => [`${s} s`, once(s, 1.1)]));
export const AGAIN: Record<string, Other> = { ...Object.fromEntries([[3, 6], [4, 6], [5, 7], [3, 4], [4, 5], [2, 3]].map(([s, e]) => [`${s} of ${e} s`, again(s!, e!, 1.1)])), "1 of 5 s, else none": { ...again(1, 5, 1.1), gone: true } };
/** small ones, where the looks lie near one another: down, and up */
const small = (by: number, holds: number[], turns: number[][]): [string, Other][] => [...holds.map((s): [string, Other] => [`${s} s at ${by} %`, once(s, 1 + by / 100)]), ...turns.map(([s, e]): [string, Other] => [`${s} of ${e} s at ${by} %`, again(s!, e!, 1 + by / 100)])];
export const DOWN: Record<string, Other> = Object.fromEntries([-3, -1.5].flatMap((by) => small(by, [4, 5, 6, 8], [[3, 6], [3, 9], [4, 6]])));
export const UP: Record<string, Other> = Object.fromEntries([1.5, 3].flatMap((by) => small(by, [6], [[3, 6], [4, 6]])));
