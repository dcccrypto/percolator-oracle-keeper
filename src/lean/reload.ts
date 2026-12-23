/**
 * Hot reload of the served market set. The service's discovery rewrites relay.json / rc.json (atomically: tmp + rename) when users create or lose markets;
 * the keeper re-reads them every few seconds and applies the difference in place. A restart would cost the 20-40 s of cranks that the short
 * devnet price window cannot spare. A file that does not parse (or a config the keeper refuses) is logged and ignored: the running set stays.
 */
import * as fs from "node:fs";

export interface ReloadOpts<C> {
  files: string[];
  /** parse the current files into a config (throws on anything wrong) */
  load: () => C;
  /** apply it to the running keeper; returns a one-line summary */
  apply: (cfg: C) => string;
  intervalMs: number;
  log: (l: string) => void;
  /** called with the file text signature at start, so the first poll does not "reload" the set the keeper started with */
  initial?: string;
}

export const filesSignature = (files: string[]): string => files.map((f) => { try { return fs.readFileSync(f, "utf8"); } catch { return "<unreadable>"; } }).join("\u0000");

/** Poll the files; on a change call load + apply. Returns `{ stop, poll }` (poll = one check, for tests). */
export function watchMarketFiles<C>(o: ReloadOpts<C>): { stop: () => void; poll: () => boolean } {
  let last = o.initial ?? filesSignature(o.files);
  const poll = (): boolean => {
    const sig = filesSignature(o.files);
    if (sig === last) return false;
    if (sig.includes("<unreadable>")) { o.log(`WARNING reload: a market file is unreadable; keeping the running set`); return false; }
    try { const cfg = o.load(); const line = o.apply(cfg); last = sig; o.log(`reloaded the market set without a restart: ${line}`); return true; }
    catch (e) { last = sig; o.log(`WARNING reload refused (${String((e as Error)?.message ?? e).slice(0, 200)}); keeping the running set`); return false; }
  };
  const t = o.intervalMs > 0 ? setInterval(poll, o.intervalMs) : undefined;
  t?.unref?.();
  return { stop: () => { if (t) clearInterval(t); }, poll };
}

type UserIds = { program: { toBase58(): string }; pushfeed: { toBase58(): string }; set: { toBase58(): string } } | null;
const idsOf = (u?: UserIds) => (u ? [u.program, u.pushfeed, u.set].map((k) => k.toBase58()).join() : "");
/** Why `next` cannot be applied to a keeper running with `cur` without a restart (null = it can). Only the SET of markets may change in place. */
export function reloadRefusal(cur: { user?: UserIds; percolator: { toBase58(): string }; dex: { toBase58(): string }; relay: { program: { toBase58(): string } } | null; rc: { program: { toBase58(): string } } | null; coreRules?: string },
  next: { user?: UserIds; percolator: { toBase58(): string }; dex: { toBase58(): string }; relay: { program: { toBase58(): string } } | null; rc: { program: { toBase58(): string } } | null; coreRules?: string }): string | null {
  if (idsOf(cur.user) !== idsOf(next.user)) return "the user market pins changed: a restart is needed";
  if (next.coreRules !== cur.coreRules) return "coreRules changed: a restart is needed";
  if (!!next.relay !== !!cur.relay || !!next.rc !== !!cur.rc || next.relay?.program.toBase58() !== cur.relay?.program.toBase58() || next.rc?.program.toBase58() !== cur.rc?.program.toBase58()) return "the relay / rc program changed: a restart is needed";
  if (next.percolator.toBase58() !== cur.percolator.toBase58() || next.dex.toBase58() !== cur.dex.toBase58()) return "the Core program or the dex changed: a restart is needed";
  return null;
}
