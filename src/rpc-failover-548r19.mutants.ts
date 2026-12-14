import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { genTWorld, type FailoverImpl } from "./rpc-failover-548r18.timing.ts";
import { loadSourceFile } from "./rpc-failover-548r18.mutants.ts";
import { mutate, type Mutant } from "./rpc-failover-548r16.mutants.ts";
import { checkT19, emptyT19, type T19Diff } from "./rpc-failover-548r19.timing.ts";

// 548r19: planted breaches of the hand-back rule (src/rpc-failover.ts, "D12 (r19)") that the r19 property (rpc-failover-548r19.timing.ts: T1 with
// the web3.js caller loop in both worlds, T2, T3) must notice with NO witness seed (consecutive worlds from the base seed). R19b is the fix the
// r18 council proposed, taken literally: bound the fallbacks at #0's NEW cooldown end on the retry pass and hand #0's 429 back at the cut.
export const R19_MUTANTS: Record<string, Mutant> = {
  "R19b-council-literal-bound-then-hand-back": {
    what: "retry pass: after #0's 429 the fallbacks run bounded at #0's new cooldown end, and #0's 429 goes back at the cut (the caller's retry then starts at the cut)",
    edits: [
      ["if (!pinnedPoll && (pass > 0 || this.p0RetryAt(p0Rl) === null)) handBack = true;", "if (!pinnedPoll && pass === 0 && this.p0RetryAt(p0Rl) === null) handBack = true;"],
      ["const retryAt = pass === 0 && ep.idx !== 0 && !pinnedPoll", "const retryAt = (pass === 0 || (p0Rl !== null && p0Rl.until > this.now())) && ep.idx !== 0 && !pinnedPoll"],
      ["(isWrite || handBack)) return p0Rl.res;", "(isWrite || handBack || pass > 0)) return p0Rl.res;"],
    ],
  },
  "R19c-long-first-429-not-handed-back": {
    what: "#0's first-pass 429 longer than rateLimitWaitMaxMs: the fallbacks run unbounded (3829f61)",
    // r20: anchored on the keeper-429 line (the same condition now also appears on the probe-429 line)
    edits: [["if (!pinnedPoll && (pass > 0 || this.p0RetryAt(p0Rl) === null)) handBack = true;", "if (!pinnedPoll && pass > 0) handBack = true;"]],
  },
  "R19d-found-cooling-again-not-handed-back": {
    what: "the retry pass finds #0 cooling again with #0's own 429 in hand: the fallbacks run unbounded (3829f61)",
    edits: [["let handBack = pass > 0 && !pinnedPoll", "let handBack = false && pass > 0 && !pinnedPoll"]],
  },
  "R19e-probe-429-first-pass-ignored": {
    what: "#0's own vet probe answers 429 at #0's turn on the first pass: the fallbacks run unbounded (3829f61)",
    // r20: the line moved (#0's own probe 429 is now handled as #0's 429 to the request); same breach: no bound on the first pass
    edits: [
      ["          if (own !== null) {", "          if (own !== null && pass > 0) {"],
      ["} else if (pass === 0 && p0Rl === null) p0Rl = {", "} else if (own === null && pass === 0 && p0Rl === null) p0Rl = {"],
    ],
  },
  "R19f-probe-429-retry-pass-not-handed-back": {
    what: "#0's own vet probe answers 429 on the retry pass with #0's 429 in hand: the fallbacks run unbounded (3829f61)",
    // r20: the line moved (#0's own probe 429 is now handed back as #0's 429 to the request); same breach
    edits: [["            if (pass > 0 || this.p0RetryAt(p0Rl) === null) handBack = true;", "            if (pass === 0 && this.p0RetryAt(p0Rl) === null) handBack = true;"]],
  },
  "R19g-reads-not-handed-back": {
    what: "a read handed back returns the last reply / throws instead of #0's own 429 (3829f61: only writes returned it)",
    edits: [["(isWrite || handBack)) return p0Rl.res;", "isWrite) return p0Rl.res;"]],
  },
  "R19h-hand-back-still-waits": {
    what: "a first-pass hand-back still runs the one-retry wait (for a fallback's short cooldown) before returning",
    edits: [["if (pass === 0 && !handBack) {", "if (pass === 0) {"]],
  },
  "R19i-p0-after-a-cut-asked-on-the-same-pass": {
    what: "#0 placed after a fallback that was cut at #0's retry moment is asked on the same (first) pass, so its 429 there is waited out once more",
    edits: [["this.now() >= p0Rl.until) break;", "this.now() >= p0Rl.until && (false as boolean)) break;"]],
  },
  "R19k-window-vet-waited-for": {
    what: "inside #0's retry window the request waits for a stale fallback's vet and then uses the fallback (its slow probe is time #0's retry waits for)",
    edits: [["          this.vetInBackground(ep);\n          continue;", "          if (!(await this.usable(ep))) continue;"]],
  },
  "R19l-no-background-vet": {
    what: "inside #0's retry window a stale fallback is skipped without starting its vet (liveness: in a 429 storm on #0 it is never vetted, so it never rescues)",
    edits: [["          this.vetInBackground(ep);\n          continue;", "          continue;"]],
  },
  "R19j-hand-back-20ms-late": {
    what: "a hand-back returns #0's 429 20 ms late",
    edits: [["if (p0Rl?.res && (isWrite || handBack)) return p0Rl.res;", "if (p0Rl?.res && (isWrite || handBack)) { if (handBack) await this.sleep(20); return p0Rl.res; }"]],
  },
};

const SRC = new URL("./rpc-failover.ts", import.meta.url);
export async function loadR19Mutant(name: string): Promise<FailoverImpl> {
  const m = R19_MUTANTS[name];
  if (!m) throw new Error(`unknown mutant ${name}`);
  const dir = mkdtempSync(join(tmpdir(), `k548r19-${name.slice(0, 5)}-`));
  const file = join(dir, "rpc-failover.ts");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(file, mutate(readFileSync(SRC, "utf8"), m));
  return loadSourceFile(file);
}

/** How many of the worlds base..base+n-1 break the r19 property under `Impl` (no witness; stops once `stopAt` do). */
export async function t19KillCount(Impl: FailoverImpl, opts: { n: number; base: number; stopAt?: number }): Promise<{ kills: number; seen: number; first: number; firstDiff: T19Diff | null; kinds: Record<string, number> }> {
  const out = { kills: 0, seen: 0, first: -1, firstDiff: null as T19Diff | null, kinds: {} as Record<string, number> };
  for (let i = 0; i < opts.n && out.kills < (opts.stopAt ?? Infinity); i++) {
    out.seen++;
    const r = await checkT19(genTWorld(opts.base + i), Impl, emptyT19());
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
