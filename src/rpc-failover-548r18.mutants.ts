import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MUTANTS as R16_MUTANTS, mutate, type Mutant } from "./rpc-failover-548r16.mutants.ts";
import { checkT, emptyStats, genTWorld, type FailoverImpl, type TDiff } from "./rpc-failover-548r18.timing.ts";

// 548r18: planted timing breaches the D12 timing property (rpc-failover-548r18.timing.ts, T1 + T2 on real timer interleavings) must notice,
// with NO witness seed: each is looked for over consecutive worlds from the base seed. Sources:
//   council keeper548-r17b: mE, mA (attacker; the r17 found-cooling worlds killed them 0/1000 and 1/1000) and MR2 (risk; fired 0 times in 600
//   worlds), kept as reported (the text they edit is unchanged at this head);
//   r18: R18a puts back the routing rule of ebed1cd (only a failure streak brings #0 forward: r17b F5 and risk variants B/C), R18b is the
//   one-line F5 fix alone (pass > 0 only: an active fallback still stands in front of a usable #0 after its cooldown, variant B/C), R18c is the
//   unbounded confirmation poll of ebed1cd (a poll that is NOT pinned to a fallback still ran a fallback without #0's bound);
//   r15/r16 plants that move #0's retry (MA, ME, X10) and r17 N1, from rpc-failover-548r16.mutants.ts unchanged, as a cross-check.
export const T_MUTANTS: Record<string, Mutant> = {
  "mE-found-window-vets-a-fallback-inline": {
    what: "inside #0's found-cooling window a fallback that needs a vet is vetted inline (its slow probe is time #0's retry waits for)",
    // r19: the product now vets a stale fallback inline WITHIN the window (vetBefore, abandoned at #0's retry moment), so the r17b plant (an
    // unbounded inline vet in the found window) is planted on that line: same breach, and the line it used to edit is now behind that vet.
    edits: [["        if (!this.usableWithoutVet(ep)) await this.vetBefore(ep, retryAt);", "        if (!this.usableWithoutVet(ep)) { if (p0Rl!.res === null) await this.usable(ep); else await this.vetBefore(ep, retryAt); }"]],
  },
  "mA-found-cooling-fallback-request-not-cut": {
    what: "a request that found #0 cooling sends to a fallback without the bound at #0's cooldown end (plain base())",
    edits: [["      if (retryAt !== null) {\n        // The fallback's request, reply included", "      if (retryAt !== null && p0Rl!.res !== null) {\n        // The fallback's request, reply included"]],
  },
  "MR2-pause-after-the-cut": {
    what: "after a found-cooling request's fallback call is cut at #0's retry moment, it pauses 500 ms before retrying #0",
    edits: [["        if (r === null) continue; // #0's retry moment came first", "        if (r === null) { if (p0Rl!.res === null) await this.sleep(500); continue; } // #0's retry moment came first"]],
  },
  "R18a-ebed1cd-routing-rule": {
    what: "the ebed1cd routing rule: `active` orders every pass; only a failure streak puts a verified #0 first",
    edits: [["(p0.verified || (pass > 0 && p0Rl !== null))", "p0.verified && p0.consecutiveFailures > 0"]],
  },
  "R18b-only-the-pass1-one-liner": {
    what: "the one-line F5 fix alone: #0 first on the retry pass, but a fallback that took over during #0's cooldown stays first after it",
    edits: [["(p0.verified || (pass > 0 && p0Rl !== null))", "((p0.verified && p0.consecutiveFailures > 0) || (pass > 0 && p0Rl !== null))"]],
  },
  "R18c-unpinned-poll-unbounded": {
    what: "a confirmation poll that is not pinned to a fallback still uses a fallback without #0's bound (ebed1cd: every poll was excluded)",
    edits: [["!pinnedPoll && p0Rl !== null ? this.p0RetryAt(p0Rl) : null", "!isStatusPoll && p0Rl !== null ? this.p0RetryAt(p0Rl) : null"]],
  },
  MA: R16_MUTANTS["MA-wait-stretched-by-fallback-time"],
  ME: R16_MUTANTS["ME-fallback-429-cooldown-stretches-p0-wait"],
  X10: R16_MUTANTS["X10-fallback-short-429-cooldown-cancels-p0-wait"],
  N1: R16_MUTANTS["N1-found-cooling-wait-stretched-by-fallback-cooldown"],
};

const SRC = new URL("./rpc-failover.ts", import.meta.url);
async function importSource(text: string, tag: string): Promise<FailoverImpl> {
  const dir = mkdtempSync(join(tmpdir(), `k548r18-${tag}-`));
  const file = join(dir, "rpc-failover.ts");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(file, text);
  return ((await import(pathToFileURL(file).href)) as { RpcFailover: FailoverImpl }).RpcFailover;
}
export async function loadTMutant(name: string): Promise<FailoverImpl> {
  const m = T_MUTANTS[name];
  if (!m) throw new Error(`unknown mutant ${name}`);
  return importSource(mutate(readFileSync(SRC, "utf8"), m), name.slice(0, 12));
}
/** Any other source of src/rpc-failover.ts (e.g. an older commit's), for fail-first runs. */
export async function loadSourceFile(path: string): Promise<FailoverImpl> {
  return importSource(readFileSync(path, "utf8"), "src");
}

/** How many of the worlds base..base+n-1 break the property under `Impl` (no witness; stops once `stopAt` do). */
export async function tKillCount(Impl: FailoverImpl, opts: { n: number; base: number; stopAt?: number }): Promise<{ kills: number; seen: number; first: number; firstDiff: TDiff | null; kinds: Record<string, number> }> {
  const out = { kills: 0, seen: 0, first: -1, firstDiff: null as TDiff | null, kinds: {} as Record<string, number> };
  for (let i = 0; i < opts.n && out.kills < (opts.stopAt ?? Infinity); i++) {
    out.seen++;
    const r = await checkT(genTWorld(opts.base + i), Impl, emptyStats());
    if (r.diff) {
      out.kills++;
      if (out.first < 0) {
        out.first = opts.base + i;
        out.firstDiff = r.diff;
      }
      const k = `${r.diff.prop}:${r.diff.kind}`;
      out.kinds[k] = (out.kinds[k] ?? 0) + 1;
    }
  }
  return out;
}
