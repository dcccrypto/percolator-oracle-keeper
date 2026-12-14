import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";
import { hash01, mulberry32 } from "./rpc-failover-548r15.harness.ts";

// 548r18: D12 stated once, as a property of every keeper request, checked on real timer interleavings.
//
//   T  For every keeper request R (read, blockhash, send, confirmation poll) that a keeper with ONLY #0 completes successfully at time L(R)
//      after R was issued, the keeper with fallbacks completes R successfully at a time F(R) <= L(R) + TOL_MS.
//      (Fallbacks may only make a request succeed sooner or where #0 alone fails; a fallback's values or timing never delay #0.)
//
// The worlds are the D12 premise: #0 is healthy by its own evidence (it always answers, honestly, after its own latency) except for transient
// 429s (#0's own evidence, which a lone #0 waits out when the cooldown is short). Everything else that varies is fallbacks: every 2 s each fallback
// is fast, slow, hangs (honouring or ignoring the abort signal), 429s, 5xxs, resets or answers a send with a JSON-RPC error, for the keeper's
// requests and (after the floor is corroborated, see below) for the failover's own probes too. Requests arrive in bursts, concurrently, so the
// paths of D12 are reached by interleaving and not by hand: #0's own 429 (pass 0 bounded fallback, pass 1 retry), a request that finds #0
// cooling down (the found window), the moment #0's cooldown expires, `active` sitting on a fallback after a rescue (active-fallback reads),
// writes, blockhashes and confirmation polls, the fire-and-forget fan-out vet of the fallbacks, and the probes a vet makes.
//
// Real timers: the run installs a virtual event clock as globalThis.setTimeout / clearTimeout and Date.now, so the production timer code is what
// runs (RpcFailover is built with its defaults: its sleep, its request deadline and its probe timeout are plain setTimeout; nothing is injected
// except the transport and rateLimitJitterMs 0). The clock jumps to the next timer only once every promise that can run has run (macrotask
// drain), so concurrent flows interleave exactly as they would on Node, timer clamping included (a 0 ms timer is 1 ms). TOL_MS absorbs those
// 1 ms clamps on the failover's extra timers (deadline(0), sleep(0)); each run reports the largest lateness it saw.
//
// Out of this property (each is the r16 differential property's domain, or a documented decision):
//  - #0's own non-429 failures (5xx, network errors, stale, lagging): the demoted-#0 carve-out (re-probed at primaryRetryMs) lives there.
//  - fallbacks' VALUE lies (slot / block time / blockhash): the r16 property; here every host is honest about the chain.
//  - #0's first-baseline vet waiting for peerSlots (r16 F2, older than #548, out of scope by decision): fallbacks' probes answer at once for
//    the first WARM_MS, by which time the floor is corroborated; a vet of #0 with no floor afterwards is counted (stats.firstBaselineLate) and
//    would show as a difference, not be skipped.
//  - a confirmation poll the failover pins to the fallback that took the send (F4: the signature is only known there); it is counted, not compared.
//  - #0's probes (genesis, slot, block time, chain speed) answer at once and are never 429'd here: when #0 is vetted is the r16 property's P2/P4.

export const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);
export const TOL_MS = 5;
const SLOT0 = 500_000_000;
const HISTORY_MS = 600_000;
export const URLS = ["https://primary.example.com/", "https://fallback1.example.com/", "https://fallback2.example.com/"];
const WARM_MS = 3_000;
const WIN_MS = 2_000;
export type FbMode = "ok" | "slow" | "hang" | "hangHard" | "r429" | "r503" | "reset" | "jsonErr";
const MODES: Array<[FbMode, number]> = [
  ["ok", 0.36],
  ["slow", 0.1],
  ["hang", 0.17],
  ["hangHard", 0.1],
  ["r429", 0.1],
  ["r503", 0.05],
  ["reset", 0.07],
  ["jsonErr", 0.05],
];
const METHOD_ID: Record<string, number> = { getGenesisHash: 1, getSlot: 2, getBlockTime: 3, getRecentPerformanceSamples: 4, getLatestBlockhash: 5, sendTransaction: 6, getBalance: 7, getSignatureStatuses: 8 };
export type Kind = "read" | "blockhash" | "send" | "status";
const METHOD: Record<Kind, string> = { read: "getBalance", blockhash: "getLatestBlockhash", send: "sendTransaction", status: "getSignatureStatuses" };

export interface Req {
  i: number;
  at: number;
  kind: Kind;
}
export interface Win429 {
  from: number;
  to: number;
  retryAfter: string | null;
}
export interface TWorld {
  seed: number;
  rate: number;
  nFb: number;
  reqs: Req[];
  w429: Win429[];
  fanout: boolean;
  horizon: number;
}

