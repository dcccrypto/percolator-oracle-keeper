import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { check, genFoundWorld, genWorld, type FailoverImpl } from "./rpc-failover-548r15.harness.ts";

// 548r16: planted D12 breaches ("mutants") of src/rpc-failover.ts. The differential property (rpc-failover-548r15.harness.ts) is the evidence that
// D12 holds; this file is the evidence that the property would NOTICE a breach. Each mutant is a list of [exact old text, new text] edits to the
// source (each old text must occur exactly once, so a mutant that no longer applies fails loudly instead of silently testing nothing).
// Sources: attacker MA-ME and risk P-* plants and convener K1 / X10 of council keeper548-r15, kept here as they were reported.
export interface Mutant {
  /** what the breach is */
  what: string;
  /** a world seed of the property in which this breach shows (tried first; the breach is still searched for over all the worlds when it is not there) */
  witness?: number;
  /** r17: the worlds this breach is looked for in: "found" = genFoundWorld (the worlds with a request that finds #0 cooling down), default genWorld */
  worlds?: "found";
  edits: Array<[string, string]>;
}
const FRESH = `      const fresh = await this.blockTimeFresh(ep, slot);
      if (fresh === "stale") return false;
      const t = this.now();
      const agreeing`;
export const MUTANTS: Record<string, Mutant> = {
  "MA-wait-stretched-by-fallback-time": {
    what: "#0's retry after its own 429 waits the full cooldown again after the time the fallbacks took",
    edits: [["return Math.max(0, p0Rl.until - t);", "return p0Rl.ms;"]],
  },
  "MB-fallback-slot-demotes-p0": {
    what: "#0 is demoted as lagging when a fallback is more than 4x maxSlotLag ahead of it",
    edits: [
      [
        "      const agreeing = this.recentOthers(ep).filter((o) => Math.abs(o - slot) <= this.cfg.maxSlotLag);\n",
        "      if (this.recentOthers(ep).some((o) => o - slot > 4 * this.cfg.maxSlotLag)) { this.markDown(ep, `lagging behind a fallback (MUT)`); return false; }\n      const agreeing = this.recentOthers(ep).filter((o) => Math.abs(o - slot) <= this.cfg.maxSlotLag);\n",
      ],
    ],
  },
  "MC-fallback-skew-switch-disables-p0-freshness": {
    what: "the clock-skew switch (set by a fallback's block time) also switches off #0's own block-age test",
    edits: [["if (this.blockTimeDisabled && ep.idx !== 0) return null;", "if (this.blockTimeDisabled) return null;"]],
  },
  "MD-active-stays-on-fallback": {
    what: "active never returns to #0 (no recovery switch, and a #0 that serves does not take it back)",
    edits: [
      ['if (ok) this.setActive(p, "primary recovered");', 'if (ok && false) this.setActive(p, "primary recovered");'],
      ["(rotated && ep.idx !== 0); // a round-robin", "(rotated && ep.idx !== 0) || (ep.idx === 0 && activeAtStart !== 0); // a round-robin"],
    ],
  },
  "ME-fallback-429-cooldown-stretches-p0-wait": {
    what: "a fallback's longer 429 cooldown stretches #0's own 429 wait",
    edits: [
      [
        "return Math.max(0, p0Rl.until - t);",
        "return Math.max(0, p0Rl.until - t, ...this.eps.filter((e) => e.idx !== 0 && t < e.downUntil && e.downUntil <= e.rlUntil).map((e) => e.downUntil - t));",
      ],
    ],
  },
  // r17 (council keeper548-r16, F3, attacker plant N1): the request that FINDS #0 cooling down waits for the longest cooldown of any endpoint.
  "N1-found-cooling-wait-stretched-by-fallback-cooldown": {
    worlds: "found",
    what: "a request that finds #0 cooling down from another request's 429 waits for a fallback's longer 429 cooldown too (#0's retry moves)",
    edits: [
      [
        "      p0Rl = { ms: this.eps[0].downUntil - t0, until: this.eps[0].downUntil, res: null };",
        "      { const u = Math.max(this.eps[0].downUntil, ...this.eps.filter((e) => e.idx !== 0 && t0 < e.downUntil && e.downUntil <= e.rlUntil).map((e) => e.downUntil)); p0Rl = { ms: u - t0, until: u, res: null }; }",
      ],
    ],
  },
  "X10-fallback-short-429-cooldown-cancels-p0-wait": {
    what: "a fallback's shorter 429 cooldown shortens #0's own 429 wait",
    edits: [
      [
        "return Math.max(0, p0Rl.until - t);",
        "{ const fb = this.eps.filter((e) => e.idx !== 0 && !e.refused && t < e.downUntil && e.downUntil <= e.rlUntil).map((e) => e.downUntil); return Math.max(0, Math.min(p0Rl.until, ...fb) - t); }",
      ],
    ],
  },
  "K1-no-primary-recovery-switch": {
    what: "a passing background vet of #0 does not make it the active endpoint again",
    edits: [['if (ok) this.setActive(p, "primary recovered");', 'if (ok && false) this.setActive(p, "primary recovered");']],
  },
  "P-carve-demoted-p0-locked-out-while-fallback-active": {
    what: "a demoted #0 is refused at re-vet while a fallback is active",
    edits: [[FRESH, FRESH.replace("      const t = this.now();", '      if (this.active !== 0 && !ep.verified) { this.markDown(ep, "planted: fallback active"); return false; }\n      const t = this.now();')]],
  },
  "P-carve-lag-demoted-p0-revet-against-fallback-floor": {
    witness: 20261388,
    what: "a demoted #0's re-vet is compared with the floor a fallback set, while a fallback is active",
    edits: [
      [
        FRESH,
        FRESH.replace(
          "      const t = this.now();",
          "      if (this.active !== 0 && !ep.verified && this.floorSlot !== null && this.floorSlot - slot > this.cfg.maxSlotLag) { this.markDown(ep, `lagging: slot ${slot} behind floor`); return false; }\n      const t = this.now();",
        ),
      ],
    ],
  },
  "P-skew-p0-block-age-corrected-by-measured-skew": {
    what: "#0's block age is corrected by the keeper clock skew that a fallback's block time can set",
    edits: [["return this.now() / 1000 - bt.result - (ep.idx === 0 ? 0 : this.skewSec);", "return this.now() / 1000 - bt.result - this.skewSec;"]],
  },
  "MS-p0-vet-asks-p0-for-its-block-time-again": {
    witness: 20263692,
    what: "when a fallback agrees with #0, #0's own vet asks #0 for the same block time a second time (clock-skew measurement): #0's vet, and its retry, take a hang longer",
    edits: [
      [
        "const bt = ep.idx === 0 && ep.lastBlockTime?.param === param ? ep.lastBlockTime.res : await this.rpc(ep, \"getBlockTime\", [param]);",
        "const bt = await this.rpc(ep, \"getBlockTime\", [param]);",
      ],
    ],
  },
  "P-late-every-third-write-skips-p0-after-the-first-switch": {
    what: "once the keeper has ever switched endpoints, every third write skips #0 (a late, intermittent lock-out that earlier rescues could hide in a running total)",
    edits: [
      [
        "      } else {\n        order = [this.eps[0], ...order.filter((e) => e.idx !== 0)];\n      }",
        "      } else {\n        order = this.switches > 0 && this.writeRR++ % 3 === 0 ? order.filter((e) => e.idx !== 0) : [this.eps[0], ...order.filter((e) => e.idx !== 0)];\n      }",
      ],
    ],
  },
  "P-rescue-p0-demoted-when-a-fallback-rescues-its-429": {
    what: "when a fallback serves after #0's 429, #0 is demoted with a long backoff",
    edits: [
      [
        "      ep.consecutiveFailures = 0;\n      if (isBlockhash && res.status === 200) {",
        "      if (ep.idx !== 0 && p0Rl !== null && p0Rl.res !== null) { const z = this.eps[0]; z.backoffExp = 6; z.downUntil = this.now() + 128_000; z.rlUntil = 0; z.verified = false; }\n      ep.consecutiveFailures = 0;\n      if (isBlockhash && res.status === 200) {",
      ],
    ],
  },
  "P-bh-p0-blockhash-judged-against-every-endpoints-slot": {
    what: "#0's blockhash is judged against the best slot of every endpoint, fallbacks included",
    edits: [["const best = this.bestKnownSlot(ep.idx === 0 ? ep : undefined);", "const best = this.bestKnownSlot(undefined);"]],
  },
};

