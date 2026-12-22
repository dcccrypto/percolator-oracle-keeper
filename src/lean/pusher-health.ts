/** Health-file bookkeeping of the long-running Pyth pusher (src/lean-pyth-pusher.ts), pure so it can be tested. */
export interface PusherStats {
  startedAt: string; dry?: boolean; pushes: number; fails: number; consecutiveFails: number; lastOkAt: string; lastError: string;
  feedErrors: Record<string, string>; ageSec: Record<string, number>; lastPosted: string[];
}
export interface CycleOk { ageSec: Record<string, number>; posted: string[]; feedErrors: Record<string, string> }

/** a cycle completed: replace ages, posted and per-feed errors */
export function recordOk(s: PusherStats, r: CycleOk, nowIso: string, mask: (x: string) => string): { lastGoodAge: Record<string, number> } {
  s.pushes++; s.consecutiveFails = 0; s.lastOkAt = nowIso; s.ageSec = r.ageSec; s.lastPosted = r.posted; s.lastError = "";
  s.feedErrors = Object.fromEntries(Object.entries(r.feedErrors).map(([k, v]) => [k, mask(v)]));
  return { lastGoodAge: { ...r.ageSec } };
}

/** a cycle threw: a health file must never look fresher than the chain. Ages grow by the time since the last good cycle, every feed shows the failure. */
export function recordFail(s: PusherStats, names: string[], lastGoodAge: Record<string, number>, nowMs: number, msg: string): void {
  s.fails++; s.consecutiveFails++; s.lastError = msg.slice(0, 300);
  s.lastPosted = [];
  if (s.lastOkAt) { const el = Math.max(0, Math.round((nowMs - Date.parse(s.lastOkAt)) / 1000)); s.ageSec = Object.fromEntries(Object.entries(lastGoodAge).map(([k, v]) => [k, v + el])); }
  s.feedErrors = Object.fromEntries(names.map((n) => [n, `cycle failed: ${s.lastError}`.slice(0, 160)]));
}
