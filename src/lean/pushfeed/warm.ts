/**
 * Warm notes (PFP_WARM=1, needs PFP_WS_WAKE=1). The app writes {"pf":1,"op":"warm",...the content of the "feed" memo to come} to the feed log when a creator
 * first asks for a quote. The token's pools are then sampled every WARM_SAMPLE_MS, so that the feed's 20 s window is already filled when the feed arrives.
 *
 * A warm token is not a feed: it has no policy in the pusher, no post and no place in the health file or the served list. Its samples are kept in a reader of
 * their own and are handed to the pusher's reader only for a feed whose policy hash equals the note's. A note counts only when the PushFeed root admin signed
 * its transaction. Anyone can write to the log address, so everything here is bounded.
 */
import { loadPolicy, type LoadedPolicy, type PoolLeg, type SourceSpec } from "./policy.ts";
import { pfp, type Log } from "./log.ts";
import { legKey, type PoolReader } from "./sources/pool.ts";
import { expandUserPolicy, parseFeedEvent, type FeedEvent } from "./user-policy.ts";

export const WARM_MAX = 6;
export const WARM_FOR_MS = 90_000;
export const WARM_MEMO_MAX_AGE_SEC = 90;
/** a push of the pool counts for as long as it lasts plus one of these: with 5 s a push of 3 s could count as 5 (warm-attack.test.ts) */
export const WARM_SAMPLE_MS = 2_000;
/** the longest note the app writes is about 500 characters */
export const WARM_MEMO_MAX_CHARS = 1_000;
export const WARM_QUEUE_MAX = 50;
/** signer checks (one getTransaction each) per 10 s: forged notes must not use up what the wakes need */
export const WARM_CHECKS_PER_10S = 3;
const STEP_MS = 250;

export interface WarmOpts {
  /** reads the warm pools: its own reader on its own connection, so the normal rounds lose no reads and no rest time */
  reader: PoolReader;
  /** the pusher's reader, which gets the samples when the matching feed arrives */
  into: PoolReader;
  /** true = the root admin signed this transaction; undefined = the node does not serve it yet */
  signedByAdmin: (signature: string) => Promise<boolean | undefined>;
  /** the feed is already accepted: nothing to warm */
  has: (feed: string) => boolean;
  log: Log; now?: () => number;
}
interface Note { sig: string; feed: string; mint: string; lp: LoadedPolicy; atSec: number; notBeforeMs: number }
interface Token { feed: string; hash: string; jup: SourceSpec[]; legs: PoolLeg[]; startedMs: number }

const legsOf = (lp: LoadedPolicy): PoolLeg[] => lp.policy.sources.flatMap((s) => (s.kind === "pool" ? (s.quote ? [s, s.quote] : [s]) : []));

/** the warm note of a `memo` field, strictly parsed: the same checks a feed memo gets */
export function warmEventInMemo(memo: string | null | undefined): FeedEvent | undefined {
  if (!memo || memo.length > WARM_MEMO_MAX_CHARS) return undefined;
  for (const part of memo.split(/(?:^|; )\[\d+\] /).filter(Boolean)) {
    try {
      const raw = JSON.parse(part) as { op?: unknown };
      if (raw?.op === "warm") return parseFeedEvent({ ...raw, op: "feed" }) as FeedEvent;
    } catch { /* not ours */ }
  }
  return undefined;
}

