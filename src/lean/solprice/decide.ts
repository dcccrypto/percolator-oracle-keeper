/**
 * SOL in USD out of what independent sources say, or nothing. Pure. README.md beside this file says why.
 *
 * A source is a MAKER (the number is made of it) or a WITNESS (it is only asked whether the number is right). Sources that may stand on one root are one GROUP, and a group has one voice.
 * The number is the middle one of the fresh makers. It counts only when at least `need` groups, two makers and more than half of all fresh sources say the same to within `maxSpreadBps`.
 * So as long as fewer than `need` groups lie at once, whatever else is late or away, a price that comes out lies within `maxSpreadBps` of what an honest source says now.
 */
export interface Word { px: number; /** ms: from when it is, by the source's own time */ at: number }
export interface Voice extends Word { id: string; group: string; maker: boolean }
export interface Rule { need: number; maxSpreadBps: number; maxAgeSec: number }
export type No = "few_makers" | "few_agree" | "most_differ";
export interface Yes { px: number; /** the oldest of the makers that agree */ at: number; low: number; high: number; agree: string[] }
export type Verdict = Yes | { no: No; agree: string[] };

/** a time ahead of ours by more than this is no time: theirs or ours is wrong */
export const AHEAD_MS = 2_000;
export const fresh = (w: Word, rule: Pick<Rule, "maxAgeSec">, now: number): boolean => Number.isFinite(w.px) && w.px > 0 && w.at <= now + AHEAD_MS && now - w.at <= rule.maxAgeSec * 1_000;
export const partBps = (a: number, b: number): number => (Math.abs(a - b) / b) * 10_000;

export function decide(all: readonly Voice[], rule: Rule, now: number): Verdict {
  const heard = all.filter((v) => fresh(v, rule, now)), px = heard.filter((v) => v.maker).map((v) => v.px).sort((a, b) => a - b), n = px.length;
  if (n < 2) return { no: "few_makers", agree: [] };
  const lo = px[Math.floor((n - 1) / 2)]!, hi = px[Math.ceil((n - 1) / 2)]!, mid = (lo + hi) / 2, near = heard.filter((v) => partBps(v.px, mid) <= rule.maxSpreadBps), made = near.filter((v) => v.maker), agree = near.map((v) => v.id);
  // of two in the middle one may lie: no farther from the other than the limit, so the price is off by half of it at most
  if (partBps(hi, lo) > rule.maxSpreadBps || made.length < 2 || new Set(near.map((v) => v.group)).size < rule.need) return { no: "few_agree", agree };
  if (near.length * 2 <= heard.length) return { no: "most_differ", agree };
  return { px: mid, at: Math.min(...made.map((v) => v.at)), low: Math.min(mid, ...made.map((v) => v.px)), high: Math.max(mid, ...made.map((v) => v.px)), agree };
}
