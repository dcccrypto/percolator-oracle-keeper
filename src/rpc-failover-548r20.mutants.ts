import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FailoverImpl } from "./rpc-failover-548r18.timing.ts";
import { loadSourceFile } from "./rpc-failover-548r18.mutants.ts";
import { mutate, type Mutant } from "./rpc-failover-548r16.mutants.ts";

// 548r20: breaches that work by COOLING #0 or by asking #0 when a lone #0 is not asked (council keeper548-r19 #2 / #4: plants RK4 and AT3 survived
// the r19 property and every named test), the council's other r19 plants, and one mutant per r20 fix. The r19 property with the r20 checks
// (rpc-failover-548r19.timing.ts: T4 #0 contact discipline, T5 #0's cooldown is #0's own answer, judged phase-shifted requests, boot 429 worlds)
// must kill each with no witness seed, except the ones listed in R20_PROPERTY_BLIND, which named tests kill.
const PEER0 =
  '            const r = await this.rpc(o, "getSlot", undefined, true);\n            if (r.err === undefined && typeof r.result === "number") out.push({ ep: o, slot: r.result });\n            return;';
const BGV = "    void this.vet(ep).catch(() => undefined);\n  }";
export const R20_MUTANTS: Record<string, Mutant> = {
  // ── council r19 plants (risk seat: seats/risk/zz-risk-r19.mts; attacker seat: seats/attacker/zz-att-r19-plants.mts) ──
  "RK1-fallback-429-cools-idle-p0": {
    what: "a fallback's 429 cools an idle #0 (r18 RK1)",
    edits: [["    ep.rateLimitedCount++;\n", "    ep.rateLimitedCount++;\n    if (ep.idx !== 0 && t >= this.eps[0].downUntil) { this.eps[0].downUntil = t + wait; this.eps[0].rlUntil = t + wait; }\n"]],
  },
  "RK2-extra-p0-probe-in-p0-vet": {
    what: "an extra #0 probe in #0's vet when fallbacks exist (r18 RK2)",
    edits: [["      if (agreeing.length > 0) await this.measureSkew(ep, slot);", '      if (this.eps.length > 1) await this.rpc(ep, "getSlot");\n      if (agreeing.length > 0) await this.measureSkew(ep, slot);']],
  },
  "RK4-background-vet-re-vets-p0": {
    what: "the background vet of a stale fallback inside #0's retry window also re-vets #0 (a fallback-caused #0 probe; a 429 there cools #0)",
    edits: [[BGV, "    void this.vet(ep).catch(() => undefined);\n    void this.vet(this.eps[0]).catch(() => undefined);\n  }"]],
  },
  "RK5-fallback-429-stretches-p0-cooldown": {
    what: "a fallback's 429 stretches #0's existing cooldown",
    edits: [["    ep.rateLimitedCount++;\n", "    ep.rateLimitedCount++;\n    if (ep.idx !== 0 && t < this.eps[0].downUntil && this.eps[0].downUntil <= this.eps[0].rlUntil) { this.eps[0].downUntil = Math.max(this.eps[0].downUntil, t + wait); this.eps[0].rlUntil = Math.max(this.eps[0].rlUntil, t + wait); }\n"]],
  },
  "RK6-peer-probe-429-cools-p0": {
    what: "a fallback vet's peer probe of #0 that answers 429 cools #0",
    edits: [[PEER0, PEER0.replace("            return;", '            else if (r.status === 429) this.markRateLimited(o, null, "HTTP 429 peer probe");\n            return;')]],
  },
  "RK7-hand-back-stretches-p0-cooldown": {
    what: "after a hand-back #0 sits out 600 ms more when fallbacks exist",
    edits: [["if (p0Rl?.res && (isWrite || handBack)) return p0Rl.res;", "if (p0Rl?.res && (isWrite || handBack)) { if (handBack && this.eps.length > 1) { p0.downUntil = Math.max(p0.downUntil, this.now() + 600); p0.rlUntil = Math.max(p0.rlUntil, p0.downUntil); } return p0Rl.res; }"]],
  },
  "AT1-active-fallback-not-handed-back": {
    what: "the hand-back skips every fallback except the one active at the pass start (tried unbounded)",
    edits: [["if (handBack && ep.idx !== 0) continue;", "if (handBack && ep.idx !== 0 && ep.idx !== activeAtStart) continue;"]],
  },
  "AT2-active-fallback-window-vet-inline": {
    what: "inside #0's retry window the active fallback's stale vet is awaited inline",
    edits: [["          this.vetInBackground(ep);\n          continue;", "          if (ep.idx !== activeAtStart) { this.vetInBackground(ep); continue; }\n          if (!(await this.usable(ep))) continue;"]],
  },
  "AT3-window-vet-probes-p0": {
    what: "a fallback's background vet inside #0's retry window also reads #0 (one getSlot to #0 during its cooldown, like the :960 peer pick)",
    edits: [["    void this.vet(ep).catch(() => undefined);\n", '    void this.vet(ep).catch(() => undefined);\n    void this.rpc(this.eps[0], "getSlot");\n']],
  },
  // ── one per r20 fix (each is acf20a9's behaviour at that line) ──
  "R20a-boot-probe-429-unbounded": {
    what: "F1: #0's own probe 429 bounds the fallbacks only for a verified #0 (acf20a9 :1306): at boot they run unbounded",
    edits: [
      ["          if (own !== null) {", "          if (own !== null && p0.verified) {"],
      ["} else if (pass === 0 && p0Rl === null) p0Rl = {", "} else if (pass === 0 && p0Rl === null && p0.verified) p0Rl = {"],
    ],
  },
  "R20b-unverified-p0-not-first": {
    what: "F1: an unverified #0 that no evidence of its own demoted (boot, or only probe 429s) is not tried first while a fallback is active (acf20a9 :1233)",
    edits: [["(!p0Demoted || (pass > 0 && p0Rl !== null))", "(p0.verified || (pass > 0 && p0Rl !== null))"]],
  },
  "R20c-probe-429-ignores-retry-after": {
    what: "F3: a probe's 429 gets the fixed 2 s cooldown whatever its Retry-After asks (acf20a9)",
    edits: [["      this.markRateLimited(ep, retryMs, reason);", "      this.markRateLimited(ep, null, reason);"]],
  },
  "R20d-probe-429-not-handed-back": {
    what: "F3 class: #0's own probe 429 is not #0's 429 to the request: no 429 goes back (a lone #0 threw rpc-degraded), found-cooling handling only (acf20a9)",
    edits: [["          if (own !== null) {", "          if (own !== null && (false as boolean)) {"]],
  },
  "R20e-fallback-flow-reads-cooling-p0": {
    what: "F4: a fallback's flow reads #0 while #0 is cooling down (no gate in rpc(), the :960 peer pick takes a cooling #0) (acf20a9)",
    edits: [
      ["    if (peerRead && ep.idx === 0 && this.now() < ep.downUntil) return", "    if ((false as boolean) && peerRead && ep.idx === 0 && this.now() < ep.downUntil) return"],
      ["!o.refused && t >= o.downUntil && o.slot !== null && t - o.slotAt <= 60_000", "!o.refused && o.slot !== null && t - o.slotAt <= 60_000"],
    ],
  },
};
/** Reached too rarely by the property's worlds (a 70 s horizon: the chain-speed refresh is due once, at boot), killed by named tests instead. */
export const R20_PROPERTY_BLIND: Record<string, string> = {
  "R20e-fallback-flow-reads-cooling-p0": "548r20 F4 named test (rpc-failover-548r20.test.ts)",
  "RK2-extra-p0-probe-in-p0-vet": "548r20 guard RK2 (#0's probes take 150 ms there)",
  "RK6-peer-probe-429-cools-p0": "548r20 guard RK6 (a fallback's first baseline reads #0, which answers 429)",
};

const SRC = new URL("./rpc-failover.ts", import.meta.url);
export function r20MutantSource(name: string): string {
  const m = R20_MUTANTS[name];
  if (!m) throw new Error(`unknown mutant ${name}`);
  return mutate(readFileSync(SRC, "utf8"), m);
}
export async function loadR20Mutant(name: string): Promise<FailoverImpl> {
  const dir = mkdtempSync(join(tmpdir(), `k548r20-${name.slice(0, 5)}-`));
  const file = join(dir, "rpc-failover.ts");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(file, r20MutantSource(name));
  return loadSourceFile(file);
}
