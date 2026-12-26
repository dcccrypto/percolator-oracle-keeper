/**
 * saver/outsider.ts — says whether the savers do their work. It has nodes of its own, sends nothing, asks no saver, and judges by what the chain shows, with rules of its own (none from work.ts).
 * One Outsider listens to one node (lanes.ts); `verdict` puts together what they say.
 *
 *   0  one at least has read the whole chain of ours within the last minute, at a slot that grows, and nobody saw anything wrong
 *   2  somebody has to come now: nobody sees everything; or a pool is past its stop, somebody is broke or under his maintenance margin, or a mark stands far from a young price, for longer than a saver needs.
 *      What a stranger can do (pay something in, mark a seat, close a small one) does not start that time again
 *   1  one of the nodes shows nothing, prices are old, a key runs out of SOL, or somebody takes money out of a loss buffer (drains.ts)
 * One runs on each machine that has a saver (docs/lean-saver.md). Its file has the form of the keepers' health files, so the watch on the Mac reads it as one of them; that one also says when the file gets old.
 */
import type { PublicKey } from "@solana/web3.js";
import { isOpen, mkt, type Pfl } from "../rewrite/core.js";
import { STATUS, math, sideOfMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { lossBook, sideOver } from "../rewrite/vendor/companions/orders.js";
import { parseLauncherCfg } from "../rewrite/vendor/companions/launcher.js";
import { Drains } from "./drains.js";
import { Reader } from "./reader.js";
import type { Pool } from "./work.js";

/** longer than this without a change, in slots. (The machine: a saver serves a pool within 50, whatever its nodes do) */ export const TOLD = { stop: 60, broke: 60, under: 100, mark: 100, price: 150, /** past its stop at all */ long: 900, /** a market with positions of which nothing could be read */ unread: 240 } as const;
const EVERY_MS = 5_000, BLIND_MS = 60_000, /** the seats could not be listed, or a balance not be read, for so long */ LIST_MS = 120_000, SOL_MS = 600_000, usd = (x: bigint): string => `$${(Number(x) / 1e6).toFixed(0)}`;
export interface Verdict { code: 0 | 1 | 2; reasons: string[] }

export class Outsider extends Reader {
  /** what is wrong, how it looked, and since when it looks like that */ private readonly seen = new Map<string, { as: string | bigint; slot: number }>(); private readonly sol = new Map<string, { x: number; ms: number }>(); private oddMs: number | null = null; /** markets that the launcher counts while no account is shown */ private launched = 0n;
  constructor(o: Reader["o"] & { /** keys that have to be able to pay */ keys?: PublicKey[]; warnLamports?: number; critLamports?: number }) { super(o); this.keys = o.keys ?? []; this.warn = o.warnLamports ?? 5e8; this.crit = o.critLamports ?? 1e8; } private readonly keys: PublicKey[]; private readonly warn: number; private readonly crit: number;
  async run(stop: AbortSignal): Promise<void> { while (!stop.aborted) { await this.round().catch((e) => this.say("round", String(e))); await this.o.nodes.clock.sleep(EVERY_MS); } }
  /** when it last knew everything, at a slot that had grown; from then on it can not say that all is well */
  get sight(): number { return !this.moved || !this.stats.lists || this.launched ? -Infinity : Math.min(this.lookMs, this.slotMs, this.listMs + LIST_MS - BLIND_MS); }
  /** what is wrong with its sight; null: nothing */
  blind(): string | null { const x = this.sight, sec = (ms: number) => Math.round((this.now - ms) / 1_000); if (this.now - x <= BLIND_MS) return null; return this.launched ? `shows no account of the dex, but ${this.launched} market(s) were launched` : x === -Infinity ? "has not shown everything yet" : x === this.lookMs || x === this.slotMs ? `shows nothing newer for ${sec(x)} s` : `could not list the seats for ${sec(this.listMs)} s`; }
  async round(): Promise<void> { await this.see(() => 2); if (this.rows.size) this.launched = 0n; else await this.read(this.o.pins.launcherCfgs).then((a) => { this.launched = [...a.of.values()].reduce((n, x) => n + (x ? parseLauncherCfg(x.data).marketCount : 0n), 0n); }, () => undefined);
    for (const k of this.keys) await this.o.nodes.ask("getBalance", (c) => c.getBalance(k, "confirmed"), { ms: 4_000 }).then((x) => this.sol.set(k.toBase58(), { x, ms: this.now }), () => undefined); this.oddMs = [...this.pools.keys()].some((k) => this.hidden(k)) ? this.oddMs ?? this.now : null; }

  private readonly drains = new Drains(); private readonly beganMs = this.o.nodes.clock.now();
  /** For how many slots has this looked like that? A number has to get smaller by a hundredth than it ever was: what somebody adds and takes away again is no progress */
  private stands(id: string, as: string | bigint, now: Set<string>): number { now.add(id); const x = this.seen.get(id); if (x && (typeof as === "bigint" && typeof x.as === "bigint" ? as * 100n >= x.as * 99n : x.as === as)) return this.slot - x.slot; this.seen.set(id, { as, slot: this.slot }); return 0; }
  verdict(): Verdict {
    const bad: string[] = [], warn: string[] = [], now = new Set<string>();
    for (const k of this.live()) if (!this.foreign.has(k)) { const x = this.pools.get(k); if (!x || this.slot - x.slot > TOLD.unread) { const n = this.stands(`unread/${k}`, "", now); if (x || n >= TOLD.unread) bad.push(`${k} has positions and can not be read, for ${x ? this.slot - x.slot : n} slots`); } }
    if (this.oddMs !== null && this.now - this.oddMs > BLIND_MS) warn.push(`the seats that the nodes show do not add up on ${[...this.pools.keys()].filter((k) => this.hidden(k)).slice(0, 3).join(", ")}`);
    for (const { pool } of this.pools.values()) this.judge(pool, now, bad, warn);
    this.drains.look(new Map([...this.pools].map(([k, x]) => [k, x.pool])), new Map([...this.pools].map(([k, x]) => [k, x.pool.m])), this.rows.values(), new Set([...this.pools.values()].flatMap(({ pool }) => (pool.lp ? [pool.lp.key] : []))), this.now); warn.push(...this.drains.falling.values(), ...this.drains.unlocked.values());
    for (const k of this.keys.map((y) => y.toBase58())) if (this.now - (this.sol.get(k)?.ms ?? this.beganMs) > SOL_MS) warn.push(`the balance of ${k} could not be read for ten minutes`);
    for (const [k, { x }] of this.sol) if (x < this.crit) bad.push(`the key ${k} has only ${(x / 1e9).toFixed(3)} SOL`); else if (x < this.warn) warn.push(`the key ${k} has ${(x / 1e9).toFixed(3)} SOL left`);
    for (const k of this.seen.keys()) if (!now.has(k)) this.seen.delete(k); return { code: bad.length ? 2 : warn.length ? 1 : 0, reasons: [...bad, ...warn].slice(0, 12) };
  }
  private judge({ m, name, cfg, lp, seats, feed }: Pool, now: Set<string>, bad: string[], warn: string[]): void {
    const active = m.status === STATUS.ACTIVE; if (!active && m.status !== STATUS.WINDDOWN) return; const slot = BigInt(this.slot), leg = (p: Pfl) => p.legs.find((l) => mkt(l) === m.key && isOpen(l)), size = (p: Pfl) => { const l = leg(p); return l ? math.worth(sideOfMarket(m, l.side), l.rawBasis) * (l.side === 1 ? 1n : -1n) : 0n; }, late = (what: string, id: string, as: string | bigint, most: number, say: (n: number) => string) => { const n = this.stands(`${what}/${id}`, as, now); if (n >= most) bad.push(say(n)); };
    const gap = active && feed && m.markPrice > 0n ? Number(((feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 10_000n) / m.markPrice) : 0;
    if (gap >= 100) late("mark", m.key, String(m.lastOracleSlot), TOLD.mark, (n) => `the mark of ${name} stands ${(gap / 100).toFixed(1)} % from its price for ${n} slots`);
    if (active && !feed) { const n = this.stands(`price/${m.key}`, "", now); if (n >= TOLD.price) warn.push(`${name} has positions and no price that its relay takes, for ${n} slots`); }
    for (const { p } of seats) { const l = leg(p)!, side = sideOfMarket(m, l.side), money = p.capital + p.totalLockedMm + l.posPnl + unsettledPnl(m, l), mm = math.marginFor({ mark: m.markPrice, minMargin: m.minMm }, side, l.rawBasis, math.worth(side, l.rawBasis), m.mmBps); if (money >= mm || (money >= 0n && !active)) continue; const n = this.stands(`seat/${p.key}`, "", now); // (one time for both: who was under his margin before he was broke does not begin anew)
      if (money < 0n && n >= TOLD.broke) bad.push(`${p.key} on ${name} is broke and owes ${usd(-money)}, under his margin for ${n} slots`); else if (money >= 0n && n >= TOLD.under) bad.push(`${p.key} on ${name} is under his maintenance margin for ${n} slots`); }
    const own = lp ? leg(lp) : undefined; if (!lp || !active) return; const had = lp.capital + lp.totalLockedMm, gain = own ? own.posPnl + unsettledPnl(m, own) : 0n, x = { ...m, mark: m.markPrice, slot, equity: gain < 0n ? (had + gain > 0n ? had + gain : 0n) : had, owed: gain > 0n ? gain : 0n, position: size(lp) }, wins = seats.filter((s) => size(s.p) * x.position < 0n), money = x.equity + x.owed;
    // (a pool that holds less than half a percent of its money can lose next to nothing)
    if (wins.length && lossBook(cfg, x)?.closeWinners && (x.position < 0n ? -x.position : x.position) * m.markPrice * 200n > money * 1_000_000n) { const say = (n: number) => `the pool of ${name} (${usd(money)}) is past its stop, ${wins.length} win from it, and nothing has happened for ${n} slots`; late("stop", m.key, wins.reduce((n, s) => n + (size(s.p) < 0n ? -size(s.p) : size(s.p)) * (s.state === 2 ? 1n : 2n), 0n), TOLD.stop, say); late("long", m.key, "", TOLD.long, say); }
    const two = sideOver(cfg, x); if (two * m.markPrice * 20n > money * 1_000_000n && [1n, -1n].every((s) => seats.some((y) => size(y.p) * s > 0n))) late("two", m.key, two, TOLD.stop, (n) => `a side of ${name} is worth more than half of its pool for ${n} slots`);
  }
}
/** What those say together: the worst counts, of those who see */
export class Bench {
  private seenMs: number; constructor(private readonly l: () => readonly Outsider[], private readonly now: () => number) { this.seenMs = now(); }
  verdict(): Verdict {
    const all = this.l().map((x, i) => ({ name: `node ${i + 1}`, blind: x.blind(), v: x.verdict() })), see = all.filter((x) => !x.blind), off = all.filter((x) => x.blind).map((x) => `${x.name} ${x.blind}`); this.seenMs = Math.max(this.seenMs, ...this.l().map((x) => x.sight)); const dark = this.now() - this.seenMs;
    if (!see.length) return { code: dark > BLIND_MS ? 2 : 1, reasons: [`nobody has seen everything for ${Math.round(dark / 1_000)} s`, ...off] };
    const { name, v } = see.reduce((a, b) => (b.v.code > a.v.code ? b : a)); return { code: v.code || (off.length ? 1 : 0), reasons: [...v.reasons.map((x) => (all.length > 1 ? `${x} (${name})` : x)), ...off] };
  }
}