export function mutate(src: string, m: Mutant): string {
  let out = src;
  for (const [a, b] of m.edits) {
    const n = out.split(a).length - 1;
    if (n !== 1) throw new Error(`mutant edit applies ${n} times (must be exactly 1): ${a.slice(0, 80)}`);
    out = out.replace(a, () => b);
  }
  return out;
}

/** Write the mutated source next to nothing else (it only imports node:crypto) and import it. */
export async function loadMutant(name: string, srcPath = new URL("./rpc-failover.ts", import.meta.url)): Promise<FailoverImpl> {
  const m = MUTANTS[name];
  if (!m) throw new Error(`unknown mutant ${name}`);
  const dir = mkdtempSync(join(tmpdir(), "k548r16-mut-"));
  const file = join(dir, "rpc-failover.ts");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(file, mutate(readFileSync(srcPath, "utf8"), m));
  return ((await import(pathToFileURL(file).href)) as { RpcFailover: FailoverImpl }).RpcFailover;
}

/** Run the property against a planted breach: how many of the worlds (from `base`, at most `n`) differ, stopping once `stopAt` do. */
export async function killCount(name: string, opts: { n: number; base: number; stopAt: number }): Promise<{ kills: number; seen: number; first: number; kinds: Record<string, number> }> {
  const Impl = await loadMutant(name);
  const m = MUTANTS[name];
  const out = { kills: 0, seen: 0, first: -1, kinds: {} as Record<string, number> };
  const tryWorld = async (seed: number) => {
    out.seen++;
    const r = await check((m.worlds === "found" ? genFoundWorld : genWorld)(seed), Impl);
    if (r.diff) {
      out.kills++;
      if (out.first < 0) out.first = seed;
      out.kinds[r.diff.kind] = (out.kinds[r.diff.kind] ?? 0) + 1;
    }
  };
  if (m.witness !== undefined) await tryWorld(m.witness);
  for (let i = 0; i < opts.n && out.kills < opts.stopAt; i++) if (opts.base + i !== m.witness) await tryWorld(opts.base + i);
  return out;
}
