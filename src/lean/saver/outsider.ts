/**
 * saver/outsider.ts — says whether the savers do their work. It has nodes of its own, sends nothing, asks no saver, and judges by what the chain shows, with rules of its own (none from work.ts).
 *
 *   2  somebody has to come now: a pool is past its stop, somebody is broke or under his maintenance margin, or a mark stands far from a young price, and nothing has changed about it for longer than a saver needs
 *   1  it can not see everything, prices are old, a key runs out of SOL, or somebody takes money out of a loss buffer (drains.ts)
 * One runs on each machine that has a saver (docs/lean-saver.md). Its file has the form of the keepers' health files, so the watch on the Mac reads it as one of them; that one also says when the file gets old.
 */
import type { PublicKey } from "@solana/web3.js";
import { isOpen, mkt, type Pfl } from "../rewrite/core.js";
import { STATUS, math, sideOfMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { lossBook, sideOver } from "../rewrite/vendor/companions/orders.js";
import { Drains } from "./drains.js";
import { Reader } from "./reader.js";
import type { Pool } from "./work.js";

/** longer than this without a change, in slots. (The machine: a saver serves a pool within 50, whatever its nodes do) */ export const TOLD = { stop: 60, broke: 60, under: 100, mark: 100, price: 150 } as const;
const EVERY_MS = 5_000, BLIND_MS = 60_000, usd = (x: bigint): string => `$${(Number(x) / 1e6).toFixed(0)}`;
export interface Verdict { code: 0 | 1 | 2; reasons: string[] }

export class Outsider extends Reader {
  /** what is wrong, how it looked, and since when it looks like that */ private readonly seen = new Map<string, { as: string; slot: number }>(); private readonly sol = new Map<string, number>(); private startMs = this.now; private oddMs: number | null = null;
  constructor(o: Reader["o"] & { /** keys that have to be able to pay */ keys?: PublicKey[]; warnLamports?: number; critLamports?: number }) { super(o); this.keys = o.keys ?? []; this.warn = o.warnLamports ?? 5e8; this.crit = o.critLamports ?? 1e8; } private readonly keys: PublicKey[]; private readonly warn: number; private readonly crit: number;
  async run(stop: AbortSignal): Promise<void> { while (!stop.aborted) { await this.round().catch((e) => this.say("round", String(e))); await this.o.nodes.clock.sleep(EVERY_MS); } }
  async round(): Promise<void> { await this.see(() => 2); for (const k of this.keys) await this.o.nodes.ask("getBalance", (c) => c.getBalance(k, "confirmed"), { ms: 4_000 }).then((x) => this.sol.set(k.toBase58(), x), () => undefined); this.oddMs = [...this.pools.keys()].some((k) => this.hidden(k)) ? this.oddMs ?? this.now : null; }

  private readonly drains = new Drains();
  /** for how many slots this has looked like that */
  private stands(id: string, as: string, now: Set<string>): number { now.add(id); const x = this.seen.get(id); if (x && x.as === as) return this.slot - x.slot; this.seen.set(id, { as, slot: this.slot }); return 0; }
  verdict(): Verdict {
    const bad: string[] = [], warn: string[] = [], now = new Set<string>(), blind = this.now - (this.lookMs || this.startMs);
    if (blind > BLIND_MS) bad.push(`nothing could be read for ${Math.round(blind / 1_000)} s`); if (this.oddMs !== null && this.now - this.oddMs > BLIND_MS) warn.push(`the seats that the nodes show do not add up on ${[...this.pools.keys()].filter((k) => this.hidden(k)).slice(0, 3).join(", ")}`);
    for (const { pool } of this.pools.values()) this.judge(pool, now, bad, warn);
    this.drains.look(new Map([...this.pools].map(([k, x]) => [k, x.pool])), new Map([...this.pools].map(([k, x]) => [k, x.pool.m])), this.rows.values(), new Set([...this.pools.values()].flatMap(({ pool }) => (pool.lp ? [pool.lp.key] : []))), this.now); warn.push(...this.drains.falling.values(), ...this.drains.unlocked.values());
    for (const [k, x] of this.sol) if (x < this.crit) bad.push(`the key ${k} has only ${(x / 1e9).toFixed(3)} SOL`); else if (x < this.warn) warn.push(`the key ${k} has ${(x / 1e9).toFixed(3)} SOL left`);
    for (const k of this.seen.keys()) if (!now.has(k)) this.seen.delete(k); return { code: bad.length ? 2 : warn.length ? 1 : 0, reasons: [...bad, ...warn].slice(0, 12) };
  }
  private judge({ m, name, cfg, lp, seats, feed }: Pool, now: Set<string>, bad: string[], warn: string[]): void {
    if (m.status !== STATUS.ACTIVE) return; const slot = BigInt(this.slot), leg = (p: Pfl) => p.legs.find((l) => mkt(l) === m.key && isOpen(l)), size = (p: Pfl) => { const l = leg(p); return l ? math.worth(sideOfMarket(m, l.side), l.rawBasis) * (l.side === 1 ? 1n : -1n) : 0n; }, late = (what: string, id: string, as: string, most: number, say: (n: number) => string) => { const n = this.stands(`${what}/${id}`, as, now); if (n >= most) bad.push(say(n)); };
    const gap = feed && m.markPrice > 0n ? Number(((feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 10_000n) / m.markPrice) : 0;
    if (gap >= 100) late("mark", m.key, String(m.lastOracleSlot), TOLD.mark, (n) => `the mark of ${name} stands ${(gap / 100).toFixed(1)} % from its price for ${n} slots`);
    if (!feed) { const n = this.stands(`price/${m.key}`, "", now); if (n >= TOLD.price) warn.push(`${name} has positions and no price that its relay takes, for ${n} slots`); }
    for (const { p } of seats) { const l = leg(p)!, side = sideOfMarket(m, l.side), money = p.capital + p.totalLockedMm + l.posPnl + unsettledPnl(m, l), mm = math.marginFor({ mark: m.markPrice, minMargin: m.minMm }, side, l.rawBasis, math.worth(side, l.rawBasis), m.mmBps), as = `${l.rawBasis}/${p.capital + p.totalLockedMm}`; if (money < 0n) late("broke", p.key, as, TOLD.broke, (n) => `${p.key} on ${name} is broke for ${n} slots and owes ${usd(-money)}`); else if (money < mm) late("under", p.key, as, TOLD.under, (n) => `${p.key} on ${name} is under his maintenance margin for ${n} slots`); }
    const own = lp ? leg(lp) : undefined; if (!lp) return; const had = lp.capital + lp.totalLockedMm, gain = own ? own.posPnl + unsettledPnl(m, own) : 0n, x = { ...m, mark: m.markPrice, slot, equity: gain < 0n ? (had + gain > 0n ? had + gain : 0n) : had, owed: gain > 0n ? gain : 0n, position: size(lp) }, wins = seats.filter((s) => size(s.p) * x.position < 0n), money = x.equity + x.owed;
    // (a pool that holds less than half a percent of its money can lose next to nothing)
    if (wins.length && lossBook(cfg, x)?.closeWinners && (x.position < 0n ? -x.position : x.position) * m.markPrice * 200n > money * 1_000_000n) late("stop", m.key, wins.map((s) => `${s.p.key}${s.state}${size(s.p)}`).join(), TOLD.stop, (n) => `the pool of ${name} (${usd(money)}) is past its stop, ${wins.length} win from it, and nothing has happened for ${n} slots`);
    const two = sideOver(cfg, x); if (two * m.markPrice * 20n > money * 1_000_000n && [1n, -1n].every((s) => seats.some((y) => size(y.p) * s > 0n))) late("two", m.key, String(two), TOLD.stop, (n) => `a side of ${name} is worth more than half of its pool for ${n} slots`);
  }
}
