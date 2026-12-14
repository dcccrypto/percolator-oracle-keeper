import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r15: D12 as a DIFFERENTIAL PROPERTY. The primary (#0) is judged only by its own evidence: for ANY fallback behaviour (honest, lagging,
// ahead, hanging up to probeTimeoutMs, 429, 5xx / network errors, JSON-RPC errors on send, lying slot / block time / blockhash) and ANY
// chain speed / phase, the keeper that has fallbacks must treat #0 exactly like a keeper that has none:
//   P1  every push the lone-#0 keeper lands, the failover keeper lands too (fallbacks only ADD attempts);
//   P2  the sequence of decisions about #0 (every log line about endpoint #0: DOWN, strike, RATE LIMITED, stale ...) is identical, step by step;
//   P3  #0's own state (health, strikes, backoff, cooldowns, blockhash state, own chain speed) is identical at the same absolute time after every step;
//   P4  (r16) WHEN #0 is asked is its own business too: the k-th keeper request that reaches #0 in a call happens at the same virtual time in both
//       worlds (a fallback's slowness, timeout or cooldown never moves #0's retry after its own 429);
//   P5  (r16) which keeper requests reach #0 is explained: a request reaches #0 in one world only where a fallback rescued #0's 429 or the
//       documented carve-out applies (a demoted #0 with a fallback active is re-probed at primaryRetryMs, not per request);
//   R   (r16) the route follows #0's health: once #0 has been healthy (verified, confirmed, not cooling, no failure streak, no failed request) for
//       primaryRetryMs + slotCheckIntervalMs + one step, the failover keeper's active endpoint is #0 again.
// P1 is checked on EVERY step (r16): no stop at the carve-out. P2 / P3 stop where #0 legitimately sees a different request stream (rescue,
// carve-out); P1 (cumulative), P4, P5 and R do not.
// Everything a host does is a pure function of (seed, host, step, method, ordinal): extra probes that only the failover keeper makes see
// the same fate as the same call would in the other world. Time is virtual; every step starts at an absolute time, so a hanging fallback
// can delay the rest of ITS step (that is what is being tested) but never moves later steps.
// The planted breaches this oracle must notice are in rpc-failover-548r16.mutants.ts (run by rpc-failover-548r16-mutants.test.ts).
// Reproduce: D12_SEED=<seed> D12_CASES=1 pnpm exec node --import tsx/esm --test src/rpc-failover-548r15-d12.test.ts

const T0 = 1_000_000;
/** The failover's own cadence (defaults of RpcFailover): a demoted or idle #0 is re-probed every primaryRetryMs, a vet is skipped for slotCheckIntervalMs. */
const PRIMARY_RETRY_MS = 30_000;
const SLOT_CHECK_MS = 10_000;
const SLOT0 = 500_000_000;
type Seg = { at: number; rate: number };
function chain(segs: Seg[]) {
  const slotAt = (ms: number) => {
    let s = SLOT0;
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i].at;
      const b = i + 1 < segs.length ? segs[i + 1].at : Infinity;
      if (ms <= a) break;
      s += ((Math.min(ms, b) - a) / 1000) * segs[i].rate;
    }
    return Math.floor(s);
  };
  const timeOf = (s: number, nowMs: number) => {
    let lo = T0 - 3_600_000;
    let hi = nowMs;
    for (let k = 0; k < 40; k++) {
      const m = (lo + hi) / 2;
      if (slotAt(m) >= s) hi = m;
      else lo = m;
    }
    return Math.floor(hi / 1000);
  };
  return { slotAt, timeOf };
}

// ── deterministic randomness ────────────────────────────────────────────────
export function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hash01(...xs: number[]): number {
  let h = 2166136261;
  for (const x of xs) {
    h = Math.imul(h ^ (x | 0), 16777619);
    h ^= h >>> 15;
    h = Math.imul(h, 2246822507);
    h ^= h >>> 13;
  }
  return (h >>> 0) / 4294967296;
}
const METHOD_ID: Record<string, number> = { getGenesisHash: 1, getSlot: 2, getBlockTime: 3, getRecentPerformanceSamples: 4, getLatestBlockhash: 5, sendTransaction: 6, getBalance: 7 };

// ── world description ───────────────────────────────────────────────────────
export interface Host {
  pDead: number; // the call throws (ECONNRESET)
  p5xx: number; // HTTP 503
  p429: number; // transient HTTP 429 ("Too many requests")
  pQuota: number; // HTTP 429 "max usage reached"
  pHang: number; // the call hangs hangMs (virtual), then times out
  hangMs: number;
  hangMethods: string[] | null; // null = every method
  pSendJsonErr: number; // sendTransaction answers HTTP 200 + JSON-RPC error
  pBh429: number; // getLatestBlockhash: the FIRST attempt of a step answers a transient 429 (the retry does not)
  pSend5xx: number; // sendTransaction (only) answers HTTP 503
  pSlotFail: number; // getSlot / getGenesisHash fail with a network error
  slotOffset: number; // getSlot / blockhash context / block-time lookup shifted (+ ahead, - lagging)
  ageExtraSec: number; // its block times are this much older
  noBlockTime: boolean; // getBlockTime errors
  bhLie: boolean; // getLatestBlockhash serves a made-up hash with a current context slot
  retryAfter: string | null; // Retry-After on its 429s
  send429Second: number; // probability that a RETRY (2nd send of the step) 429s again
  quotaFrom: number; // steps [quotaFrom, quotaTo) the host answers "max usage reached" to everything
  quotaTo: number;
  /** r16: time-varying behaviour (a stall, a lag, a block time that keeps getting older), each active for steps [from, to). */
  phases?: Phase[];
}
export interface Phase {
  from: number;
  to: number;
  /** adds to slotOffset while active (a lag is negative) */
  offset?: number;
  /** adds to ageExtraSec while active */
  ageExtra?: number;
  /** adds ageSlope * (step - from) seconds to the block time's age while active (a block time that keeps getting older) */
  ageSlope?: number;
  /** the host's slot stops at where it was when the phase began (getSlot, blockhash context, block times of newer slots) */
  freeze?: boolean;
}
export interface World {
  seed: number;
  segs: Seg[];
  spacingMs: number;
  steps: number;
  p0: Host;
  fbs: Host[];
  /** r17 (found-cooling worlds, genFoundWorld): after the push the keeper makes one more request (a read; concurrent in production) when #0 is still cooling
   *  down from a transient 429: it FINDS #0 cooling (P4's found-cooling retries). Absent in every r16 world, which run exactly as they did in r16. */
  followUp?: boolean;
}
export const honest = (): Host => ({ pDead: 0, p5xx: 0, p429: 0, pQuota: 0, pHang: 0, hangMs: 0, hangMethods: null, pSendJsonErr: 0, pSend5xx: 0, pBh429: 0, pSlotFail: 0, slotOffset: 0, ageExtraSec: 0, noBlockTime: false, bhLie: false, retryAfter: null, send429Second: 0, quotaFrom: 0, quotaTo: 0 });

