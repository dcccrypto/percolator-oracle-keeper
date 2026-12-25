/**
 * The seat keeper's second duty: a pool of a user's market that has lost more than a fifth of what it has left, or whose own position is worth more than half of its money, closes the positions that win from it (RiskController op 21,
 * `CloseWinner`; why: docs/pool-orders.md of percolator-lean, "Whoever can move the price"). Anybody may ask for it; seat-keeper.ts then settles the closes. The largest first.
 */
import { PublicKey } from "@solana/web3.js";
import { errText, readMarket, readPortfolio } from "./rewrite/core.ts";
import { SOURCE_PUSH } from "./rewrite/vendor/companions/feedrelay.js";
import * as ord from "./rewrite/vendor/companions/orders.js";
import * as core from "./rewrite/vendor/core2/index.js";
import { refreshes, type Base, type PoolInfo, type Pools } from "./seat-keeper.ts";

/** asked for this much before the book says so (nine tenths of the fifth, or of the half): the program decides, in the simulation */
const NEAR = 9n;

export class Winners {
  readonly stats = { asked: 0, refused: 0 };
  constructor(private o: Base & { pools: Pools }) {}
  async round(): Promise<void> { for (const p of await this.o.pools.all()) if (p.sourceType === SOURCE_PUSH) await this.pool(p).catch((e) => this.o.log(`winners ${p.pool.cfg.toBase58()}: ${errText(e)}`)); }

  private async pool(p: PoolInfo) {
    const { read } = this.o, [cfg, market, lp] = await read.accounts([p.pool.cfg, p.pool.market, p.pool.lpPortfolio]); if (!cfg || !market || !lp) return;
    const pfl = readPortfolio(p.pool.lpPortfolio, lp.data), mine = core.openLegs(pfl).find((l) => l.market.equals(p.pool.market)); if (!mine) return;
    const m = readMarket(p.pool.market, market.data), { slot } = await read.clock(), long = mine.side === core.SIDE.LONG, fresh = core.simulateRefresh(pfl, new Map([[p.pool.market.toBase58(), m]]), slot);
    const x = fresh.ok ? fresh.portfolio : pfl, equity = x.capital + x.totalLockedMm, book = ord.lossBook(cfg.data, { mark: m.markPrice, slot, equity, position: long ? mine.rawBasis : -mine.rawBasis, maxMoveBps: m.maxMoveBps });
    if (!book || (!book.closeWinners && book.loss * 50n <= equity * NEAR && mine.rawBasis * m.markPrice * 20n <= equity * NEAR * 1_000_000n)) return;
    const seats = (await read.scan(p.pool.program, { size: ord.SEAT_SIZE, memcmp: [{ offset: 48, bytes: p.pool.cfg.toBase58() }] })).flatMap((f) => { try { return [{ key: f.key, seat: ord.seatFields(p.pool.program, f.acc) }]; } catch { return []; } });
    // an ask of the owner is no shelter: the program writes over it
    const open = seats.filter((s) => !s.seat.forced || slot > s.seat.askSlot + ord.PUSH_LIFE), got = await read.accounts(open.map((s) => s.seat.portfolio));
    const list = open.flatMap((s, i) => { const acc = got[i]; if (!acc) return []; const l = core.openLegs(readPortfolio(s.seat.portfolio, acc.data)).find((y) => y.market.equals(p.pool.market)); return l && (l.side === core.SIDE.LONG) !== long ? [{ ...s, acc, size: l.rawBasis }] : []; }).sort((a, b) => (a.size < b.size ? 1 : -1));
    if (list.length) this.o.log(`winners ${p.pool.cfg.toBase58()}: the pool lost ${book.loss} of ${equity} atoms, ${list.length} positions win from it`);
    for (const s of list) {
      const r = await this.o.send([...refreshes(p.pool, [{ key: s.seat.portfolio, acc: s.acc }, { key: p.pool.lpPortfolio, acc: lp }]), ord.closeWinner(p.pool, { seat: s.key, portfolio: s.seat.portfolio })], { label: `winner ${s.key.toBase58()}`, units: 250_000 });
      if (r.ok) { if (!r.dry) this.stats.asked++; continue; }
      if (r.code === ord.OERR.calm) return; // not that much yet, or not any more
      if (r.code !== ord.OERR.busy) { this.stats.refused++; this.o.log(`winner ${s.key.toBase58()}: ${r.code ?? ""} ${r.why}`); }
    }
  }
}