export function genTWorld(seed: number): TWorld {
  const rnd = mulberry32(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  const rate = 2 + rnd() * 2;
  const nFb = rnd() < 0.7 ? 2 : 1;
  const reqs: Req[] = [{ i: 0, at: T0, kind: "read" }];
  const bursts: number[] = [];
  const nB = 6 + Math.floor(rnd() * 9);
  for (let b = 0; b < nB; b++) bursts.push(T0 + WARM_MS + Math.floor(rnd() * 30_000));
  bursts.sort((a, b) => a - b);
  for (const b of bursts) {
    const n = 1 + Math.floor(rnd() * 4);
    for (let k = 0; k < n; k++) {
      const u = rnd();
      const kind: Kind = u < 0.25 ? "send" : u < 0.45 ? "blockhash" : u < 0.9 ? "read" : "status";
      reqs.push({ i: reqs.length, at: b + (k === 0 ? 0 : Math.floor(rnd() * (rnd() < 0.3 ? 2_500 : 600))), kind });
    }
  }
  reqs.sort((a, b) => a.at - b.at || a.i - b.i);
  reqs.forEach((r, i) => (r.i = i));
  const w429: Win429[] = [];
  const nW = 2 + Math.floor(rnd() * 5);
  for (let k = 0; k < nW; k++) {
    const from = pick(bursts) - Math.floor(rnd() * 200);
    const len = rnd() < 0.6 ? 1 + Math.floor(rnd() * 400) : 400 + Math.floor(rnd() * 2_100);
    const u = rnd();
    const retryAfter = u < 0.35 ? null : u < 0.6 ? "1" : u < 0.85 ? "2" : u < 0.9 ? "3" : "5";
    w429.push({ from, to: from + len, retryAfter });
  }
  return { seed, rate, nFb, reqs, w429, fanout: rnd() < 0.6, horizon: reqs[reqs.length - 1].at + 40_000 };
}

// ── virtual event clock (real Node timer semantics, virtual time) ─────────────────────────────────────────────
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realNow = Date.now;
const realSetImmediate = globalThis.setImmediate;
interface Timer {
  at: number;
  seq: number;
  fn: () => void;
}
class VClock {
  t = T0;
  private seq = 0;
  readonly timers = new Map<number, Timer>();
  install(): void {
    const self = this;
    (globalThis as { setTimeout: unknown }).setTimeout = function (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) {
      const d = Number(ms);
      const delay = d >= 1 && d <= 2 ** 31 - 1 ? d : 1; // Node: a delay < 1 ms (or NaN) is 1 ms
      const id = ++self.seq;
      self.timers.set(id, { at: self.t + delay, seq: id, fn: () => fn(...args) });
      const h = { id, unref: () => h, ref: () => h, hasRef: () => true, refresh: () => h, [Symbol.toPrimitive]: () => id };
      return h;
    };
    (globalThis as { clearTimeout: unknown }).clearTimeout = function (h: unknown) {
      if (h && typeof h === "object" && "id" in (h as object)) self.timers.delete((h as { id: number }).id);
      else if (typeof h === "number") self.timers.delete(h);
    };
    Date.now = () => self.t;
  }
  uninstall(): void {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    Date.now = realNow;
  }
  /** Run until no timer is left (or the next one is past `horizon`): before each jump every runnable promise / microtask is drained. */
  async run(horizon: number, onSettled?: () => void): Promise<void> {
    for (;;) {
      for (let k = 0; k < 4; k++) await new Promise<void>((r) => realSetImmediate(r));
      onSettled?.();
      let next: [number, Timer] | null = null;
      for (const e of this.timers) if (next === null || e[1].at < next[1].at || (e[1].at === next[1].at && e[1].seq < next[1].seq)) next = e;
      if (next === null || next[1].at > horizon) return;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
    }
  }
}

export type FailoverImpl = typeof RpcFailover;
/** The failover's private state the harness reads (never writes). */
type Eng = {
  active: number;
  eps: Array<{ downUntil: number; rlUntil: number; verified: boolean; lastVetAt: number; vetting: Promise<boolean> | null }>;
  pin: { idx: number; until: number } | null;
  floorSlot: number | null;
};
/** r20: one transient 429 #0 answered (to a keeper call, to a probe of #0's own vet, or to a fallback's flow reading #0). `cools`: #0's own state
 *  takes a cooldown from it by the D12 spec (a keeper call; a vet's genesis / slot probe), ms = what its Retry-After asks (markRateLimited). */
export interface P0Ev {
  callAt: number;
  at: number;
  ms: number;
  cls: "keeper" | "vet" | "peer";
  m: string;
  cools: boolean;
}
/** markRateLimited's cooldown for a Retry-After value (null = rateLimitCooldownMs, 2 s) */
const raMs = (ra: string | null): number => Math.min(60_000, Math.max(1_000, ra === null ? 2_000 : Number(ra) * 1000));
const SLOT_CHECK_MS = 10_000; // RpcFailover default slotCheckIntervalMs
/** One fetch the caller made for a keeper request (r19: with the web3.js caller loop a request makes up to 5). */
export interface CallObs {
  at: number;
  doneAt: number | null;
  status: number | "ERR" | null; // null = still held at the horizon
  p0CoolEndAtIssue: number; // end of #0's transient 429 cooldown when this fetch was issued (0 = #0 not cooling)
  p0CallTimes: number[];
  p0Own429: Array<{ at: number; ms: number; callAt: number }>; // at = when the 429 reached the failover, callAt = when #0 was called
  pinnedSeen: boolean;
}
/** r19 options (all off = the r18 run exactly). */
export interface RunOpts {
  /** the keeper's real caller: web3.js Connection retries a 429 itself (lib/index.cjs.js:5243-5265: 5 fetches, 500 ms doubling) */
  caller?: "web3";
  /** #0's own probes (vet getSlot / genesis / block time) answer 429 inside #0's 429 windows too (markDown -> markRateLimited, 2 s) */
  probe429?: boolean;
  /** #0's keeper 429s arrive after 0-149 ms instead of at once */
  lat429?: boolean;
}
export interface ReqObs {
  calls: CallObs[];
  i: number;
  kind: Kind;
  at: number;
  doneAt: number | null; // null = still held at the horizon
  ok: boolean;
  outcome: string;
  p0Attempts: number;
  p0CallTimes: number[]; // when the keeper calls of this request reached #0
  p0Own429: Array<{ at: number; ms: number }>; // #0's own 429 answers to this request (time, cooldown it gives)
  p0CoolEndAtIssue: number; // end of #0's transient 429 cooldown at issue (0 = #0 not cooling)
  pinnedAtDone: boolean;
  pinnedSeen: boolean; // a confirmation poll that found the pin on a fallback when one of its calls went out
  p0Calls: number; // keeper calls of this request that reached #0 and were answered 200 by it
  activeAtIssue: number;
  p0CoolingAtIssue: boolean;
  pinnedToFallback: boolean;
  p0Saw429: boolean;
  p0CallsAfter429: number;
  fbCut: number; // fallback requests of this keeper request abandoned by the failover's deadline
  fbHeld: number; // fallback requests that never answered (hang)
}
export interface RunOut {
  obs: ReqObs[];
  /** #0's own transient-429 cooldowns by the spec (P0Ev.cools), with when #0 was asked (callAt) */
  p0Cool: Array<{ from: number; to: number; callAt: number }>;
  /** r20: every transient 429 #0 answered */
  p0Events: P0Ev[];
  /** r20: each probe of a vet of #0, from when it went out to when its answer landed (#0 is being asked then, on #0's own clock); ev = its 429 */
  p0VetCall: Array<{ from: number; to: number; ev: P0Ev | null }>;
  /** r20 T4 (#0 contact discipline, this world): a #0 vet started while #0 was cooling down or before its own vet was due; a fallback's flow read #0 while it was cooling */
  contact: string[];
  /** r20 T5 (#0's cooldown is #0's own answer, this world): #0's cooldown rose with no own 429 of #0 at that moment, or past what that 429 asked */
  attrib: string[];
  /** keeper calls that reached #0 while #0 was cooling down (counted; a lone #0 does it only when the call passed #0's checks before another request's 429 landed) */
  keeperWhileCooling: number;
  firstBaselineVetsAfterWarm: number;
  logs: string[];
}

const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
const tooMany = (retryAfter: string | null) => new Response("Too many requests for a specific RPC call", { status: 429, headers: retryAfter === null ? undefined : { "retry-after": retryAfter } });

export async function runT(w: TWorld, withFallbacks: boolean, Impl: FailoverImpl = RpcFailover, trace?: (l: string) => void, opts: RunOpts = {}): Promise<RunOut> {
  const clk = new VClock();
  const urls = withFallbacks ? URLS.slice(0, 1 + w.nFb) : [URLS[0]];
  const slotAt = (t: number) => SLOT0 + Math.floor(((t - T0 + HISTORY_MS) / 1000) * w.rate);
  const timeOfSlot = (s: number) => T0 - HISTORY_MS + ((s - SLOT0) / w.rate) * 1000;
  const obs: ReqObs[] = [];
  const logs: string[] = [];
  let firstBaselineVetsAfterWarm = 0;
  let eng: Eng | null = null;
  const p0Cool: Array<{ from: number; to: number; callAt: number }> = []; // every transient 429 cooldown #0's own state takes by the spec
  const p0Events: P0Ev[] = [];
  const p0VetCall: Array<{ from: number; to: number; ev: P0Ev | null }> = [];
  const contact: string[] = [];
  const attrib: string[] = [];
  let keeperWhileCooling = 0;
  // r19 lat429: #0's 429s take 0-149 ms to arrive; r20: the same for #0's probes, as a function of the moment #0 was asked
  const lat429At = (callAt: number): number => (opts.lat429 ? Math.floor(hash01(w.seed, 0, callAt - T0, 0, 901) * 150) : 0);
  const coolsBySpec = (e: P0Ev) => e.cls === "keeper" || (e.cls === "vet" && (e.m === "getGenesisHash" || e.m === "getSlot"));
  const answer = (m: string, params: unknown[] | undefined, tag: number, t: number): Response => {
    const cur = slotAt(t);
    switch (m) {
      case "getGenesisHash":
        return ok(GENESIS_HASH.devnet);
      case "getSlot":
        return ok(cur);
      case "getBlockTime": {
        const s = typeof params?.[0] === "number" ? (params[0] as number) : cur;
        return ok(Math.floor(timeOfSlot(s) / 1000));
      }
      case "getRecentPerformanceSamples":
        return ok([{ numSlots: Math.round(w.rate * 60), numTransactions: 1, samplePeriodSecs: 60, slot: cur }]);
      case "getLatestBlockhash":
        return ok({ context: { slot: cur }, value: { blockhash: `bh${cur}`, lastValidBlockHeight: cur + 150 } });
      case "sendTransaction":
        return ok(`sig-${tag}`);
      case "getSignatureStatuses":
        return ok({ context: { slot: cur }, value: [null] });
      default:
        return ok({ context: { slot: cur }, value: 1 });
    }
  };
  // a promise that settles after `ms` of virtual time, or rejects when `signal` aborts first (unless it ignores the signal)
  const after = <T,>(ms: number, v: () => T, signal: AbortSignal | undefined, honourAbort = true): Promise<T> =>
    new Promise<T>((res, rej) => {
      if (honourAbort && signal?.aborted) return rej(new DOMException("This operation was aborted", "AbortError"));
      const h = Number.isFinite(ms)
        ? setTimeout(() => {
            try {
              res(v());
            } catch (e) {
              rej(e);
            }
          }, ms)
        : null;
      if (honourAbort) signal?.addEventListener("abort", () => (h !== null && clearTimeout(h), rej(new DOMException("This operation was aborted", "AbortError"))), { once: true });
    });
  const base: FetchLike = async (input, init) => {
    const hi = URLS.indexOf(String(input));
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: unknown[] };
    const m = body.method;
    const mid = METHOD_ID[m] ?? 99;
    const probe = init?.headers !== undefined; // the failover's own probes carry headers; the keeper's requests (driven below) do not
    const tag = probe ? -1 : body.id - 1000;
    const t = clk.t;
    const o = !probe ? obs[tag] : undefined;
    const c = o ? o.calls[o.calls.length - 1] : undefined; // the caller's current fetch for this request (#0 is never abandoned, so #0 calls are its)
    if (o && o.kind === "status" && eng !== null && eng.pin !== null && t < eng.pin.until && eng.pin.idx !== 0) {
      o.pinnedSeen = true;
      if (c) c.pinnedSeen = true;
    }
    const sig = init?.signal ?? undefined;
    if (hi === 0) {
      const e0 = eng?.eps[0];
      const coolingNow = e0 !== undefined && t < e0.downUntil;
      if (probe) {
        // r20: which flow asked #0. Inside a vet of #0 already running: that vet. Otherwise a vet of #0 starts with this very call (vet() sets
        // `vetting` right after doVet's first probe goes out, before any other code runs) or it is a fallback's flow reading #0.
        const inVet = e0 !== undefined && e0.vetting !== null;
        const due = e0 === undefined || !e0.verified || t - e0.lastVetAt >= SLOT_CHECK_MS;
        const pw = opts.probe429 ? w.w429.find((x) => t >= x.from && t < x.to) : undefined;
        const ev: P0Ev | null = pw ? { callAt: t, at: t, ms: raMs(pw.retryAfter), cls: "vet", m, cools: false } : null;
        const lat = pw ? lat429At(t) : 0;
        let cls: "vet" | "peer" | null = inVet ? "vet" : null;
        const vc = { from: t, to: t, ev };
        const land = () => {
          if (!ev) return;
          ev.at = clk.t;
          vc.to = clk.t;
          ev.cls = cls ?? "vet";
          ev.cools = coolsBySpec(ev);
          p0Events.push(ev);
          if (ev.cools) p0Cool.push({ from: ev.at, to: ev.at + ev.ms, callAt: ev.callAt });
          trace?.(`t=${clk.t - T0} #0 PROBE ${m} -> 429 (${pw?.retryAfter ?? "-"}, ${ev.cls})${lat ? ` called at t=${t - T0}` : ""}`);
        };
        if (inVet) {
          p0VetCall.push(vc);
          if (lat === 0) land();
        } else
          queueMicrotask(() => {
            const started = e0 !== undefined && e0.vetting !== null;
            if (started && coolingNow) contact.push(`t=${t - T0} a vet of #0 started (${m}) while #0 was cooling down to t=${(e0 as { downUntil: number }).downUntil - T0}`);
            else if (started && !due) contact.push(`t=${t - T0} a vet of #0 started (${m}) before #0's own vet was due`);
            else if (!started && coolingNow) contact.push(`t=${t - T0} a fallback's flow read #0 (${m}) while #0 was cooling down to t=${(e0 as { downUntil: number }).downUntil - T0}`);
            cls = started ? "vet" : "peer";
            if (started) p0VetCall.push(vc);
            if (lat === 0) land();
          });
        if (pw) {
          if (lat === 0) return tooMany(pw.retryAfter);
          return after(lat, () => (land(), tooMany(pw.retryAfter)), sig);
        }
        return answer(m, body.params, tag, t);
      }
      if (coolingNow) {
        keeperWhileCooling++;
        contact.push(`t=${t - T0} a keeper ${m} (r${tag}) reached #0 while #0 was cooling down to t=${(e0 as { downUntil: number }).downUntil - T0}`);
      }
      if (o) o.p0CallTimes.push(t);
      if (c) c.p0CallTimes.push(t);
      const attempt = o ? o.p0Attempts++ : 0; // #0's latency is a function of (request, attempt), so a 1 ms timer clamp cannot change it
      const win = w.w429.find((x) => t >= x.from && t < x.to);
      if (win) {
        const ms = Math.min(60_000, Math.max(1_000, win.retryAfter === null ? 2_000 : Number(win.retryAfter) * 1000)); // = markRateLimited
        // r19 (lat429): #0's 429 takes 0-149 ms to arrive, so concurrent 429s land at different moments and a later one stretches #0's cooldown
        // (the cooldown starts when the failover reads the 429). r18 runs: instant, as before.
        // r20: a function of the moment #0 is asked (probes and keeper calls alike), so one moment's 429 lands at one time in both worlds
        const lat429 = lat429At(t);
        const record = (): Response => {
          const at = clk.t;
          p0Cool.push({ from: at, to: at + ms, callAt: t });
          p0Events.push({ callAt: t, at, ms, cls: "keeper", m, cools: true });
          if (o) {
            o.p0Saw429 = true;
            o.p0Own429.push({ at, ms });
          }
          if (c) c.p0Own429.push({ at, ms, callAt: t });
          trace?.(`t=${at - T0} #0 KEEPER ${m} r${tag} -> 429 (${win.retryAfter ?? "-"})${lat429 ? ` called at t=${t - T0}` : ""}`);
          return tooMany(win.retryAfter);
        };
        return lat429 === 0 ? record() : after(lat429, record, sig);
      }
      // r19 runs: the latency is a function of (request, how many of its #0 calls #0 answered), so a 429 that hits #0's probe in one world and
      // #0's keeper call in the other does not change the latency of #0's answer (r18 runs: unchanged, by attempt)
      const answered = o ? o.p0Calls : 0;
      if (o) {
        o.p0Calls++;
        if (o.p0Saw429) o.p0CallsAfter429++;
      }
      const u = hash01(w.seed, 0, tag, mid, opts.caller || opts.probe429 ? answered : attempt);
      const lat = u < 0.7 ? Math.floor(u * 170) : u < 0.95 ? 120 + Math.floor((u - 0.7) * 2_720) : 1_500 + Math.floor((u - 0.95) * 30_000);
      trace?.(`t=${t - T0} #0 KEEPER ${m} r${tag} -> 200 in ${lat}`);
      return after(lat, () => answer(m, body.params, tag, clk.t), sig);
    }
    // a fallback
    const mode = pickMode(hash01(w.seed, hi, Math.floor((t - T0) / WIN_MS), 77));
    const u = hash01(w.seed, hi, t - T0, tag, mid);
    if (probe) {
      if (t < T0 + WARM_MS) return answer(m, body.params, tag, t);
      switch (mode) {
        case "hang":
        case "hangHard":
          return after(Infinity, () => answer(m, body.params, tag, clk.t), sig); // a probe always carries the probe timeout's signal
        case "r429":
          return tooMany("1");
        case "r503":
          return new Response("unavailable", { status: 503 });
        case "reset":
          return after(Math.floor(u * 300), () => {
            throw new Error("ECONNRESET");
          }, sig);
        case "slow":
          return after(800 + Math.floor(u * 2_700), () => answer(m, body.params, tag, clk.t), sig);
        default:
          return after(Math.floor(u * 100), () => answer(m, body.params, tag, clk.t), sig);
      }
    }
    trace?.(`t=${t - T0} #${hi} KEEPER ${m} r${tag} mode ${mode}`);
    const cutWatch = (p: Promise<Response>) => {
      sig?.addEventListener("abort", () => o && o.fbCut++, { once: true });
      return p;
    };
    switch (mode) {
      case "hang":
        if (o) o.fbHeld++;
        return cutWatch(after(Infinity, () => answer(m, body.params, tag, clk.t), sig));
      case "hangHard":
        if (o) o.fbHeld++;
        return cutWatch(new Promise<Response>(() => undefined));
      case "r429":
        return after(Math.floor(u * 50), () => tooMany(String(1 + Math.floor(u * 5))), sig);
      case "r503":
        return after(Math.floor(u * 50), () => new Response("unavailable", { status: 503 }), sig);
      case "reset":
        return cutWatch(after(Math.floor(u * 300), () => {
          throw new Error("ECONNRESET");
        }, sig));
      case "jsonErr":
        if (m === "sendTransaction") return after(Math.floor(u * 100), () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Blockhash not found" } }), { status: 200 }), sig);
        return cutWatch(after(Math.floor(u * 100), () => answer(m, body.params, tag, clk.t), sig));
      case "slow":
        return cutWatch(after(800 + Math.floor(u * 2_700), () => answer(m, body.params, tag, clk.t), sig));
      default:
        return cutWatch(after(Math.floor(u * 200), () => answer(m, body.params, tag, clk.t), sig));
    }
  };
  clk.install();
  try {
    const f = new Impl({ cluster: "devnet", urls, base, log: (l) => (logs.push(`t=${clk.t - T0} ${l}`), trace?.(`t=${clk.t - T0} LOG ${l}`)), rateLimitJitterMs: 0 });
    const en = f as unknown as Eng;
    eng = en;
    for (const r of w.reqs) {
      setTimeout(() => {
        const t = clk.t;
        const e0 = en.eps[0];
        const o: ReqObs = {
          calls: [],
          i: r.i,
          kind: r.kind,
          at: t,
          doneAt: null,
          ok: false,
          outcome: "HELD",
          p0Attempts: 0,
          p0CallTimes: [],
          p0Own429: [],
          p0CoolEndAtIssue: t < e0.downUntil && e0.downUntil <= e0.rlUntil ? e0.downUntil : 0,
          pinnedAtDone: false,
          pinnedSeen: false,
          p0Calls: 0,
          activeAtIssue: en.active,
          p0CoolingAtIssue: t < e0.downUntil && e0.downUntil <= e0.rlUntil,
          pinnedToFallback: r.kind === "status" && en.pin !== null && t < en.pin.until && en.pin.idx !== 0,
          p0Saw429: false,
          p0CallsAfter429: 0,
          fbCut: 0,
          fbHeld: 0,
        };
        obs[r.i] = o;
        if (t > T0 + WARM_MS && en.floorSlot === null) firstBaselineVetsAfterWarm++;
        const params = r.kind === "status" ? [[`sig-${r.i}`]] : r.kind === "send" ? [`tx-${r.i}`, { encoding: "base64" }] : [`acct-${r.i}`];
        trace?.(`t=${t - T0} ISSUE r${r.i} ${r.kind} active=#${en.active}`);
        const init = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1000 + r.i, method: METHOD[r.kind], params }) };
        const fetchOnce = async (): Promise<Response> => {
          const e = en.eps[0];
          const c: CallObs = { at: clk.t, doneAt: null, status: null, p0CoolEndAtIssue: clk.t < e.downUntil && e.downUntil <= e.rlUntil ? e.downUntil : 0, p0CallTimes: [], p0Own429: [], pinnedSeen: false };
          o.calls.push(c);
          try {
            const res = await f.fetch(URLS[0], init);
            c.doneAt = clk.t;
            c.status = res.status;
            return res;
          } catch (err) {
            c.doneAt = clk.t;
            c.status = "ERR";
            throw err;
          }
        };
        // r19: web3.js Connection's own 429 loop (5 fetches, 500 ms doubling; a thrown fetch is not retried), on the same virtual clock
        const callerLoop = async (): Promise<Response> => {
          let waitTime = 500;
          for (let left = 5; ; ) {
            const res = await fetchOnce();
            if (res.status !== 429 || --left === 0) return res;
            trace?.(`t=${clk.t - T0} CALLER r${r.i} 429 -> retry in ${waitTime}`);
            await new Promise<void>((done) => setTimeout(done, waitTime));
            waitTime *= 2;
          }
        };
        (opts.caller === "web3" ? callerLoop() : fetchOnce()).then(
          async (res) => {
            o.doneAt = clk.t;
            o.pinnedAtDone = r.kind === "status" && en.pin !== null && clk.t < en.pin.until && en.pin.idx !== 0;
            const text = await res.text();
            let good = res.status === 200;
            try {
              const j = JSON.parse(text) as { result?: unknown; error?: unknown };
              good = good && j.error === undefined && j.result !== undefined;
            } catch {
              good = false;
            }
            o.ok = good;
            o.outcome = `HTTP${res.status}${good ? "" : ` ${text.slice(0, 60)}`}`;
            trace?.(`t=${clk.t - T0} DONE r${r.i} ${o.outcome} after ${o.doneAt - o.at}`);
            if (good && r.kind === "send" && w.fanout) void f.fanoutEndpoints(); // production: push-send fan-out after a send (fire and forget)
          },
          (e: unknown) => {
            o.doneAt = clk.t;
            o.pinnedAtDone = r.kind === "status" && en.pin !== null && clk.t < en.pin.until && en.pin.idx !== 0;
            o.outcome = `ERR ${(e as Error).message.slice(0, 60)}`;
            trace?.(`t=${clk.t - T0} DONE r${r.i} ${o.outcome}`);
          },
        );
      }, r.at - T0);
    }
    // a confirmation poll is pinned when the pin pointed to a fallback at any moment while it was open (the pin moves with every send)
    // r20 T5: every rise of #0's cooldown (engine state, read after each moment's work has run) is #0's own 429 at that moment (by the spec),
    // and goes no further than that 429 asked
    let lastDown = en.eps[0].downUntil;
    const sampleP0 = () => {
      const d = en.eps[0].downUntil;
      if (d > lastDown) {
        const now = clk.t;
        const own = p0Events.filter((e) => e.cools && e.at === now);
        const exp = own.length === 0 ? null : Math.max(...own.map((e) => e.at + e.ms));
        if (exp === null) attrib.push(`t=${now - T0} #0's cooldown rose to t=${d - T0} with no own 429 of #0 at that moment`);
        else if (d > exp) attrib.push(`t=${now - T0} #0's cooldown rose to t=${d - T0}, past the t=${exp - T0} its own 429 asked`);
      }
      lastDown = d;
    };
    const pinWatch = () => {
      sampleP0();
      if (en.pin === null || clk.t >= en.pin.until || en.pin.idx === 0) return;
      for (const o of obs) if (o !== undefined && o.kind === "status" && o.doneAt === null) o.pinnedSeen = true;
    };
    await clk.run(w.horizon, pinWatch);
  } finally {
    clk.uninstall();
  }
  return { obs, p0Cool, p0Events, p0VetCall, contact, attrib, keeperWhileCooling, firstBaselineVetsAfterWarm, logs };
}

