/**
 * Three robots, or two of them, in made time and a feed that appears: the real pusher against a made chain with the program's rules (lower median, two posts within 0.5 %, a post counts 75 slots).
 * Only the pool's readings are made. Answers: when the first price is agreed, and what it is when some readings differ from the rest. Used by first-price-*.test.ts.
 */
import { Keypair, SYSVAR_CLOCK_PUBKEY, VersionedTransaction, type PublicKey } from "@solana/web3.js";
import { loadPolicy } from "./policy.ts";
import type { PushFeedPusher, PusherOpts } from "./pusher.ts";
import { clockAccount, feedAccount, PROG, SET, setAccount } from "./testkit.ts";

const T0 = 1_800_000_000_000, SLOT_MS = 236, STEP = 100, BEAT = 10_000, LOOK = 3_000;
const rng = (s: number) => () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const mk = (m: string) => loadPolicy({ market: m, feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 40, heartbeatSec: 8, sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }] });
/** E is an old market beside it, N the new one */
const E = mk("E"), N = mk("N"), KEYS = [0, 1, 2].map(() => Keypair.generate());
export type Make = (o: PusherOpts) => PushFeedPusher;
export interface World { seed: number; robots: 2 | 3; /** readings of N from `from` after the feed is there, for `ms`, are `by` times the rest */ other?: { from: number; ms: number; by: number } }
export interface Look { at: number; px: number }

/** ms from the feed to its first agreed price, and that price (the pool's own is 100); undefined: none in a minute */
export async function firstPrice(make: Make, looksOf: (looks: () => Look[], now: () => number) => Record<string, unknown>, w: World): Promise<{ ms: number; px: number } | undefined> {
  const r = rng(w.seed), draw = rng(w.seed * 7919 + 13), born = 12_000 + Math.floor(r() * BEAT), away = w.robots === 2 ? Math.floor(r() * 3) : -1; let t = 0;
  const px = (m: string, at: number) => (m === "N" && w.other && at >= born + w.other.from && at < born + w.other.from + w.other.ms ? 100 * w.other.by : 100);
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
    const pusher = make({ conn: conn as never, programId: PROG, set: SET, payer: kp, policies: [E], live: true, log: () => {}, now, landWaitMs: 5_000, random: draw, prices: { mean, last: (m: string) => looks[m]!.at(-1), health: () => "{}", ...looksOf(() => looks.N!, now) } as never });
    return [{ pusher, looks, phase: Math.floor((i * BEAT) / 3 / STEP) * STEP, poll: Math.floor(r() * (LOOK / STEP)) * STEP, look: { E: Math.floor(r() * 3) * 1_000, N: -1 } as Record<string, number>, due: [] as { at: number; m: string; look: Look }[] }];
  });
  for (const b of bots) await b.pusher.init();
  for (t = 0; t < born + 60_000 && !agreed; t += STEP) {
    const here = land.filter((x) => x.at <= t); land = land.filter((x) => x.at > t); for (const l of here) l.f();
    for (const b of bots) {
      if (b.look.N! < 0 && t % LOOK === b.poll && t > born + 700) { b.pusher.setPolicies([E, N]); b.look.N = (Math.ceil(t / 1000) * 1000) % LOOK; }
      for (const m of ["E", "N"]) if (t % LOOK === b.look[m]) b.due.push({ at: t + 200 + Math.floor(r() * 6) * 100, m, look: { at: T0 + t, px: px(m, t + 100) } });
      const come = b.due.filter((x) => x.at <= t); b.due = b.due.filter((x) => x.at > t);
      for (const x of come) { b.looks[x.m]!.push(x.look); if (b.pusher.waits(x.m)) await b.pusher.tick(); }
      if (t % BEAT === b.phase) await b.pusher.tick();
    }
  }
  return agreed;
}

export const SEEDS = 60;
const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);
/** when those readings start, after the feed is there: the worst of these counts */
const FROM = [-1_000, 0, 1_000, 2_000, 3_000, 4_000];
/** seconds to the first agreed price of a pool that stands still: the middle and the longest of all seeds */
export async function wait(make: Make, looksOf: Parameters<typeof firstPrice>[1], robots: 2 | 3): Promise<{ p50: number; max: number }> {
  const ms: number[] = []; for (const seed of seeds) ms.push((await firstPrice(make, looksOf, { seed, robots }))?.ms ?? Infinity); ms.sort((a, b) => a - b); return { p50: ms[SEEDS >> 1]! / 1000, max: ms.at(-1)! / 1000 };
}
/** the share (%) of first prices more than 1 % off when the readings of `sec` seconds are 10 % above the rest */
export async function share(make: Make, looksOf: Parameters<typeof firstPrice>[1], robots: 2 | 3, sec: number): Promise<number> {
  let worst = 0; for (const from of sec ? FROM : [0]) { let off = 0; for (const seed of seeds) { const x = await firstPrice(make, looksOf, { seed, robots, other: { from, ms: sec * 1000, by: 1.1 } }); if (x && Math.abs(x.px - 100) > 1) off++; } worst = Math.max(worst, off); } return Math.round((100 * worst) / SEEDS);
}
