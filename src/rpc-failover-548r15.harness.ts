import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// 548r15: D12 as a DIFFERENTIAL PROPERTY. The primary (#0) is judged only by its own evidence: for ANY fallback behaviour (honest, lagging,
// ahead, hanging up to probeTimeoutMs, 429, 5xx / network errors, JSON-RPC errors on send, lying slot / block time / blockhash) and ANY
// chain speed / phase, the keeper that has fallbacks must treat #0 exactly like a keeper that has none:
//   P1  every push the lone-#0 keeper lands, the failover keeper lands too (fallbacks only ADD attempts);
//   P2  the sequence of decisions about #0 (every log line about endpoint #0: DOWN, strike, RATE LIMITED, stale ...) is identical, step by step;
//   P3  #0's own state (health, strikes, backoff, cooldowns, blockhash state, own chain speed) is identical at the same absolute time after every step.
// Everything a host does is a pure function of (seed, host, step, method, ordinal): extra probes that only the failover keeper makes see
// the same fate as the same call would in the other world. Time is virtual; every step starts at an absolute time, so a hanging fallback
// can delay the rest of ITS step (that is what is being tested) but never moves later steps.
// Reproduce: D12_SEED=<seed> D12_CASES=1 pnpm exec node --import tsx/esm --test src/rpc-failover-548r15-d12.test.ts

const T0 = 1_000_000;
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
}
export interface World {
  seed: number;
  segs: Seg[];
  spacingMs: number;
  steps: number;
  p0: Host;
  fbs: Host[];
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
  return { seed, segs, spacingMs, steps, p0, fbs };
}

// ── simulated hosts and keeper ──────────────────────────────────────────────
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
  /** Keeper-clock time at which each of the step's four calls (read, fan-out, blockhash, send) began. */
  starts: number[];
  /** For each of the step's four calls: did a keeper request actually reach #0 (not just a probe)? */
  reached0: boolean[];
  /** The documented carve-out applies at this step's read: #0 is demoted (not verified, cooldown over) while a fallback is active, so the read goes
   *  to the fallback and #0 is re-probed at primaryRetryMs, not per request. #0's re-vet then happens at a different moment than for a lone #0. */
  carve: boolean;
}
const URLS = ["https://primary.example.com/", "https://fallback1.example.com/", "https://fallback2.example.com/"];
const OBS_OFFSET_FRAC = 0.85;

