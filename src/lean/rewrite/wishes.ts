/**
 * rewrite/wishes.ts — closes that the owners of seats asked for on the chain themselves (RiskController op 15): the way out when our price servers are away. Anybody may fill one (op 16), at the first price of our pushers that is at least
 * 15 slots younger; nobody else does.
 *
 * A wish costs a stranger next to nothing, so these are kept apart from what the pool closes (winners.ts): a list of their own, one transaction in a round, last of all, from a budget of their own. Whoever has no position is left out, and so is
 * one that the program refused a moment ago; the places go to the largest and to those who wait longest, in turns.
 */
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import type { Batcher, Item } from "./batch.js";
import type { Bucket } from "./budget.js";
import type { Acct } from "./chain.js";
import type { Mkt, Pfl } from "./core.js";
import { PUSH_AGE, PUSH_DELAY, PUSH_LIFE, SEAT_SIZE, seatFields } from "./vendor/companions/orders.js";
import { deriveTakerRec, isUserMarket } from "./vendor/companions/risk.js";
import { STATUS, refreshPortfolio } from "./vendor/core2/index.js";
import { given, settleClose, sizeOf, type PoolOf } from "./winners.js";

const /** all of them are asked for so often, when there is room and when there is little */ LOOK_MS = 10_000, LOOK_SLOW_MS = 20_000, /** in one transaction */ FILLS = 3;
export interface Wish { cfg: string; seat: PublicKey; /** the slot in which he asked */ own: bigint }

export class Wishes {
  readonly stats = { seen: 0, filled: 0, scanFails: 0 }; private lookMs = -Infinity;
  /** portfolio -> what its owner asked for, as of the last list */ readonly of = new Map<string, Wish>();
  constructor(private readonly o: { program: PublicKey | null; percolator: PublicKey; dex: PublicKey; batch: Batcher; now: () => number }) {}
  /** seats with a wish of their owner's own */ static filters(): object[] { return [{ dataSize: SEAT_SIZE }, { memcmp: { offset: 6, bytes: bs58.encode(Buffer.from([1])) } }]; }
  due(roomy: boolean): boolean { return this.o.program !== null && this.o.now() - this.lookMs >= (roomy ? LOOK_MS : LOOK_SLOW_MS); }
  begin(): void { this.lookMs = this.o.now(); }
  /** The list, or null: it did not come, then what is known stays. Whoever is not in it any more was filled, or took his wish back */
  use(rows: readonly { pubkey: PublicKey; a: Acct }[] | null): void {
    if (!rows) { this.stats.scanFails++; return; } const now = new Map<string, Wish>(); for (const { pubkey, a } of rows) try { const s = seatFields(this.o.program!, a); if (s.asked && !s.forced) now.set(s.portfolio.toBase58(), { cfg: s.rcfg.toBase58(), seat: pubkey, own: s.ownSlot }); } catch { /* no seat */ }
    for (const [k, x] of this.of) { const y = now.get(k); if (y?.own === x.own) continue; if (!y && this.o.batch.sentAt(`wish:${k}`) !== null) this.stats.filled++; this.o.batch.landed(`wish:${k}`); } this.of.clear(); for (const [k, x] of now) this.of.set(k, x); this.stats.seen = now.size;
  }
  /** at most one transaction */
  plan(pools: readonly PoolOf[], markets: ReadonlyMap<string, Mkt>, rows: ReadonlyMap<string, { p: Pfl; none?: boolean; lost?: boolean }>, slot: number, /** the pool closes him, and winners.ts fills his own wish with it or after it */ marked: (portfolio: string) => boolean = () => false): Item[] {
    const { program, percolator, dex, batch } = this.o; if (!program || !this.of.size) return []; const now = BigInt(slot), by = new Map(pools.map((x) => [x.cfg.toBase58(), x])), list: { k: string; w: Wish; x: PoolOf; m: Mkt; size: bigint; n: bigint }[] = [];
    for (const [k, w] of this.of) {
      const x = by.get(w.cfg), m = x && markets.get(x.market), r = rows.get(k); if (!x || !m || !r || marked(k) || r.none || r.lost || !isUserMarket(m) || m.status !== STATUS.ACTIVE || (x.age ?? now - x.priced) > PUSH_AGE || x.priced < w.own + PUSH_DELAY || now > w.own + PUSH_LIFE || !batch.ready(`wish:${k}`, slot)) continue;
      const n = sizeOf(r.p, m), size = (n < 0n ? -n : n) * m.markPrice; if (size > 0n) list.push({ k, w, x, m, size, n });
    }
    const large = [...list].sort((a, b) => (b.size > a.size ? 1 : b.size < a.size ? -1 : 0)), old = [...list].sort((a, b) => (a.w.own < b.w.own ? -1 : a.w.own > b.w.own ? 1 : 0)), out: typeof list = []; for (let i = 0; out.length < Math.min(FILLS, list.length); i++) out.push((i % 2 ? old : large).find((y) => !out.includes(y))!);
    const /** what each pool still holds after the fills before this one (the Core refuses a refresh with a market where it holds nothing) */ left = new Map<string, bigint>(); return out.map(({ k, w, x, m, n }) => {
      const portfolio = new PublicKey(k), market = new PublicKey(x.market), fresh = (p: PublicKey) => refreshPortfolio(percolator, { dex, portfolio: p, markets: [market] }), lp = rows.get(x.lp.toBase58())?.p, holds = left.get(x.market) ?? (lp ? sizeOf(lp, m) : 0n); left.set(x.market, given(holds, n));
      return { key: `wish:${k}`, group: "wish", own: true, maxPauseMs: 10_000, text: `${x.name} ${k.slice(0, 6)}… asked for a close himself`, ixs: [...(holds !== 0n ? [fresh(x.lp)] : []), fresh(portfolio), settleClose(program, x, { percolator, dex, portfolio, seat: w.seat, rec: deriveTakerRec(program, x.cfg, portfolio)[0] })] };
    });
  }
  /** sends them, as far as their own budget goes; one that was refused leaves, and the others go again */
  async send(items: readonly Item[], slot: number, purse: Bucket): Promise<void> { if (items.length && purse.level >= 1) await this.o.batch.send(items, slot, 2, purse); }
}
