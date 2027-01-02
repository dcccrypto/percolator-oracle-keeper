/** Asks every source in a loop of its own and says what `decide` makes of it: the `prices` of the robot (../pushfeed/pusher.ts). It keeps nothing but the newest word of each. */
import type { Env } from "../price/nodes.ts";
import { onward } from "../price/settings.ts";
import type { SourceRecord } from "../pushfeed/pusher-types.ts";
import { AHEAD_MS, decide, fresh, partBps, type Rule, type Verdict, type Voice, type Word } from "./decide.ts";
import type { Heard } from "./orders.ts";
import { Away, byBlock, SOURCES, Unsure, type Source, type SourceId } from "./sources.ts";

/** how long ago the machine's clock went back since this was asked last, ms; 0: it did not, or by no more than `mostMs`. `passed` is a time that no one can set */
export function setBack(wall: () => number = Date.now, passed: () => number = () => performance.now(), mostMs = 500): () => number {
  let w = wall(), p = passed(); return () => { const t = wall(), q = passed(), back = Math.round(q - p - (t - w)); w = t; p = q; return back > mostMs ? back : 0; };
}
/**
 * The clocks that the robot's poster takes (../pushfeed/pusher.ts), as the devnet robot has them: it waits by one that never goes back (`onward`), so its heartbeat and its retries go on after a clock that was fast is put right.
 * The prices keep the machine's clock, so their times are moved over to the other one: a price is as old as it was.
 */
export function robotClock<V extends { mean(market: string): { at: number } | undefined; last(market: string): undefined; sources(market: string): SourceRecord[]; health(): string }>(view: V, wall: () => number = Date.now, passed: () => number = () => performance.now()) {
  const now = onward(wall, passed), mean = (market: string) => { const x = view.mean(market); return x && { ...x, at: x.at + (now() - wall()) }; };
  return { now, wall, prices: { mean: mean as V["mean"], last: (m: string) => view.last(m), sources: (m: string) => view.sources(m), health: () => view.health() } };
}

/** a source that is away, late or apart for so long is told */
export const TELL_MS = 60_000;
/** ms: so long after its own time a host's best word of a minute comes at most (`slow`) */
export const LATEST_MS = 650;
interface State { source: Source; maker: boolean; word?: Word; /** when `word` was asked for when it was heard for the first time: a word that is said again is no new one */ asked: number; /** its time minus ours at the answer, for a minute (`slow`) */ off: { t: number; ms: number }[]; /** the time of the newest word that it ever gave */ newest: number; ok: number; failed: number; code: number; /** since when it has not agreed */ offSince: number; told: boolean }

