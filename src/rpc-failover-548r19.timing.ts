import { RpcFailover } from "./rpc-failover.ts";
import { runT, T0, TOL_MS, type CallObs, type FailoverImpl, type Kind, type RunOut, type TWorld } from "./rpc-failover-548r18.timing.ts";

// 548r19: the r18 D12 timing property (rpc-failover-548r18.timing.ts) with the keeper's real caller in BOTH worlds: web3.js Connection retries a
// 429 itself (5 fetches, 500 ms doubling, node_modules/@solana/web3.js/lib/index.cjs.js:5243-5265; src/cross-cluster.ts:426 does not disable it),
// so a request a lone #0 serves only on the caller's retry (council keeper548-r18 finding 1: #0's 429 on its own retry) is compared too. Half the
// worlds also give #0's own probes a 429 inside #0's 429 windows (r18 ASSUMED they never do), and #0's 429s arrive after 0-149 ms (so a concurrent
// request's later 429 can stretch #0's cooldown past the moment another request retries #0).
//
//   T1  differential: a keeper request (all its fetches) the lone #0 completes successfully after L ms, the failover completes successfully within
//       L + TOL_MS. Compared when #0's transient-429 cooldowns over the lone request's lifetime are the same in both worlds (a rescue changes which
//       requests reach #0 inside a 429 window, so #0's own cooldowns can differ: such a request is judged by T2/T3 only and counted phaseShifted).
//   T2  #0's own clock, per fetch (r18 T2, now for every fetch of the caller loop): #0 is asked no later than TOL_MS after the first moment its own
//       state allows (at issue when #0 is not cooling; at the end of the cooldown found at issue when a lone #0 waits it out; at the end of the
//       cooldown of #0's own first-pass 429 when a lone #0 waits it out), unless the fetch was complete by then or #0 is cooling again then.
//   T3  #0's own clock, per fetch (new): at each moment a lone #0 hands #0's own 429 back to the caller, the fetch returns within TOL_MS (unless it
//       was complete before): #0's 429 on the retry pass; #0's first-pass 429 with a cooldown a lone #0 does not wait out; and the retry moment of
//       a first-pass 429 at which #0 is cooling again (another request's 429 or a probe's).
// Not compared: confirmation polls the failover pinned to a fallback (F4), as in r18.

export interface T19Stats {
  requests: number;
  calls: number;
  callerRetries: number; // fetches after a 429 (the caller loop's retries), failover world
  loneServedOnRetry: number; // compared requests the lone #0 served only on a caller retry
  compared: number;
  loneFailed: number;
  phaseShifted: number;
  pinnedSkipped: number;
  maxLateMs: number;
  sooner: number;
  t2Checks: number;
  t2DoneBefore: number;
  t2Recooled: number;
  t3Checks: number;
  t3Retry429: number;
  t3Long429: number;
  t3Recooled: number;
  probe429Worlds: number;
}
export const emptyT19 = (): T19Stats => ({
  requests: 0,
  calls: 0,
  callerRetries: 0,
  loneServedOnRetry: 0,
  compared: 0,
  loneFailed: 0,
  phaseShifted: 0,
  pinnedSkipped: 0,
  maxLateMs: 0,
  sooner: 0,
  t2Checks: 0,
  t2DoneBefore: 0,
  t2Recooled: 0,
  t3Checks: 0,
  t3Retry429: 0,
  t3Long429: 0,
  t3Recooled: 0,
  probe429Worlds: 0,
});
export interface T19Diff {
  prop: "T1" | "T2" | "T3";
  i: number;
  kind: Kind;
  lone: string;
  failover: string;
}
const WAIT_MAX_MS = 3_000; // RpcFailover default rateLimitWaitMaxMs

/** #0's transient-429 cooling as merged intervals clipped to [from, to] (what #0's own state was over that time). */
function coolingOver(cool: RunOut["p0Cool"], from: number, to: number): string {
  const xs = cool.filter((c) => c.to > from && c.from < to).map((c) => [Math.max(c.from, from), Math.min(c.to, to)] as [number, number]);
  xs.sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const x of xs) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
    else out.push([x[0], x[1]]);
  }
  return out.map((x) => `${x[0] - T0}-${x[1] - T0}`).join(",");
}

export const probe429World = (seed: number): boolean => seed % 2 === 1;