function pickMode(u: number): FbMode {
  let acc = 0;
  for (const [m, p] of MODES) {
    acc += p;
    if (u < acc) return m;
  }
  return "ok";
}

export interface TStats {
  /** T1 (differential): requests compared / the lone #0 failed them / #0's cooldown differed at issue (phase shift after a rescue) / pinned polls */
  compared: number;
  loneFailed: number;
  phaseShifted: number;
  pinnedSkipped: number;
  maxLateMs: number;
  sooner: number;
  /** T2 (#0's own clock, failover world): moments #0 had to be asked by / done before that / #0 cooling again at that moment / long cooldown */
  t2Checks: number;
  t2DoneBefore: number;
  t2Recooled: number;
  t2LongCooldown: number;
  reach: { own429: number; found: number; activeFb: number; activeFbAfterCooldown: number; p0Retry: number; fbCut: number; fbHeld: number; sends: number; blockhash: number; status: number };
}
export interface TDiff {
  prop: "T1" | "T2";
  i: number;
  kind: Kind;
  lone: string;
  failover: string;
}
export const emptyStats = (): TStats => ({
  compared: 0,
  loneFailed: 0,
  phaseShifted: 0,
  pinnedSkipped: 0,
  maxLateMs: 0,
  sooner: 0,
  t2Checks: 0,
  t2DoneBefore: 0,
  t2Recooled: 0,
  t2LongCooldown: 0,
  reach: { own429: 0, found: 0, activeFb: 0, activeFbAfterCooldown: 0, p0Retry: 0, fbCut: 0, fbHeld: 0, sends: 0, blockhash: 0, status: 0 },
});
const WAIT_MAX_MS = 3_000; // RpcFailover default rateLimitWaitMaxMs: a lone #0 waits out a cooldown up to this long

