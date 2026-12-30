/**
 * Every way in which the slot that a provider names can move, for three providers at once, without prices: who counts, second by second (`halt.test.ts`). A price needs two who count.
 * The chain stands from second 0 for `stop` s, then it goes on, `leap` higher or `back` lower.
 */
import { Node } from "../nodes.ts";
import { rng } from "./world.ts";

export const X = 400_000_000;
export interface Chain { stop: number; ms: number; leap?: number; back?: number }
/** what a provider names at a second; null: it does not answer */
export type Says = (s: number) => number | null;
/** the newest slot of the chain at second s */
export const at = (c: Chain): ((s: number) => number) => (s) => (s < 0 ? X + Math.floor((s * 1_000) / c.ms) : s < c.stop ? X : X + (c.leap ?? 0) - (c.back ?? 0) + Math.floor(((s - c.stop) * 1_000) / c.ms));
/** a node that is started again: no answer for `gone` s from `from` on, then `behind` slots before the newest and nearer by `rate` a second */
export const again = (says: Says, from: number, gone: number, behind: number, rate = 4): Says => (s) => { const x = s < from || s >= from + gone ? says(s) : null; return x === null || s < from ? x : x - Math.max(0, behind - Math.floor((s - from - gone) * rate)); };
/** it stands at what it named at `from`, for `long` s, and is there again after having climbed the rest, `rate` a second */
export const stuck = (says: Says, from: number, long: number, rate = 4): Says => (s) => { const x = says(s), was = says(from); return s < from || x === null || was === null ? x : Math.min(x, was + Math.max(0, Math.floor((s - from - long) * rate))); };
/** so many slots behind (or ahead, when negative) from `from` to `to` */
export const behind = (says: Says, n: number, from: number, to: number): Says => (s) => { const x = says(s); return x === null || s < from || s >= to ? x : x - n; };
/** the chain stands, but not for this one */
export const goesOn = (c: Chain, more = 0): Says => { const real = at(c); return (s) => (s < 0 ? real(s) : Math.max(real(s), X + more + Math.floor((s * 1_000) / c.ms))); };

export interface Run { from?: number; to: number; /** asked once in so many seconds */ ask?: [number, number, number]; /** ours is started again at that second, with its disk or without */ start?: number; empty?: boolean }
/** for each second who counts: bit 1, 2 and 4 */
export function who(says: [Says, Says, Says], r: Run): Map<number, number> {
  let t = 0; const T = 1.8e12, ask = r.ask ?? [2, 3, 2], from = r.from ?? -400, next = [from, from + 0.5, from + 1], got = new Map<number, number>();
  const make = (): Node[] => { const l: Node[] = [0, 1, 2].map((i) => new Node(`node ${i + 1}`, { now: () => T + t * 1_000 } as never, { url: "https://x/" }, () => l.filter((_, k) => k !== i))); return l; };
  let nodes = make(); const hear = (n: Node, slot: number) => (n as unknown as { hear(slot: number): number }).hear(slot);
  for (let s = from; s <= r.to; s += 0.5) {
    t = s; if (s === r.start) { const kept = JSON.parse(JSON.stringify(nodes.map((n) => n.memory))) as unknown[]; nodes = make(); if (!r.empty) nodes.forEach((n, i) => n.recall(kept[i])); }
    nodes.forEach((n, i) => { if (s < next[i]!) return; next[i] = s + ask[i]!; const x = says[i]!(s); if (x !== null) hear(n, x); });
    if (Number.isInteger(s)) got.set(s, nodes.reduce((a, n, i) => a + (n.goes ? 1 << i : 0), 0));
  }
  return got;
}
export const two = (mask: number): boolean => mask === 3 || mask >= 5;

/**
 * Drawn: a stop of 80 s to two hours. One is wrong, or none; of the honest ones any may have been started again, away or stuck, before the stop or in it, and be done long before its end, just before it or after it, having been behind by a leap before; ours starts again, its disk kept or empty; in some the honest ones are silent for up to 40 s now and then (then it may take until its 130th second to be noticed).
 * Left out is what no rule can tell: somebody climbs slots that are new to him, or our disk is empty, and nobody honest is there who has stood at the newest all the time (and that we saw it for half a minute, when we knew nothing); or our disk is empty and the chain goes back besides, so that he names less himself.
 */