export async function runWorld(w: World, withFallbacks: boolean, trace?: (line: string) => void, schedule?: number[][]): Promise<StepObs[]> {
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
  const base: FetchLike = async (input, init) => {
    let res0: Response;
    try {
      res0 = await base0(input, init);
    } catch (e) {
      if (init?.signal === undefined && URLS.indexOf(String(input)) === 0) reachedNow = true;
      trace?.(`  step ${step} t=${clk.t - T0} host#${URLS.indexOf(String(input))} ${init?.signal === undefined ? "KEEPER" : "probe "} ${JSON.parse(String(init?.body)).method} -> THROW ${(e as Error).message.slice(0, 40)}`);
      throw e;
    }
    trace?.(`  step ${step} t=${clk.t - T0} host#${URLS.indexOf(String(input))} ${init?.signal === undefined ? "KEEPER" : "probe "} ${JSON.parse(String(init?.body)).method} -> ${res0.status}`);
    if (init?.signal === undefined) {
      // a keeper request (probes made by the failover itself carry an abort signal)
      const hi = URLS.indexOf(String(input));
      if (hi === 0) reachedNow = true;
      if (hi === 0 && res0.status === 429) p0Answered429.add(callId);
      if (hi > 0 && res0.status === 200 && p0Answered429.has(callId) && !/"error"/.test(await res0.clone().text())) rescuedThisStep = true;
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
      clk.t += h.hangMs;
      throw new Error("This operation was aborted");
    }
    if ((step >= h.quotaFrom && step < h.quotaTo) || u(3) < h.pQuota) return resp(429, JSON.stringify({ jsonrpc: "2.0", error: { code: -32429, message: "max usage reached" } }));
    if (u(4) < h.p5xx) return resp(503, "unavailable");
    const t = clk.t;
    const off = h.slotOffset;
    const curSlot = c.slotAt(t);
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
      return ok(c.timeOf((body.params?.[0] as number) - off, t) - h.ageExtraSec);
    }
    if (m === "getRecentPerformanceSamples") {
      return ok(Array.from({ length: 5 }, (_, i) => ({ slot: c.slotAt(t - i * 60_000), numSlots: c.slotAt(t - i * 60_000) - c.slotAt(t - (i + 1) * 60_000), numTransactions: 1, samplePeriodSecs: 60 })));
    }
    if (m === "getLatestBlockhash") {
      const s = curSlot + off;
      return ok({ context: { slot: s }, value: { blockhash: h.bhLie ? "bh:bogus" : `bh:${Math.min(s, curSlot)}`, lastValidBlockHeight: s + 150 } });
    }
    if (m === "sendTransaction") {
      if (u(9) < h.pSend5xx) return resp(503, "unavailable");
      if (u(8) < h.pSendJsonErr) return resp(200, JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Blockhash not found" } }));
      const bh = String((body.params as unknown[])?.[0] ?? "");
      const bs = /^bh:(\d+)$/.exec(bh);
      const valid = bs !== null && curSlot - Number(bs[1]) <= 150;
      return ok(`sig:${hi}:${valid ? 1 : 0}`);
    }
    return ok(`ok:${hi}`);
  };
  const logs: string[] = [];
  const f = new RpcFailover({ cluster: "devnet", urls, base, now: () => clk.t, log: (l) => logs.push(l), sleep: async (ms: number) => { clk.t += ms; }, rateLimitJitterMs: 0 });
  const post = async (method: string, params: unknown[] = []): Promise<unknown> => {
    callId++;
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
    rescuedThisStep = false;
    const S = T0 + step * w.spacingMs;
    clk.t = Math.max(clk.t, S);
    const logStart = logs.length;
    // `schedule` (the failover run's call start times) puts the lone keeper's calls at the SAME moments: a fallback's slowness delays the
    // keeper's later calls in the failover run, and the lone run must see #0 at those same moments, so that what is compared is what a
    // fallback does to the judgement of #0, not merely that time has passed.
    const starts: number[] = [];
    const at = (i: number) => {
      if (schedule) clk.t = Math.max(clk.t, schedule[step][i]);
      starts.push(clk.t);
    };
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
    at(1);
    await f.fanoutEndpoints().catch(() => undefined);
    reachedNow = false;
    at(2);
    const bh = (await post("getLatestBlockhash")) as { value?: { blockhash?: string } } | string;
    const bhs = typeof bh === "object" && bh?.value?.blockhash ? bh.value.blockhash : null;
    done();
    let landed = false;
    let via = "none";
    let sendRes = "none";
    // The driver is BLIND: it issues the same calls whatever the earlier ones returned (a send without a blockhash is dropped by every host),
    // so the stream of keeper requests is identical in both worlds and #0 differs only through what the failover under test does.
    {
      at(3);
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
    out.push({ landed, via, sendRes, events, state, overrun, rescued: rescuedThisStep, starts, reached0, carve });
  }
  return out;
}

export interface Diff { step: number; kind: "P1" | "P2" | "P3"; lone: string; failover: string }
export async function check(w: World): Promise<{ invalid: boolean; diff: Diff | null; compared: number; total: number; cut: string }> {
  const b = await runWorld(w, true);
  const a = await runWorld(w, false, undefined, b.map((x) => x.starts));
  if (a.some((x) => x.overrun) || b.some((x) => x.overrun)) return { invalid: true, diff: null, compared: 0, total: w.steps, cut: "overrun" };
  const firstRescue = b.findIndex((x) => x.rescued);
  // #0's decisions are a function of its own evidence: the comparison holds for as long as #0 is asked the same questions. A fallback that
  // serves a request #0 did not (it was cooling down / unverified, or its 429 was rescued) means #0 legitimately sees a different request
  // stream from there on, so P2 / P3 are compared up to the first step where a keeper request reached #0 in only one of the two worlds.
  const firstDivergence = a.findIndex((x, k) => x.reached0.join() !== b[k].reached0.join());
  const firstCarve = b.findIndex((x) => x.carve);
  const sameUpTo = Math.min(w.steps, firstRescue < 0 ? w.steps : firstRescue, firstDivergence < 0 ? w.steps : firstDivergence, firstCarve < 0 ? w.steps : firstCarve);
  const cut = sameUpTo >= w.steps ? "none" : sameUpTo === firstRescue ? "rescue" : sameUpTo === firstCarve ? "carve-out" : "other-routing";
  const ret = (diff: Diff | null) => ({ invalid: false, diff, compared: sameUpTo, total: w.steps, cut });
  // Documented carve-out: while #0 is demoted and a fallback is active, reads go to the fallback and #0 is re-probed at primaryRetryMs (not per
  // request), so #0's recovery check can come a fallback-delay later than for a lone #0, which can cost a push in the recovery window.
  // P1 is therefore checked up to the first such step.
  for (let k = 0; k < (firstCarve < 0 ? w.steps : firstCarve); k++) {
    if (a[k].landed && !b[k].landed) return ret({ step: k, kind: "P1", lone: `landed via ${a[k].via}`, failover: `not landed (via ${b[k].via})` });
    if (k >= sameUpTo) continue;
    if (a[k].events !== b[k].events) return ret({ step: k, kind: "P2", lone: a[k].events || "(none)", failover: b[k].events || "(none)" });
    if (a[k].state !== b[k].state) {
      const sa = JSON.parse(a[k].state) as Array<[string, unknown]>;
      const sb = JSON.parse(b[k].state) as Array<[string, unknown]>;
      const d = sa.map(([n, v], i) => [n, v, sb[i][1]] as const).filter(([, x, y]) => JSON.stringify(x) !== JSON.stringify(y));
      return ret({ step: k, kind: "P3", lone: d.map(([n, x]) => `${n}=${JSON.stringify(x)}`).join(" "), failover: d.map(([n, , y]) => `${n}=${JSON.stringify(y)}`).join(" ") });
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
    cands.push({ ...w, p0: { ...w.p0, noBlockTime: false, retryAfter: null } });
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