/**
 * The D12 rule on one world. The first breach (in issue order) or null; stats are accumulated into `st`.
 *  T1  differential: a request the lone #0 completes successfully after L ms is completed successfully by the failover within L + TOL_MS.
 *      Compared when #0's own cooldown state at issue is the same in both worlds (a rescue can leave #0 with a different request stream, so its
 *      cooldown may start at a different moment: that request is then judged by T2 only, and counted as phaseShifted).
 *  T2  #0's own clock (failover world alone, no comparison): #0 is asked for the request no later than TOL_MS after the first moment its own state
 *      allows it, i.e. at issue when #0 is not cooling down, at the end of its cooldown when it is (and the cooldown is one a lone #0 waits out),
 *      and at the end of the cooldown its own 429 to this request gave; unless the request was already complete by then. Not applied where #0
 *      is cooling again at that moment (another request's 429: a lone #0 also fails there) or the cooldown is longer than a lone #0 waits.
 */
export async function checkT(w: TWorld, Impl: FailoverImpl = RpcFailover, st: TStats = emptyStats(), trace?: (l: string) => void): Promise<{ diff: TDiff | null; firstBaselineVetsAfterWarm: number }> {
  const lone = await runT(w, false, RpcFailover);
  const fo = await runT(w, true, Impl, trace);
  let diff: TDiff | null = null;
  const coolingAt = (x: number) => fo.p0Cool.some((c) => c.from <= x && x < c.to);
  for (const r of w.reqs) {
    const a = lone.obs[r.i];
    const b = fo.obs[r.i];
    if (b.p0Saw429) st.reach.own429++;
    if (b.p0CoolingAtIssue) st.reach.found++;
    if (b.activeAtIssue !== 0) {
      st.reach.activeFb++;
      if (!b.p0CoolingAtIssue) st.reach.activeFbAfterCooldown++;
    }
    if (b.p0CallsAfter429 > 0 || (b.p0CoolingAtIssue && b.p0Calls > 0)) st.reach.p0Retry++;
    st.reach.fbCut += b.fbCut;
    st.reach.fbHeld += b.fbHeld;
    const pinned = b.pinnedToFallback || b.pinnedAtDone || b.pinnedSeen;
    // ── T2 ──
    if (!pinned) {
      const moments: number[] = [];
      if (b.p0CoolEndAtIssue === 0) moments.push(b.at);
      else if (b.p0CoolEndAtIssue - b.at <= WAIT_MAX_MS) moments.push(b.p0CoolEndAtIssue);
      else st.t2LongCooldown++;
      // #0's own 429 on the request's first pass (its first #0 call, when it did not find #0 cooling): a lone #0 retries at its cooldown's end.
      // (A 429 on the retry itself ends the request for a lone #0: nothing more to wait for.)
      const rl = b.p0CoolEndAtIssue === 0 && b.p0Own429[0] !== undefined && b.p0Own429[0].at === b.p0CallTimes[0] ? b.p0Own429[0] : undefined;
      if (rl !== undefined) {
        if (rl.ms <= WAIT_MAX_MS) moments.push(rl.at + rl.ms);
        else st.t2LongCooldown++;
      }
      for (const m of moments) {
        st.t2Checks++;
        if (b.doneAt !== null && b.doneAt <= m + TOL_MS) {
          st.t2DoneBefore++;
          continue;
        }
        if (coolingAt(m)) {
          st.t2Recooled++;
          continue;
        }
        if (b.p0CallTimes.some((x) => x >= m && x <= m + TOL_MS)) continue;
        diff ??= {
          prop: "T2",
          i: r.i,
          kind: r.kind,
          lone: `(#0's own state: usable from t=${m - T0})`,
          failover: `issued t=${b.at - T0} (active #${b.activeAtIssue}${b.p0CoolEndAtIssue ? `, #0 cooling to t=${b.p0CoolEndAtIssue - T0}` : ""}${rl ? `, #0 answered 429 at t=${rl.at - T0} for ${rl.ms} ms` : ""}): #0 asked at [${b.p0CallTimes.map((x) => x - T0).join(",")}], ${b.outcome}${b.doneAt === null ? " (held past the horizon)" : ` at t=${b.doneAt - T0}`}`,
        };
      }
    }
    // ── T1 ──
    if (!a.ok || a.doneAt === null) {
      st.loneFailed++;
      continue;
    }
    if (pinned) {
      st.pinnedSkipped++;
      continue;
    }
    if (a.p0CoolEndAtIssue !== b.p0CoolEndAtIssue) {
      st.phaseShifted++;
      continue;
    }
    st.compared++;
    if (r.kind === "send") st.reach.sends++;
    if (r.kind === "blockhash") st.reach.blockhash++;
    if (r.kind === "status") st.reach.status++;
    const L = a.doneAt - a.at;
    const F = b.doneAt === null ? Infinity : b.doneAt - b.at;
    if (b.ok && F < L) st.sooner++;
    if (b.ok && F <= L + TOL_MS) {
      st.maxLateMs = Math.max(st.maxLateMs, F - L);
      continue;
    }
    diff ??= {
      prop: "T1",
      i: r.i,
      kind: r.kind,
      lone: `issued t=${a.at - T0}: ${a.outcome} after ${L} ms`,
      failover: `issued t=${b.at - T0} (active #${b.activeAtIssue}${b.p0CoolingAtIssue ? ", #0 cooling" : ""}${b.p0Saw429 ? ", #0 answered 429" : ""}): ${b.outcome}${b.doneAt === null ? ` (held past the horizon, ${w.horizon - b.at} ms)` : ` after ${F} ms`}`,
    };
  }
  return { diff, firstBaselineVetsAfterWarm: fo.firstBaselineVetsAfterWarm };
}