export function warmer(o: WarmOpts) {
  const now = () => (o.now ?? Date.now)();
  const queue = new Map<string, Note>(); // by signature
  const tokens = new Map<string, Token>(); // by mint
  let checks: number[] = [], nextRoundMs = 0, timer: NodeJS.Timeout | undefined, stopped = false;
  const fail = (stage: string, e: unknown) => o.log(pfp("FAIL", { stage, err: String((e as Error)?.message ?? e).slice(0, 200) }));
  const old = (n: Note) => now() / 1000 - n.atSec > WARM_MEMO_MAX_AGE_SEC;
  const useless = (n: Note) => old(n) || tokens.has(n.mint) || o.has(n.feed) || tokens.size >= WARM_MAX;

  function schedule(ms: number) {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = undefined; step(); }, ms); timer.unref?.();
  }
  function end(mint: string) {
    const t = tokens.get(mint); if (!t) return;
    tokens.delete(mint);
    const still = new Set([...tokens.values()].flatMap((x) => x.legs.map(legKey)));
    o.reader.forget(t.legs.map(legKey).filter((k) => !still.has(k)));
  }
  function step() {
    const t = now();
    for (const [mint, x] of [...tokens]) if (t - x.startedMs >= WARM_FOR_MS) end(mint);
    for (const n of [...queue.values()]) if (useless(n)) queue.delete(n.sig);
    checks = checks.filter((x) => t - x < 10_000);
    for (const n of [...queue.values()].filter((n) => n.notBeforeMs <= t).sort((a, b) => b.atSec - a.atSec)) {
      if (checks.length >= WARM_CHECKS_PER_10S) break;
      checks.push(t); queue.delete(n.sig);
      void check(n);
    }
    if (tokens.size && t >= nextRoundMs) {
      nextRoundMs = t + WARM_SAMPLE_MS;
      // not awaited: a read that hangs does not hold up the ones after it
      o.reader.sample([...tokens.values()].flatMap((x) => x.legs)).catch((e) => fail("warmread", e));
    }
    if (queue.size || tokens.size) schedule(STEP_MS);
  }
  async function check(n: Note) {
    let ok: boolean | undefined;
    try { ok = await o.signedByAdmin(n.sig); } catch (e) { fail("warmcheck", e); }
    if (stopped) return;
    if (ok === undefined) { queue.set(n.sig, { ...n, notBeforeMs: now() + 1_000 }); schedule(STEP_MS); return; }
    if (!ok || useless(n)) return;
    tokens.set(n.mint, { feed: n.feed, hash: n.lp.hashHex, jup: n.lp.policy.sources.filter((s) => s.kind === "jupiter-v3"), legs: legsOf(n.lp), startedMs: now() });
    nextRoundMs = 0;
    o.log(pfp("WARM", { mint: n.mint, feed: n.feed }));
    schedule(0);
  }

  return {
    /** one entry of the feed log, successful transactions only. Never throws */
    note(sig: string, memo: string | null, blockTime: number | null | undefined) {
      try {
        const e = warmEventInMemo(memo);
        // an entry of unknown age counts as old
        if (stopped || !e || typeof blockTime !== "number") return;
        const n: Note = { sig, feed: e.f, mint: e.m, lp: loadPolicy(expandUserPolicy(e), "<warm-note>"), atSec: blockTime, notBeforeMs: 0 };
        if (useless(n)) return;
        queue.set(sig, n);
        if (queue.size > WARM_QUEUE_MAX) queue.delete([...queue.values()].sort((a, b) => a.atSec - b.atSec)[0]!.sig);
        schedule(0);
      } catch (e) { fail("warmnote", e); }
    },
    /** a feed arrived: its token's warm-up ends. With the same content the samples go to the pusher's reader; returns the time from which every leg has one */
    take(lp: LoadedPolicy): number | undefined {
      const mint = lp.policy.token?.mint; if (!mint) return undefined;
      for (const n of [...queue.values()]) if (n.mint === mint) queue.delete(n.sig);
      const t = tokens.get(mint); if (!t) return undefined;
      const since = t.hash === lp.hashHex && now() - t.startedMs < WARM_FOR_MS ? o.into.adopt(o.reader, t.legs, t.startedMs) : undefined;
      end(mint);
      if (since !== undefined) o.log(pfp("WARM", { used: lp.policy.feed, sampledMs: now() - since }));
      return since;
    },
    /** Jupiter's prices to be read ahead (SourceHub.ahead): without them the three servers ask for a new token at the same moment, and Jupiter refuses */
    quotes: (): SourceSpec[] => [...tokens.values()].flatMap((x) => x.jup),
    stop() { stopped = true; clearTimeout(timer); timer = undefined; },
  };
}