export class SolPrices {
  private of: Map<SourceId, State>; private on = true; private lastNo = "";
  constructor(private env: Pick<Env, "now" | "sleep" | "log">, private market: string, private rule: Rule, sources: { source: Source; maker: boolean }[], /** for the orders (../../lean-sol-orders.ts): other times between two questions, and who hears of every answer */ private o: { everyMs?: Partial<Record<SourceId, number>>; onAnswer?: () => void; /** who says how good our clock is, where too few sources write a time (clock.ts) */ slow?: () => number | undefined } = {}) {
    this.of = new Map(sources.map((s) => [s.source.id, { ...s, asked: -Infinity, off: [], newest: -Infinity, ok: 0, failed: 0, code: 0, offSince: env.now(), told: false }]));
  }
  start(): void {
    for (const [id, s] of this.of) void (async () => { while (this.on) { const t = this.env.now(); await this.ask(s); await this.env.sleep(Math.max(200, (this.o.everyMs?.[id] ?? SOURCES[id].everyMs) - Math.max(0, this.env.now() - t))); } })(); // (a clock that was set back says less than nothing has passed)
  }
  stop(): void { this.on = false; }
  async ask(s: State): Promise<void> {
    const asked = this.env.now(); try { const w = await s.source.read(); s.ok++; s.code = 0; const t = this.env.now(); s.off = [...s.off.filter((x) => t - x.t < 60_000), { t, ms: w.at - t }];
      if (s.newest > t + AHEAD_MS) { s.newest = -Infinity; s.word = undefined; } // (our clock was set back)
      if (w.at <= t + AHEAD_MS && w.at >= s.newest) { const old = s.word !== undefined && w.at === s.newest && !((w.block ?? 0) > (s.word.block ?? 0)); if (!(old && (w.block ?? 0) < (s.word!.block ?? 0))) { if (!old) s.asked = asked; s.word = w; s.newest = w.at; } } } catch (e) {
      s.failed++; s.code = e instanceof Away ? e.code : 2; if (e instanceof Unsure) s.word = undefined; // (one that is only not reached keeps its word until that is old)
      if (s.newest > this.env.now() + AHEAD_MS) { s.newest = -Infinity; s.word = undefined; } // (our clock was set back: its word is not kept until that time comes again)
    }
    this.look(); this.o.onAnswer?.();
  }
  /** one round of all, for a run of one beat and for the tests */
  async round(): Promise<void> { await Promise.all([...this.of.values()].map((s) => this.ask(s))); }
  voices(): Voice[] { return [...this.of].flatMap(([id, s]) => (s.word ? [{ ...s.word, id, group: SOURCES[id].group, maker: s.maker }] : [])); }
  /** the same with what `priceFor` needs (orders.ts) */
  heard(): Heard[] { return this.voices().map((v) => ({ ...v, asked: this.of.get(v.id as SourceId)!.asked })); }
  /**
   * ms: how far this machine's clock may be behind the true time. Nobody can say a word before he has made it, so a word whose time is ahead of our clock at the answer shows it. The best word of the last minute came 0.1 to 0.65 s after its own
   * time (30 Dec 2026, eight minutes, three exchanges), so the clock is behind by that best one and 0.65 s, if that best one is no older than it was measured to be (ORDERS.md). The second best host counts: one with a wrong clock changes nothing. The pools and Jupiter write no time of their own.
   * undefined: fewer than two such hosts have been heard for 20 s, or lately
   */
  slow(): number | undefined {
    if (this.o.slow) return this.o.slow(); const t = this.env.now(), best = [...this.of].flatMap(([id, s]) => { const l = byBlock(id) ? [] : s.off.filter((x) => t - x.t < 60_000); return l.length >= 5 && t - l[0]!.t >= 20_000 && t - l.at(-1)!.t < 10_000 ? [Math.max(...l.map((x) => x.ms))] : []; }).sort((a, b) => b - a);
    return best.length < 2 ? undefined : Math.max(0, best[1]! + LATEST_MS);
  }
  verdict(): Verdict { return decide(this.voices(), this.rule, this.env.now()); }
  private look(): void {
    const v = this.verdict(), t = this.env.now(), no = "no" in v ? v.no : ""; if (no !== this.lastNo) { this.lastNo = no; this.env.log(no ? `no price: ${no}, agree=${v.agree.join("+") || "nobody"}` : `price again, agree=${v.agree.join("+")}`); }
    for (const [id, s] of this.of) { const good = v.agree.includes(id); if (good) { if (s.told) this.env.log(`source ${id} is back`); s.offSince = t; s.told = false; } else if (!no && !s.told && t - s.offSince > TELL_MS) { s.told = true; this.env.log(`ALERT source ${id} ${s.word && fresh(s.word, this.rule, t) ? `is ${Math.round(partBps(s.word.px, (v as { px: number }).px))} bp away from the others` : `has said nothing for ${Math.round((t - s.offSince) / 1_000)} s, code ${s.code}`}`); } }
  }

  mean(market: string): { px: number; at: number; low: number; high: number } | undefined { const v = market === this.market ? this.verdict() : { no: "" }; return "px" in v ? { px: v.px, at: v.at, low: v.low, high: v.high } : undefined; }
  /** what one of them says alone is never posted, not as the first price either */
  last(): undefined { return undefined; }
  sources(): SourceRecord[] { const v = this.verdict(), t = this.env.now(); return this.voices().map((x) => ({ kind: x.maker ? "maker" : "witness", id: x.id, price: x.px, time: Math.floor(x.at / 1_000), state: fresh(x, this.rule, t) ? "fresh" : "old", used: x.maker && v.agree.includes(x.id) })); }
  health(): string {
    const v = this.verdict(), t = this.env.now();
    return JSON.stringify({ ...("no" in v ? { price: null, no: v.no } : { price: v.px, ageMs: t - v.at }), agree: v.agree, sources: Object.fromEntries([...this.of].map(([id, s]) => [id, { maker: s.maker, ok: s.ok, failed: s.failed, code: s.code, px: s.word?.px ?? null, ageMs: s.word ? t - s.word.at : null }])), markets: {} });
  }
}