export function genWorld(seed: number): World {
  const r = mulberry32(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const rates = [0.3, 0.31, 0.32, 0.5, 1, 2.5, 2.5, 4.2, 4.2, 5, 8];
  const nseg = r() < 0.6 ? 1 : r() < 0.7 ? 2 : 3;
  const segs: Seg[] = [];
  for (let i = 0; i < nseg; i++) segs.push({ at: i === 0 ? 0 : Math.floor(r() * 600) * 1000, rate: pick(rates) });
  segs.sort((a, b) => a.at - b.at);
  const hangMode = r() < 0.5;
  const spacingMs = hangMode ? 120_000 : pick([10_000, 30_000]);
  const steps = hangMode ? 14 : 28;
  const p0 = honest();
  if (r() < 0.5) p0.pSlotFail = pick([0.1, 0.2, 0.35, 0.5]);
  if (r() < 0.5) {
    p0.p429 = pick([0.25, 0.5, 1]);
    p0.send429Second = pick([0, 0, 0.3, 1]);
    p0.retryAfter = pick([null, null, "1", "2", "5"]);
  }
  if (r() < 0.15) p0.pBh429 = pick([0.3, 1]);
  if (r() < 0.15) p0.p5xx = pick([0.1, 0.3]);
  if (r() < 0.1) p0.pDead = 0.15;
  if (r() < 0.2) p0.noBlockTime = true;
  if (r() < 0.2) p0.ageExtraSec = pick([20, 45, 55, 70]);
  if (r() < 0.1) {
    p0.quotaFrom = Math.floor(r() * steps);
    p0.quotaTo = p0.quotaFrom + 1 + Math.floor(r() * 4);
  }
  if (r() < 0.1) p0.pHang = 0.2;
  if (p0.pHang) p0.hangMs = pick([1000, 3000]);
  const nfb = pick([1, 1, 2, 2, 2]);
  const fbs: Host[] = [];
  for (let i = 0; i < nfb; i++) {
    const h = honest();
    if (r() < 0.65) {
      // a misbehaving fallback: every feature independently
      if (r() < 0.3) { h.pHang = pick([0.3, 1]); h.hangMs = pick([1000, 2500, 3000, 5000]); h.hangMethods = pick([null, ["sendTransaction"], ["getSlot"], ["getGenesisHash"], ["getSlot", "getBlockTime"], ["getLatestBlockhash"]]); }
      if (r() < 0.25) { h.p429 = pick([0.3, 1]); h.retryAfter = pick([null, "1", "3"]); }
      if (r() < 0.15) h.pQuota = pick([0.3, 1]);
      if (r() < 0.2) h.p5xx = pick([0.3, 1]);
      if (r() < 0.15) h.pDead = pick([0.3, 1]);
      if (r() < 0.3) h.pSendJsonErr = pick([0.5, 1]);
      if (r() < 0.2) h.pSlotFail = pick([0.3, 0.7]);
      if (r() < 0.25) h.slotOffset = pick([-20, -80, -400, 60, 300, 5000]);
      if (r() < 0.15) h.ageExtraSec = pick([-30, 20, 100]);
      if (r() < 0.15) h.noBlockTime = true;
      if (r() < 0.1) h.bhLie = true;
      if (r() < 0.1) { h.quotaFrom = Math.floor(r() * steps); h.quotaTo = h.quotaFrom + 1 + Math.floor(r() * 4); }
    }
    fbs.push(h);
  }
  // r16: what the r15 generator never produced. Drawn from a SECOND stream, after everything above, so every r15 world stays what it was.
  //  - #0 phases: a stall (its slot stops), a lag (-20 .. -400 slots), a block time that keeps getting older, an old block time for a while;
  //  - a #0 whose block time sits near the staleness limit (the primary's own test is its only freshness test: a fallback's skew must not move it);
  //  - small block-time lies by a fallback (inside the clock-skew allowance), small slot offsets, and fallbacks that stall / lag in phases.
  const r2 = mulberry32((seed ^ 0x9e3779b9) | 0);
  const pick2 = <T,>(xs: readonly T[]): T => xs[Math.floor(r2() * xs.length)];
  const phase = (): Phase => {
    const from = 1 + Math.floor(r2() * Math.max(1, steps - 4));
    const to = Math.min(steps, from + 2 + Math.floor(r2() * 7));
    const kind = pick2(["stall", "lag", "lag", "stale", "aged"] as const);
    if (kind === "stall") return { from, to, freeze: true };
    if (kind === "lag") return { from, to, offset: pick2([-20, -80, -250, -400]) };
    if (kind === "stale") return { from, to, ageSlope: pick2([1, 3, 6, 12]) };
    return { from, to, ageExtra: pick2([30, 50, 65, 80]) };
  };
  if (r2() < 0.5) p0.phases = Array.from({ length: r2() < 0.7 ? 1 : 2 }, phase);
  if (r2() < 0.12 && p0.ageExtraSec === 0) p0.ageExtraSec = Math.max(0, 68 - 20 / segs[0].rate + pick2([-6, -3, -1, 1, 3, 6, 9]));
  for (const h of fbs) {
    if (r2() < 0.4 && h.ageExtraSec === 0) h.ageExtraSec = pick2([-9, -7, -5, 5, 7, 9]);
    if (r2() < 0.2 && h.slotOffset === 0) h.slotOffset = pick2([-60, -30, 30, 45]);
    if (r2() < 0.2) h.phases = [phase()];
  }
  // Two world families that put the primary's judgement and a fallback's claims in the same room (the interplays D12 is about):
  //  "429": both hosts rate-limit sends with their own cooldowns, and the fallback may also be slow (the retry moment of #0 must stay #0's own);
  //  "lie": a fallback does not agree with #0 at the first vet (so a later vet of it is the first to measure the keeper's clock skew), lies about its
  //         block times (small: inside the skew allowance; large: switches block-time checks off), while #0's own block time gets old for a while.
  if (r2() < 0.2) {
    p0.p429 = 1;
    p0.send429Second = pick2([0, 0, 0.3]);
    p0.retryAfter = pick2(["2", "2", "3"]);
    const h = fbs[0];
    h.p429 = pick2([0.5, 1]);
    h.retryAfter = pick2(["1", "3", "5"]);
    if (r2() < 0.5) {
      h.pHang = 1;
      h.hangMs = pick2([1000, 2500, 5000]);
      h.hangMethods = ["sendTransaction"];
    }
  }
  if (r2() < 0.25) {
    const h = fbs[0];
    const small = r2() < 0.6; // small lie (inside the skew allowance) with #0's block time just past the staleness limit, or a large lie
    h.ageExtraSec = small ? pick2([7, 9, 9]) : pick2([-30, 30, 100, -9, -7]);
    h.phases = [{ from: 0, to: 1 + Math.floor(r2() * 2), offset: pick2([-400, -250, 300]) }];
    const from = 3 + Math.floor(r2() * Math.max(1, steps - 7));
    const ageExtra = small ? Math.max(0, 68 - 20 / segs[0].rate + pick2([1, 2, 3])) : pick2([40, 55, 60, 64, 68, 72, 78, 90]);
    p0.phases = [...(p0.phases ?? []), { from, to: Math.min(steps, from + 2 + Math.floor(r2() * 6)), ageExtra }];
  }
  //  "lag": a fast chain on which #0 falls far behind for a while without its own block time going stale (a fallback that stays at the head is then
  //         hundreds of slots ahead of #0, and a lone #0 is not judged by that).
  if (r2() < 0.2) {
    const rate = pick2([4.2, 5, 8]);
    segs[0].rate = rate;
    const from = 2 + Math.floor(r2() * Math.max(1, steps - 6));
    const lag = pick2(rate >= 8 ? [-250, -300, -400] : rate >= 5 ? [-250, -300] : [-200, -250]);
    p0.phases = [...(p0.phases ?? []), { from, to: Math.min(steps, from + 3 + Math.floor(r2() * 5)), offset: lag }];
  }
  return { seed, segs, spacingMs, steps, p0, fbs };
}

/** r17 (council keeper548-r16, F3): the worlds in which a request FINDS #0 cooling down from a transient 429 that an earlier request took (P4's found-cooling retries):
 *  a genWorld(seed) world with `followUp`, #0 rate-limiting every send AND its retry (so the push ends with #0 cooling and nothing rescued it), and a fallback that
 *  rate-limits with a cooldown longer than #0's (so a wait that a fallback's cooldown stretches, plant N1, moves #0's retry). genWorld itself is exactly r16. */
export function genFoundWorld(seed: number): World {
  const w = genWorld(seed);
  const r3 = mulberry32((seed ^ 0x85ebca6b) | 0);
  w.p0.p429 = 1;
  w.p0.send429Second = 1;
  w.p0.retryAfter = r3() < 0.5 ? "1" : "2";
  const h = w.fbs[0];
  h.p429 = r3() < 0.5 ? 0.5 : 1;
  h.retryAfter = r3() < 0.5 ? "3" : "5";
  if (r3() < 0.3) {
    h.pHang = 1;
    h.hangMs = [1000, 2500, 5000][Math.floor(r3() * 3)];
    h.hangMethods = ["sendTransaction"];
  }
  w.followUp = true;
  return w;
}

// ── simulated hosts and keeper ──────────────────────────────────────────────
/** r16: #0 answered a keeper request with a transient 429 at `rlAt`; `nextAt` is when the next keeper request reached #0 in the same call (null = none).
 *  r17 (`found`, only in worlds with `followUp`): the call FOUND #0 already cooling down from a transient 429 (another request's) at its start (`rlAt`);
 *  `until` is when that cooldown ends and `nextAt` is when a keeper request first reached #0 in the call. `served`: a fallback served the call (a request
 *  that finds #0 cooling may be answered by a fallback that needs no vet; #0 is then not asked in that call, as for a rescued 429). */
export interface P0Req {
  rlAt: number;
  nextAt: number | null;
  found?: boolean;
  until?: number;
  served?: boolean;
}
export interface StepObs {
  landed: boolean;
  via: string;
  /** What the keeper's send got back: "sig:<host>:<valid>", "HTTP429", "RPCERR", "ERR" ... */
  sendRes: string;
  events: string;
  state: string;
  overrun: boolean;
  /** A fallback served a keeper request (clean HTTP 200) after #0 itself had answered that very request with a transient 429: the keeper
   *  stops there, so #0 is never asked again (a lone #0 would be retried). From this step on #0 legitimately sees fewer requests. */
  rescued: boolean;
  /** Keeper-clock time at which each of the step's five calls (read, second read, fan-out, blockhash, send) began. */
  starts: number[];
  /** For each of the step's five calls: did a keeper request actually reach #0 (not just a probe)? */
  reached0: boolean[];
  /** The documented carve-out applies at this step's read: #0 is demoted (not verified, cooldown over) while a fallback is active, so the read goes
   *  to the fallback and #0 is re-probed at primaryRetryMs, not per request. #0's re-vet then happens at a different moment than for a lone #0. */
  carve: boolean;
  /** r16: per call, the virtual times at which #0 answered a keeper request with a transient 429, and the time of the keeper request that reached
   *  #0 next in the same call (null = none). A fallback's timing / cooldown must never move that retry. */
  p0Retry: P0Req[][];
  /** r16: the failover's active endpoint at the end of the step, and whether #0 was healthy by its own state then. */
  active: number;
  h0: boolean;
  /** r16: a keeper request to #0 failed during this step (threw, or answered other than HTTP 200), so a fallback legitimately took over and
   *  `active` may sit on it at the end of the step. Without such a failure the route must follow #0's health. */
  p0Failed: boolean;
  /** r16: a fallback served a keeper request (HTTP 200) while #0 could not (it had failed a request in this step, was cooling down or was not verified):
   *  the failover moves `active` there, and the next requests legitimately go to the fallback until the probe brings #0 back. */
  fbTook: boolean;
  /** r16: for the step's second read, blockhash and send: the active endpoint at the call's start and whether #0 was healthy with no failed #0 request yet this step. */
  routeAt: Array<{ active: number; ok0: boolean; vetted: boolean }>;
  /** r16: the observation time of the step (virtual). */
  obsAt: number;
  /** r17: a fallback served a keeper request that found #0 cooling down from a transient 429 (#0 was not asked in that call). Only in `followUp` worlds. */
  foundServed: boolean;
}
const URLS = ["https://primary.example.com/", "https://fallback1.example.com/", "https://fallback2.example.com/"];
const OBS_OFFSET_FRAC = 0.85;

/** The class under test (r16: the oracle's own tests run it against planted breaches, so the implementation can be swapped). */
export type FailoverImpl = typeof RpcFailover;
export async function runWorld(w: World, withFallbacks: boolean, trace?: (line: string) => void, schedule?: number[][], Impl: FailoverImpl = RpcFailover): Promise<StepObs[]> {
  const hosts = [w.p0, ...w.fbs];
  const urls = withFallbacks ? URLS.slice(0, 1 + w.fbs.length) : [URLS[0]];
  const c = chain(w.segs);
  const clk = { t: T0 };
  let step = 0;
  let ord: Record<string, number> = {};
  let callId = 0;
  const p0Answered429 = new Set<number>();
  let rescuedThisStep = false;
  let reachedNow = false;
  let p0FailedNow = false;
  let fbTookNow = false;
  // r16: #0's 429 answers and the next request that reaches #0 in the same call (P4)
  let retryNow: P0Req[] = [];
  let foundServedNow = false;
  // r16: a deadline the failover puts on a request (A1) is virtual: the abort time is recorded here and a hang is cut there.
  const deadlineAt = new WeakMap<AbortSignal, { at: number; ctl: AbortController }>();
  const deadline = (ms: number) => {
    const ctl = new AbortController();
    deadlineAt.set(ctl.signal, { at: clk.t + ms, ctl });
    return { signal: ctl.signal, cancel: () => undefined };
  };
  // A probe made by the failover itself (vet, peer probe, background probe) sets a Content-Type header and carries its own abort signal; the
  // keeper's requests (what the test drives through f.fetch) have no headers. (A keeper request may carry a deadline signal from the failover.)
  const isProbe = (init?: RequestInit) => init?.headers !== undefined;
  const base: FetchLike = async (input, init) => {
    let res0: Response;
    const hi0 = URLS.indexOf(String(input));
    if (!isProbe(init) && hi0 === 0) {
      const last = retryNow[retryNow.length - 1];
      if (last !== undefined && last.nextAt === null) last.nextAt = clk.t;
    }
    try {
      res0 = await base0(input, init);
    } catch (e) {
      if (!isProbe(init) && URLS.indexOf(String(input)) === 0) {
        reachedNow = true;
        p0FailedNow = true;
      }
      trace?.(`  step ${step} t=${clk.t - T0} host#${URLS.indexOf(String(input))} ${!isProbe(init) ? "KEEPER" : "probe "} ${JSON.parse(String(init?.body)).method} -> THROW ${(e as Error).message.slice(0, 40)}`);
      throw e;
    }
    trace?.(`  step ${step} t=${clk.t - T0} host#${URLS.indexOf(String(input))} ${!isProbe(init) ? "KEEPER" : "probe "} ${JSON.parse(String(init?.body)).method} -> ${res0.status}`);
    if (!isProbe(init)) {
      // a keeper request (probes made by the failover itself carry headers)
      const hi = URLS.indexOf(String(input));
      if (hi === 0) reachedNow = true;
      if (hi === 0 && res0.status !== 200) p0FailedNow = true;
      if (hi > 0 && res0.status === 200 && (p0FailedNow || clk.t < (e0.downUntil as number) || e0.verified === false)) fbTookNow = true;
      if (hi === 0 && res0.status === 429) {
        p0Answered429.add(callId);
        retryNow.push({ rlAt: clk.t, nextAt: null });
      }
      if (hi > 0 && res0.status === 200 && p0Answered429.has(callId) && !/"error"/.test(await res0.clone().text())) rescuedThisStep = true;
      if (hi > 0 && res0.status === 200 && retryNow[0]?.found === true) {
        retryNow[0].served = true;
        foundServedNow = true;
      }
    }
    return res0;
  };
  const base0: FetchLike = async (input, init) => {
    const url = String(input);
    const hi = URLS.indexOf(url);
    const h = hosts[hi];
    const body = JSON.parse(String(init?.body)) as { method: string; params?: unknown[] };
    const m = body.method;
    const mid = METHOD_ID[m] ?? 99;
    const ordKey = `${hi}:${m}`;
    const o = (ord[ordKey] = (ord[ordKey] ?? -1) + 1);
    const u = (salt: number) => hash01(w.seed, hi, step, mid, salt, m === "sendTransaction" ? o : 0);
    const resp = (status: number, text: string, hdr?: Record<string, string>) => new Response(text, { status, headers: hdr });
    const ok = (result: unknown) => resp(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    if (u(1) < h.pDead) throw new Error(`ECONNRESET ${url}`);
    if (u(2) < h.pHang && (!h.hangMethods || h.hangMethods.includes(m))) {
      // The hang takes hangMs of virtual time, but only for whoever WAITS for this call: flows running concurrently with it (the parallel
      // probes in peerSlots, a background vet) carry on first, so the clock is advanced only once everything that can run without this
      // reply has run.
      await new Promise((r) => setImmediate(r));
      const dl = init?.signal ? deadlineAt.get(init.signal) : undefined;
      if (dl !== undefined && clk.t + h.hangMs > dl.at) {
        // the failover's own deadline fires first: the request is aborted there
        clk.t = Math.max(clk.t, dl.at);
        dl.ctl.abort();
        throw new Error("This operation was aborted (deadline)");
      }
      if (!Number.isFinite(h.hangMs)) await new Promise(() => undefined); // never answers (and no deadline cuts it)
      clk.t += h.hangMs;
      throw new Error("This operation was aborted");
    }
    if ((step >= h.quotaFrom && step < h.quotaTo) || u(3) < h.pQuota) return resp(429, JSON.stringify({ jsonrpc: "2.0", error: { code: -32429, message: "max usage reached" } }));
    if (u(4) < h.p5xx) return resp(503, "unavailable");
    const t = clk.t;
    // r16: phases (a stall, a lag, a block time that keeps getting older) on top of the host's constant behaviour
    let off = h.slotOffset;
    let ageExtraSec = h.ageExtraSec;
    let frozenAt: number | null = null;
    for (const ph of h.phases ?? []) {
      if (step < ph.from || step >= ph.to) continue;
      off += ph.offset ?? 0;
      ageExtraSec += (ph.ageExtra ?? 0) + (ph.ageSlope ?? 0) * (step - ph.from);
      if (ph.freeze && frozenAt === null) frozenAt = T0 + ph.from * w.spacingMs;
    }
    const trueSlot = c.slotAt(t);
    const curSlot = frozenAt === null ? trueSlot : Math.min(trueSlot, c.slotAt(frozenAt)); // the slot THIS host is at
    if (m === "getLatestBlockhash" && o === 0 && u(10) < h.pBh429) {
      return resp(429, "Too many requests for a specific RPC call", h.retryAfter !== null ? { "retry-after": h.retryAfter } : undefined);
    }
    const p429 = m === "sendTransaction" && o > 0 ? h.send429Second : h.p429;
    if (m !== "getGenesisHash" && m !== "getRecentPerformanceSamples" && u(5) < p429 && (hi !== 0 || m === "sendTransaction")) {
      return resp(429, "Too many requests for a specific RPC call", h.retryAfter !== null ? { "retry-after": h.retryAfter } : undefined);
    }
    if (m === "getGenesisHash" || m === "getSlot") if (u(7) < h.pSlotFail) throw new Error(`network: ECONNRESET ${url}`);
    if (m === "getGenesisHash") return ok(GENESIS_HASH.devnet);
    if (m === "getSlot") return ok(curSlot + off);
    if (m === "getBlockTime") {
      if (h.noBlockTime) return resp(200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32004, message: "Block not available" } }));
      return ok(c.timeOf((body.params?.[0] as number) - off, t) - ageExtraSec);
    }
    if (m === "getRecentPerformanceSamples") {
      return ok(Array.from({ length: 5 }, (_, i) => ({ slot: c.slotAt(t - i * 60_000), numSlots: c.slotAt(t - i * 60_000) - c.slotAt(t - (i + 1) * 60_000), numTransactions: 1, samplePeriodSecs: 60 })));
    }
    if (m === "getLatestBlockhash") {
      const s = curSlot + off;
      return ok({ context: { slot: s }, value: { blockhash: h.bhLie ? "bh:bogus" : `bh:${Math.min(s, trueSlot)}`, lastValidBlockHeight: s + 150 } });
    }
    if (m === "sendTransaction") {
      if (u(9) < h.pSend5xx) return resp(503, "unavailable");
      if (u(8) < h.pSendJsonErr) return resp(200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Blockhash not found" } }));
      const bh = String((body.params as unknown[])?.[0] ?? "");
      const bs = /^bh:(\d+)$/.exec(bh);
      const valid = bs !== null && trueSlot - Number(bs[1]) <= 150;
      return ok(`sig:${hi}:${valid ? 1 : 0}`);
    }
    return ok(`ok:${hi}`);
  };
  const logs: string[] = [];
  // (`deadline` is the failover's injectable request-deadline factory; passed through a variable so this file also compiles against sources without it)
  const opts = { cluster: "devnet", urls, base, now: () => clk.t, log: (l: string) => logs.push(l), sleep: async (ms: number) => { clk.t += ms; }, rateLimitJitterMs: 0, deadline } as const;
  const f = new Impl(opts);
  const callRetries: P0Req[][] = [];
  const post = async (method: string, params: unknown[] = []): Promise<unknown> => {
    callId++;
    retryNow = [];
    callRetries.push(retryNow);
    // r17 (P4, found-cooling worlds only): a call that FINDS #0 cooling down from a transient 429 (taken by an earlier request) waits for #0's cooldown like the request that got it
    if (w.followUp && !e0.refused && clk.t < (e0.downUntil as number) && (e0.downUntil as number) <= (e0.rlUntil as number)) retryNow.push({ rlAt: clk.t, nextAt: null, found: true, until: e0.downUntil as number, served: false });
    try {
      const r = await f.fetch(URLS[0], { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      if (r.status !== 200) return `HTTP${r.status}`;
      const j = (await r.json()) as { result?: unknown; error?: unknown };
      return j.error !== undefined ? "RPCERR" : j.result ?? "NORESULT";
    } catch {
      return "ERR";
    }
  };
  const out: StepObs[] = [];
  const e0 = (f as unknown as { eps: Array<Record<string, unknown>> }).eps[0];
  for (step = 0; step < w.steps; step++) {
    ord = {};
    callRetries.length = 0;
    rescuedThisStep = false;
    p0FailedNow = false;
    fbTookNow = false;
    foundServedNow = false;
    const S = T0 + step * w.spacingMs;
    clk.t = Math.max(clk.t, S);
    const logStart = logs.length;
    // `schedule` (the failover run's call start times) puts the lone keeper's calls at the SAME moments: a fallback's slowness delays the
    // keeper's later calls in the failover run, and the lone run must see #0 at those same moments, so that what is compared is what a
    // fallback does to the judgement of #0, not merely that time has passed.
    const starts: number[] = [];
    const at = (i: number) => {
      if (schedule && schedule[step][i] !== undefined) clk.t = Math.max(clk.t, schedule[step][i]);
      starts.push(clk.t);
    };
    // r16: at the start of a call: which endpoint is active, and is #0 healthy by its own state with no request to #0 having failed so far this step?
    const routeAt: Array<{ active: number; ok0: boolean; vetted: boolean }> = [];
    const routeFact = () => ({
      // #0 was vetted (and passed) since this step's first call began: the background probe that brings #0 back has run and settled
      vetted: (e0.lastVetAt as number) >= starts[0],
      active: (f as unknown as { active: number }).active,
      ok0: !p0FailedNow && e0.refused === false && e0.verified === true && e0.confirmed === true && clk.t >= (e0.downUntil as number) && (e0.consecutiveFailures as number) === 0 && (e0.probeFailures as number) === 0,
    });
    const reached0: boolean[] = [];
    const done = () => {
      reached0.push(reachedNow);
      reachedNow = false;
    };
    reachedNow = false;
    at(0);
    const eng = f as unknown as { active: number };
    const carve = withFallbacks && eng.active !== 0 && e0.verified === false && (e0.downUntil as number) <= clk.t && e0.refused === false;
    await post("getBalance");
    done();
    // r16: a second read after the first, once background work (the probe that brings #0 back) has settled: it goes to #0 when #0 is healthy (route property)
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    at(1);
    routeAt.push(routeFact());
    await post("getBalance");
    done();
    at(2);
    await f.fanoutEndpoints().catch(() => undefined);
    reachedNow = false;
    at(3);
    routeAt.push(routeFact());
    const bh = (await post("getLatestBlockhash")) as { value?: { blockhash?: string } } | string;
    const bhs = typeof bh === "object" && bh?.value?.blockhash ? bh.value.blockhash : null;
    done();
    let landed = false;
    let via = "none";
    let sendRes = "none";
    // The driver is BLIND: it issues the same calls whatever the earlier ones returned (a send without a blockhash is dropped by every host),
    // so the stream of keeper requests is identical in both worlds and #0 differs only through what the failover under test does.
    {
      at(4);
      routeAt.push(routeFact());
      reachedNow = false;
      const s = await post("sendTransaction", [bhs ?? "bh:none"]);
      sendRes = String(s);
      if (typeof s === "string" && s.startsWith("sig:")) {
        const [, who, v] = s.split(":");
        landed = v === "1";
        via = `#${who}`;
      }
    }
    done();
    // r17 (found-cooling worlds only): the keeper's next request in the cycle (a concurrent read in production) when #0 is still cooling down from a transient 429 after the push:
    // it FINDS #0 cooling. The lone run makes it where the failover run did, so the request streams stay the same.
    const followUp = w.followUp === true && (schedule ? schedule[step].length > 5 : !e0.refused && clk.t < (e0.downUntil as number) && (e0.downUntil as number) <= (e0.rlUntil as number));
    if (followUp) {
      at(5);
      reachedNow = false;
      await post("getBalance");
      done();
    }
    const obsAt = S + Math.floor(w.spacingMs * OBS_OFFSET_FRAC);
    const overrun = clk.t > obsAt;
    clk.t = Math.max(clk.t, obsAt);
    const events = logs
      .slice(logStart)
      .filter((l) => /endpoint #0 /.test(l) && !/ACTIVE ENDPOINT/.test(l))
      .map((l) => l.replace(/^\[rpc-failover:devnet\] /, "").replace(/slot \d+/g, "slot N").replace(/\d+s old/g, "Ns old")) // the vet may run a moment later: same decision, other numbers
      .join(" | ");
    // #0's own decision state. Absolute timestamps (slotAt, lastVetAt, ...) are NOT compared: a fallback that hangs delays the rest of its
    // step, so #0's own calls may legitimately happen seconds later on the keeper's clock; what must not change is every decision. Cooldowns
    // are compared as "still cooling down at the same absolute observation time".
    // (cooldown end times are not compared either: a hang can move the moment of a failure by seconds; what a cooldown DID is in P2 / P1.)
    const keys = ["refused", "genesisOk", "verified", "confirmed", "rateLimitedCount", "consecutiveFailures", "probeFailures", "backoffExp", "bhStale", "bhBackoffExp"];
    const derived: Array<[string, unknown]> = [
      ["hasOwnRate", e0.ownRate !== null],
      ["ownRate", e0.ownRate === null ? null : Math.round((e0.ownRate as number) * 2) / 2],
    ];
    const state = JSON.stringify([...keys.map((k) => [k, k === "lastError" && typeof e0[k] === "string" ? (e0[k] as string).replace(/slot \d+/g, "slot N").replace(/\d+s old/g, "Ns old") : e0[k]]), ...derived]);
    const h0 = e0.refused === false && e0.verified === true && e0.confirmed === true && obsAt >= (e0.downUntil as number) && (e0.consecutiveFailures as number) === 0 && (e0.probeFailures as number) === 0;
    out.push({ landed, via, sendRes, events, state, overrun, rescued: rescuedThisStep, starts, reached0, carve, routeAt, p0Retry: callRetries.splice(0), active: eng.active, h0, p0Failed: p0FailedNow, fbTook: fbTookNow, obsAt, foundServed: foundServedNow });
  }
  return out;
}

export interface Diff { step: number; kind: "P1" | "P2" | "P3" | "P4" | "P5" | "R"; lone: string; failover: string }
/** What a check actually looked at (r16): how many steps / pairs each property was evaluated on. */
export interface CheckStats { p1Strict: number; p1Cum: number; p2p3: number; p4Pairs: number; p4Found: number; p4Skipped: number; rCalls: number; rObs: number; p5: number }
export async function check(w: World, Impl: FailoverImpl = RpcFailover): Promise<{ invalid: boolean; diff: Diff | null; compared: number; total: number; cut: string; stats: CheckStats }> {
  const stats: CheckStats = { p1Strict: 0, p1Cum: 0, p2p3: 0, p4Pairs: 0, p4Found: 0, p4Skipped: 0, rCalls: 0, rObs: 0, p5: 0 };
  const b = await runWorld(w, true, undefined, undefined, Impl);
  const a = await runWorld(w, false, undefined, b.map((x) => x.starts), Impl);
  if (a.some((x) => x.overrun) || b.some((x) => x.overrun)) return { invalid: true, diff: null, compared: 0, total: w.steps, cut: "overrun", stats };
  const firstRescue = b.findIndex((x) => x.rescued);
  // #0's decisions are a function of its own evidence: the comparison holds for as long as #0 is asked the same questions. A fallback that
  // serves a request #0 did not (it was cooling down / unverified, or its 429 was rescued) means #0 legitimately sees a different request
  // stream from there on, so P2 / P3 are compared up to the first step where a keeper request reached #0 in only one of the two worlds.
  const firstDivergence = a.findIndex((x, k) => x.reached0.join() !== b[k].reached0.join());
  const firstCarve = b.findIndex((x) => x.carve);
  // r17 (found-cooling worlds): a fallback that served a request which found #0 cooling down (a rescue of the same kind: #0 was not asked in that call)
  const firstFound = b.findIndex((x) => x.foundServed);
  const sameUpTo = Math.min(w.steps, firstRescue < 0 ? w.steps : firstRescue, firstDivergence < 0 ? w.steps : firstDivergence, firstCarve < 0 ? w.steps : firstCarve, firstFound < 0 ? w.steps : firstFound);
  const cut = sameUpTo >= w.steps ? "none" : sameUpTo === firstRescue ? "rescue" : sameUpTo === firstCarve ? "carve-out" : sameUpTo === firstFound ? "found-cooling" : "other-routing";
  // (P1 / P4 / R and P5 below run on every step, whatever the cut)
  const ret = (diff: Diff | null) => ({ invalid: false, diff, compared: sameUpTo, total: w.steps, cut, stats });
  let cumLone = 0;
  let lastCutObs = Number.NEGATIVE_INFINITY;
  let cumFo = 0;
  let healthySince: number | null = null;
  let lastFailObs = Number.NEGATIVE_INFINITY;
  for (let k = 0; k < w.steps; k++) {
    // P1 on EVERY step (r16), no stop at the carve-out: fallbacks only ADD attempts, so the failover keeper never lands fewer pushes than a lone #0.
    //  - while #0 is asked the same questions in both worlds (k < sameUpTo) every single push a lone #0 lands lands with fallbacks too;
    //  - on all steps, the failover keeper has landed at least as many pushes so far as the lone keeper. (After a rescue or a vet that came a step
    //    later, #0 has one strike more or less than a lone #0 and a lone #0's luck on one step is not owed: the failover keeper landed another push
    //    itself. What a lock-out of a demoted #0 loses is not compensated.)
    // P5 (r16), on every step: which keeper requests reach #0 is explained. A request reaches #0 in one world only where a fallback rescued #0's
    // 429 (the keeper stops there), a fallback served what #0 could not (cooling, failing), the documented carve-out applies (a demoted #0 with a
    // fallback active is re-probed at primaryRetryMs), or one of those happened recently enough that `active` has not yet been brought back by the probe (primaryRetryMs + slotCheckIntervalMs + one step).
    // Any other difference means #0 was used where a lone #0 would not have been, or not used where it would have been.
    stats.p5++;
    if (b[k].carve || b[k].rescued || b[k].fbTook) lastCutObs = b[k].obsAt;
    else if (b[k].starts[0] - lastCutObs >= PRIMARY_RETRY_MS + SLOT_CHECK_MS + w.spacingMs) {
      const i = a[k].reached0.findIndex((x, c) => x !== b[k].reached0[c]);
      if (i >= 0) return ret({ step: k, kind: "P5", lone: `call ${i}: ${a[k].reached0[i] ? "reached #0" : "did not reach #0"}`, failover: `call ${i}: ${b[k].reached0[i] ? "reached #0" : "did not reach #0"} (no rescue or carve-out in the last ${(PRIMARY_RETRY_MS + SLOT_CHECK_MS + w.spacingMs) / 1000} s)` });
    }
    stats.p1Cum++;
    if (k < sameUpTo) stats.p1Strict++;
    cumLone += a[k].landed ? 1 : 0;
    cumFo += b[k].landed ? 1 : 0;
    if (k < sameUpTo && a[k].landed && !b[k].landed) return ret({ step: k, kind: "P1", lone: `landed via ${a[k].via}`, failover: `not landed (via ${b[k].via})` });
    if (cumFo < cumLone) return ret({ step: k, kind: "P1", lone: `${cumLone} pushes landed so far (step ${k}: ${a[k].landed ? "landed via " + a[k].via : "not landed"})`, failover: `${cumFo} pushes landed so far (step ${k}: ${b[k].landed ? "landed via " + b[k].via : "not landed (via " + b[k].via + ")"})` });
    if (k < sameUpTo) {
      stats.p2p3++;
      if (a[k].events !== b[k].events) return ret({ step: k, kind: "P2", lone: a[k].events || "(none)", failover: b[k].events || "(none)" });
      if (a[k].state !== b[k].state) {
        const sa = JSON.parse(a[k].state) as Array<[string, unknown]>;
        const sb = JSON.parse(b[k].state) as Array<[string, unknown]>;
        const d = sa.map(([n, v], i) => [n, v, sb[i][1]] as const).filter(([, x, y]) => JSON.stringify(x) !== JSON.stringify(y));
        return ret({ step: k, kind: "P3", lone: d.map(([n, x]) => `${n}=${JSON.stringify(x)}`).join(" "), failover: d.map(([n, , y]) => `${n}=${JSON.stringify(y)}`).join(" ") });
      }
    }
    // P4 (r16): a fallback's timing, timeout or cooldown never moves when #0 is retried. For every call in which #0 answered a transient 429
    // and a later keeper request reached #0 again, the gap between the two is the same in both worlds (it is #0's own cooldown). A call a
    // fallback rescued (clean 200 right after #0's 429: the keeper stops there) has no retry in the failover world and is not compared.
    for (let c = 0; c < a[k].p0Retry.length; c++) {
      const la = a[k].p0Retry[c].filter((r) => r.found !== true); // (found-cooling entries are judged below)
      const fa = (b[k].p0Retry[c] ?? []).filter((r) => r.found !== true);
      for (let j = 0; j < Math.min(la.length, fa.length); j++) {
        // a retry the lone keeper made and the failover keeper did not, with no rescue to explain it: #0 was never retried
        if (la[j].nextAt !== null && fa[j].nextAt === null && !b[k].rescued) return ret({ step: k, kind: "P4", lone: `call ${c}: #0 429 at ${la[j].rlAt - T0}, retried ${la[j].nextAt! - la[j].rlAt} ms later`, failover: `call ${c}: #0 429 at ${fa[j].rlAt - T0}, never retried (no rescue)` });
        if (la[j].nextAt === null || fa[j].nextAt === null) continue;
        // r17 (found-cooling worlds only): the gap of #0's OWN 429 retry is judged in the r16 worlds (rpc-failover-548r15-d12.test.ts). In this family #0 429s every send,
        // so the gap often includes #0's own vet falling due (a vet of #0 is skipped for slotCheckIntervalMs after the last one) at a different moment in the two worlds
        // when #0's request stream differs (F2, e.g. seeds 20261913 and 20262206 of this family); that is not what this family is about, and it is counted, not hidden.
        if (w.followUp) {
          stats.p4Skipped++;
          continue;
        }
        stats.p4Pairs++;
        const gl = la[j].nextAt! - la[j].rlAt;
        const gf = fa[j].nextAt! - fa[j].rlAt;
        if (gl !== gf) return ret({ step: k, kind: "P4", lone: `call ${c}: #0 429 at ${la[j].rlAt - T0}, retried ${gl} ms later`, failover: `call ${c}: #0 429 at ${fa[j].rlAt - T0}, retried ${gf} ms later` });
      }
    }
    // P4 for a call that FOUND #0 cooling down from a transient 429 that an earlier request took (r17, found-cooling worlds): #0 is asked again when ITS cooldown ends,
    // however long a fallback's request in that call took and whatever cooldown a fallback has. The gap from the end of #0's cooldown to the request that reaches #0
    // is the same in both worlds; a call a fallback served (clean 200 before that moment) has no retry in the failover world and is not compared.
    for (let c = 0; c < a[k].p0Retry.length; c++) {
      const lf = a[k].p0Retry[c].find((r) => r.found === true);
      const ff = (b[k].p0Retry[c] ?? []).find((r) => r.found === true);
      if (lf === undefined || ff === undefined || ff.served === true) continue; // found in one world only (#0's state differs: P1 / P2 / P3 / P5 judge that), or served by a fallback
      if (lf.nextAt !== null && ff.nextAt === null) return ret({ step: k, kind: "P4", lone: `call ${c}: found #0 cooling until ${lf.until! - T0}, retried ${lf.nextAt - lf.until!} ms after it ended`, failover: `call ${c}: found #0 cooling until ${ff.until! - T0}, never retried (no fallback served it)` });
      if (lf.nextAt === null || ff.nextAt === null) continue;
      // same rule: only when #0's cooldown ends at the same moment in both worlds (#0 was given the same evidence) and the call began at the same moment
      if (lf.until !== ff.until || a[k].starts[c < 2 ? c : c + 1] !== b[k].starts[c < 2 ? c : c + 1]) {
        stats.p4Skipped++;
        continue;
      }
      stats.p4Found++;
      const gl = lf.nextAt - lf.until!;
      const gf = ff.nextAt - ff.until!;
      if (gl !== gf) return ret({ step: k, kind: "P4", lone: `call ${c}: found #0 cooling until ${lf.until! - T0}, retried ${gl} ms after it ended`, failover: `call ${c}: found #0 cooling until ${ff.until! - T0}, retried ${gf} ms after it ended` });
    }
    // R (r16): the route follows #0's health. #0 has been "quiet" when it was healthy at every observation and no request to #0 failed for
    // primaryRetryMs + slotCheckIntervalMs + one step (a failed or rescued request legitimately leaves `active` on a fallback until the next probe,
    // which comes at primaryRetryMs; after that the probe has run and settled). Then:
    //  - every call after the first of a step that starts with #0 healthy and no failed #0 request yet in the step finds #0 active (the first
    //    read is exempt: the probe that brings #0 back runs with it);
    //  - at the end of a step in which no request to #0 failed, #0 is active.
    const quietFor = (t: number) => healthySince !== null && t - Math.max(healthySince, lastFailObs) >= PRIMARY_RETRY_MS + SLOT_CHECK_MS + w.spacingMs;
    // a probe that vetted #0 since the step began has settled before the second read: #0 is active again (K1: the probe passes, nothing switches)
    if (b[k].routeAt[0].vetted && b[k].routeAt[0].ok0 && b[k].routeAt[0].active !== 0) {
      return ret({ step: k, kind: "R", lone: "(a lone keeper only has #0)", failover: `second read: #0 passed a vet since the step began and is healthy, yet the active endpoint is #${b[k].routeAt[0].active}` });
    }
    if (quietFor(b[k].starts[0])) {
      stats.rCalls += b[k].routeAt.length;
      for (const [i, r] of b[k].routeAt.entries()) {
        if (r.ok0 && r.active !== 0) return ret({ step: k, kind: "R", lone: "(a lone keeper only has #0)", failover: `${["second read", "blockhash", "send"][i]}: #0 healthy (since ${healthySince! - T0}) and not failing this step, yet the active endpoint is #${r.active}` });
      }
    }
    if (!b[k].h0) healthySince = null;
    else if (healthySince === null) healthySince = b[k].obsAt;
    if (b[k].p0Failed) lastFailObs = b[k].obsAt;
    else if (healthySince !== null && quietFor(b[k].obsAt) && (stats.rObs++, b[k].active !== 0)) {
      return ret({ step: k, kind: "R", lone: "(a lone keeper only has #0)", failover: `#0 healthy since ${healthySince - T0} and not failing, observed at ${b[k].obsAt - T0}, yet the active endpoint is #${b[k].active}` });
    }
  }
  return ret(null);
}

// ── shrinking: keep simplifying the world while a difference remains ────────
export async function shrink(w0: World, kind: Diff["kind"]): Promise<World> {
  let w = w0;
  const fails = async (x: World) => {
    const r = await check(x);
    return r.diff !== null && r.diff.kind === kind;
  };
  const num = ["pDead", "p5xx", "p429", "pQuota", "pHang", "pSendJsonErr", "pSlotFail", "slotOffset", "ageExtraSec", "send429Second", "quotaFrom", "quotaTo"] as const;
  for (let round = 0; round < 6; round++) {
    let changed = false;
    const cands: World[] = [];
    for (let i = 0; i < w.fbs.length; i++) cands.push({ ...w, fbs: w.fbs.filter((_, j) => j !== i) });
    cands.push({ ...w, steps: Math.max(2, Math.ceil(w.steps / 2)) });
    cands.push({ ...w, segs: [w.segs[0]] });
    for (const n of num) {
      cands.push({ ...w, p0: { ...w.p0, [n]: 0 } });
      w.fbs.forEach((_, i) => cands.push({ ...w, fbs: w.fbs.map((h, j) => (j === i ? { ...h, [n]: 0 } : h)) }));
    }
    cands.push({ ...w, p0: { ...w.p0, noBlockTime: false, retryAfter: null, phases: undefined } });
    w.fbs.forEach((_, i) => cands.push({ ...w, fbs: w.fbs.map((h, j) => (j === i ? { ...h, phases: undefined } : h)) }));
    w.fbs.forEach((_, i) => cands.push({ ...w, fbs: w.fbs.map((h, j) => (j === i ? { ...h, noBlockTime: false, bhLie: false, hangMethods: null, retryAfter: null } : h)) }));
    for (const c of cands) {
      if (JSON.stringify(c) === JSON.stringify(w)) continue;
      if (await fails(c)) {
        w = c;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return w;
}