export async function checkT19(
  w: TWorld,
  Impl: FailoverImpl = RpcFailover,
  st: T19Stats = emptyT19(),
  trace?: (l: string) => void,
): Promise<{ diff: T19Diff | null }> {
  const opts = { caller: "web3" as const, probe429: probe429World(w.seed), lat429: true };
  if (opts.probe429) st.probe429Worlds++;
  const lone = await runT(w, false, RpcFailover, undefined, opts);
  const fo = await runT(w, true, Impl, trace, opts);
  let diff: T19Diff | null = null;
  const coolingAt = (x: number) => fo.p0Cool.some((c) => c.from <= x && x < c.to);
  const desc = (c: CallObs) => `fetch at t=${c.at - T0}${c.p0CoolEndAtIssue ? ` (#0 cooling to t=${c.p0CoolEndAtIssue - T0})` : ""}: #0 asked at [${c.p0CallTimes.map((x) => x - T0).join(",")}], #0 429 at [${c.p0Own429.map((x) => `${x.at - T0}/${x.ms}`).join(",")}], ${c.status ?? "HELD"}${c.doneAt === null ? "" : ` at t=${c.doneAt - T0}`}`;
  for (const r of w.reqs) {
    st.requests++;
    const a = lone.obs[r.i];
    const b = fo.obs[r.i];
    st.calls += b.calls.length;
    st.callerRetries += Math.max(0, b.calls.length - 1);
    const pinned = b.pinnedToFallback || b.pinnedAtDone || b.pinnedSeen;
    if (!pinned) {
      for (const c of b.calls) {
        if (c.pinnedSeen) continue;
        const done = (m: number) => c.doneAt !== null && c.doneAt <= m + TOL_MS;
        // ── T2: #0 asked when its own state allows ──
        const moments: number[] = [];
        if (c.p0CoolEndAtIssue === 0) moments.push(c.at);
        else if (c.p0CoolEndAtIssue - c.at <= WAIT_MAX_MS) moments.push(c.p0CoolEndAtIssue);
        // #0's own 429 on the fetch's first pass: its first #0 call, made at issue (#0's probes answer in 0 ms here), when #0 was not cooling then
        const first =
          c.p0CoolEndAtIssue === 0 && c.p0Own429[0] !== undefined && c.p0Own429[0].callAt === c.p0CallTimes[0] && c.p0CallTimes[0] <= c.at + TOL_MS ? c.p0Own429[0] : undefined;
        // the cooldown that 429 leaves #0 in: from #0's own record (markRateLimited keeps the later end, so a concurrent request's 429 that
        // arrived just before can stretch it; RpcFailover takes p0Rl from #0's state the same way)
        const firstMs = first === undefined ? 0 : Math.max(first.ms, ...fo.p0Cool.filter((x) => x.from <= first.at && x.to > first.at).map((x) => x.to - first.at));
        if (first !== undefined && firstMs <= WAIT_MAX_MS) moments.push(first.at + firstMs);
        for (const m of moments) {
          st.t2Checks++;
          if (done(m)) {
            st.t2DoneBefore++;
            continue;
          }
          if (coolingAt(m)) {
            st.t2Recooled++;
            continue;
          }
          if (c.p0CallTimes.some((x) => x >= m && x <= m + TOL_MS)) continue;
          diff ??= { prop: "T2", i: r.i, kind: r.kind, lone: `(#0's own state: usable from t=${m - T0})`, failover: desc(c) };
        }
        // ── T3: #0's own 429 goes back to the caller when a lone #0 hands it back ──
        const handBacks: Array<[number, "retry" | "long" | "recooled"]> = [];
        for (const x of c.p0Own429) {
          if (x === first) {
            const end = x.at + firstMs;
            if (firstMs > WAIT_MAX_MS) handBacks.push([x.at, "long"]);
            else if (coolingAt(end) && !c.p0CallTimes.some((t) => t >= end && t <= end + TOL_MS)) handBacks.push([end, "recooled"]);
          } else if (c.p0CoolEndAtIssue === 0 || c.p0CoolEndAtIssue - c.at <= WAIT_MAX_MS) {
            handBacks.push([x.at, "retry"]); // #0's 429 on the retry pass (after #0's own first-pass 429 or the found cooldown)
          }
        }
        for (const [m, why] of handBacks) {
          st.t3Checks++;
          if (why === "retry") st.t3Retry429++;
          else if (why === "long") st.t3Long429++;
          else st.t3Recooled++;
          if (done(m)) continue;
          diff ??= { prop: "T3", i: r.i, kind: r.kind, lone: `(a lone #0 hands #0's own 429 back at t=${m - T0}: ${why})`, failover: desc(c) };
        }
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
    if (coolingOver(lone.p0Cool, a.at, a.doneAt + TOL_MS) !== coolingOver(fo.p0Cool, b.at, a.doneAt + TOL_MS)) {
      st.phaseShifted++;
      continue;
    }
    st.compared++;
    if (a.calls.length > 1) st.loneServedOnRetry++;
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
      lone: `issued t=${a.at - T0}: ${a.outcome} after ${L} ms in ${a.calls.length} fetch(es)`,
      failover: `${b.outcome}${b.doneAt === null ? " (held past the horizon)" : ` after ${F} ms`}; fetches: ${b.calls.map(desc).join(" | ")}`,
    };
  }
  return { diff };
}