export function drawnWays(seed: number): { bad: string[]; what: string } {
  const r = rng(90_000 + seed), pick = <T,>(x: T[]) => x[Math.floor(r() * x.length)]!, c: Chain = { stop: pick([80, 100, 180, 600, 1_800, 2_700, 3_600, 7_200]), ms: pick([220, 400, 600]), leap: pick([0, 0, 1, 21, 200, 1_500]), back: pick([0, 0, 0, 0, 100, 1_000]) }, real = at(c), on = c.stop;
  const liar = pick([-1, -1, 0, 1, 2]), lie = pick(["goes on", "far ahead", "old", "one number", "flips"]), turn = pick([14, 40, 130]), empty = r() < 0.2, start = r() < 0.4 || empty ? Math.floor(-20 + r() * (on + 40)) : undefined, what: string[] = [], lates: number[] = [];
  const says = [0, 1, 2].map((i): Says => (i !== liar ? real : lie === "goes on" ? goesOn(c) : lie === "far ahead" ? goesOn(c, 100_000) : lie === "old" ? (s) => (s < 0 ? real(s) : goesOn(c)(s)! - 1_450) : lie === "flips" ? (s) => (s < 0 || ((s % turn) + turn) % turn < turn / 2 ? goesOn(c)(s) : X) : (s) => (s < 0 ? real(s) : X + 50_000_000))) as [Says, Says, Says];
  const fresh = empty || r() < 0.5, honest = [0, 1, 2].filter((i) => i !== liar), stays = fresh ? pick(honest) : -1;
  for (const i of [0, 1, 2]) {
    if (i === liar || i === stays || r() < 0.3) continue; const done = pick([5, 20, 38, 300, -20, -100]), rate = pick([4, 10]), n = pick([40, 200, 1_450, 5_000]), end = on - done, up = end - n / rate, leapt = r() < 0.4, how = pick(["again", "again", "away before", "stuck before"]);
    if (!fresh && (how !== "again" || up < 15)) continue; // (it would climb slots that are new to it)
    if (leapt) says[i] = behind(says[i]!, 60, -350, -250); lates.push(-done);
    if (how === "again" && up > 15) { const from = Math.floor(10 + r() * (up - 10)); says[i] = again(says[i]!, from, up - from, n, rate); what.push(`${i + 1} started again at ${from}, ${n} back, ${rate} a second, done ${done} before the end${leapt ? ", behind by 60 before" : ""}`); }
    else if (how === "stuck before") { const gap = 200_000 / c.ms, long = Math.max(0, 200 + end - gap / 10); says[i] = stuck(says[i]!, -200, long, 10); what.push(`${i + 1} stuck from -200 for ${long.toFixed(0)}, 10 a second`); lates.push(long - 200 + gap / 5 - on); }
    else { says[i] = again(says[i]!, -200, Math.max(1, 200 + up), n, rate); what.push(`${i + 1} away from -200 for ${Math.max(1, 200 + up).toFixed(0)}, ${n} back, ${rate} a second${leapt ? ", behind by 60 before" : ""}`); if (up < -199) lates.push(-199 + n / rate - on); }
  }
  if (empty && what.length) c.back = 0; const silent = !empty && r() < 0.5; if (silent) what.push("honest ones silent for up to 40 s now and then"); if (silent) for (const i of honest) { if (i === stays) continue; const every = 200 + Math.floor(r() * 200), long = Math.floor(5 + r() * 35), own = says[i]!; says[i] = (s) => (((s % every) + every) % every < long ? null : own(s)); }
  const late = Math.max(0, ...lates) + ((c.back ?? 0) * c.ms) / 1_000, got = who(says, { to: on + late + (silent ? 400 : 200), ask: [pick([1, 2, 3]), pick([2, 3]), pick([2, 3, 15])], ...(start !== undefined ? { start, empty } : {}) }), bad: string[] = [];
  for (const [s, m] of got) if (s >= (silent ? 130 : 80) && s < on + (empty && start! > on - 40 ? Math.min(55, start! + 60 - on) : 55) && two(m)) { bad.push(`two count at ${s - on} s from the end`); break; }
  // (one that is asked every 15 s and is silent for 40 s has no word for a minute after: with silences two count for a part of the time after, not at each second of it)
  const after = [...got].filter(([s]) => s >= on + late + (silent ? 85 : 190)), well = after.filter(([, m]) => two(m)).length; if (silent ? well < 60 : well < after.length) bad.push(`two count for ${well} of ${after.length} s long after it`);
  return { bad, what: `stop ${on} s, slots ${c.ms} ms, leap ${c.leap}, back ${c.back}; wrong ${liar + 1} ${liar < 0 ? "" : lie + (lie === "flips" ? ` every ${turn} s` : "")}; ${what.join("; ") || "all as they were"}; ours ${start === undefined ? "runs on" : `starts at ${start}${empty ? ", disk empty" : ""}`}` };
}
