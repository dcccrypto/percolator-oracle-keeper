/** Health-file bookkeeping of the long-running Pyth pusher (src/lean-pyth-pusher.ts), pure so it can be tested. */
export interface PusherStats {
  startedAt: string; dry?: boolean; pushes: number; fails: number; consecutiveFails: number; lastOkAt: string; lastError: string;
  feedErrors: Record<string, string>; ageSec: Record<string, number>; lastPosted: string[];
}
export interface CycleOk { ageSec: Record<string, number>; posted: string[]; feedErrors: Record<string, string> }

/** a cycle completed: replace ages, posted and per-feed errors */
export function recordOk(s: PusherStats, r: CycleOk, nowIso: string, mask: (x: string) => string): void {
  s.pushes++; s.consecutiveFails = 0; s.lastOkAt = nowIso; s.ageSec = r.ageSec; s.lastPosted = r.posted; s.lastError = "";
  s.feedErrors = Object.fromEntries(Object.entries(r.feedErrors).map(([k, v]) => [k, mask(v)]));
}

/** a cycle threw: ages are UNKNOWN (never a stale number that looks fresh), no feed counts as posted, every feed shows the failure */
export function recordFail(s: PusherStats, names: string[], msg: string): void {
  s.fails++; s.consecutiveFails++; s.lastError = msg.slice(0, 300);
  s.lastPosted = []; s.ageSec = {};
  s.feedErrors = Object.fromEntries(names.map((n) => [n, `cycle failed: ${s.lastError}`.slice(0, 160)]));
}
