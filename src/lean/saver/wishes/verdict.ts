/**
 * saver/wishes/verdict.ts — what one answer of one node says about one wish. Pure: no memory, no requests.
 *
 * Op 16 ENDS a wish that it can not fill (its worst price is missed, or the price is outside Core's band round the mark and the pool holds nothing of the other side), whoever sends it. So it is only sent when it fills at the prices of the look.
 * Outside the band it fills what the pool holds, if that is less than he wants, and the rest stays as his wish.
 * Everything else is left to the program: what is not known here is tried, and refused by the node before it costs anything, mostly.
 */
import type { PublicKey } from "@solana/web3.js";
import { readMarket, readPortfolio, type Mkt, type Pfl } from "../../rewrite/core.js";
import { check } from "../../rewrite/plan.js";
import { STATUS, unsettledPnl } from "../../rewrite/vendor/core2/index.js";
import { parseRelayCfg } from "../../rewrite/vendor/companions/feedrelay.js";
import { ALL, PUSH_AGE, PUSH_DELAY, PUSH_LIFE, seatFields, type Pool as PoolKeys, type Seat } from "../../rewrite/vendor/companions/orders.js";
import { FEED_SIZE, parseFeed } from "../../rewrite/vendor/companions/pushfeed.js";
import { isHalted, legOf, sizeOf, wishGoes } from "../work.js";

/** the accounts of a market. They never change. The relay follows from the market, the rest is what one node showed of the pool (wishes.ts, `learn`) */
export interface Place { keys: PoolKeys; relay: PublicKey; source: PublicKey }
export type Acct = { data: Buffer; owner: PublicKey } | null;
/** accounts from one bank, with the clock of that bank */ export interface Answer { slot: bigint; unix: bigint; of: ReadonlyMap<string, Acct> }

export type Why =
  | /** nobody asks any more */ "gone" | /** its 150 slots are over */ "late"
  | /** this answer can not be right, or does not show all: the next node is asked at once */ "odd"
  | /** no price that is young enough was agreed on PUSH_DELAY slots after the wish */ "price"
  | /** at the price of now op 16 would end it, not fill it: his worst price; the pool has nothing for him. (Or `near`: it would be refused) */ "worst" | "far"
  | /** the relay is halted, and the price is better for him than the mark: his wish is left as it is (work.ts, `wishGoes`) */ "halt"
  | /** he owes more than he has: the savers' work */ "broke" | "empty" | /** the market does not run */ "ended";
export type Verdict = { why: Why; /** what this node shows of the seat, while somebody asks there */ seat?: Seat; /** what is left of the wish: his number or, of "all", the position, in the contracts of its leg. Not there when this node does not show it */ left?: bigint } | { why: "go"; seat: Seat; m: Mkt; p: Pfl; lp: Pfl; /** contracts, long above 0 */ size: bigint; /** the price is so far from the mark that op 16 only fills what the pool can hand over of its own position, which may be less than he wants */ outside: boolean; /** contracts that he wants, and that the pool has for him */ wants: bigint; ours: bigint; left: bigint };

const abs = (x: bigint): bigint => (x < 0n ? -x : x), most0 = (x: bigint): bigint => (x > 0n ? x : 0n);
const leftOf = (seat: Seat, p: Pfl, m: Mkt): bigint => (seat.askQty !== ALL ? seat.askQty : legOf(p, m)?.rawBasis ?? 0n);

export function verdict(program: PublicKey, x: Place, wish: PublicKey, a: Answer): Verdict {
  const get = (k: PublicKey): Acct => a.of.get(k.toBase58()) ?? null, { keys } = x, raw = get(wish);
  if (!raw) return { why: "gone" };
  let seat: Seat; try { seat = seatFields(program, raw); } catch { return { why: "gone" }; }
  if (!seat.rcfg.equals(keys.cfg)) return { why: "gone" };
  if (!seat.asked || seat.forced) return { why: "gone" }; // (a close by the pool is the savers', and takes the owner's part with it)
  if (a.slot > seat.askSlot + PUSH_LIFE) { // (what is left is still read, for the line at its end)
    const mk = get(keys.market), pfa = get(seat.portfolio); let left: bigint | undefined; if (mk && pfa) try { left = leftOf(seat, readPortfolio(seat.portfolio, pfa.data), readMarket(keys.market, mk.data)); } catch { /* not shown */ }
    return { why: "late", seat, left };
  }
  const [mk, lpa, pfa, ra, sa] = [keys.market, keys.lpPortfolio, seat.portfolio, x.relay, x.source].map(get);
  if (!mk || !lpa || !pfa || !ra || !sa || sa.data.length !== FEED_SIZE) return { why: "odd", seat };
  let m: Mkt, p: Pfl, lp: Pfl, f: ReturnType<typeof parseFeed>, halt: boolean;
  try { m = readMarket(keys.market, mk.data); p = readPortfolio(seat.portfolio, pfa.data); lp = readPortfolio(keys.lpPortfolio, lpa.data); halt = isHalted(parseRelayCfg(ra.data)); f = parseFeed(sa.data); } catch { return { why: "odd", seat }; }
  const left = leftOf(seat, p, m);
  if (m.status !== STATUS.ACTIVE) return { why: "ended", seat, left };
  const size = sizeOf(p, m); if (size === 0n) return { why: "empty", seat };
  // (a paused feed has no price)
  if (f.price === 0n || f.publishSlot < seat.askSlot + PUSH_DELAY || a.slot > f.publishSlot + PUSH_AGE || a.unix > f.aggTime + PUSH_AGE) return { why: "price", seat, left };
  const long = size > 0n; if (!wishGoes(halt, long, m.markPrice, f.price)) return { why: "halt", seat, left };
  // the worse of the mark and the price
  const px = long === m.markPrice < f.price ? m.markPrice : f.price, off = abs(px - m.markPrice); if (seat.askWorst !== 0n && (long ? px < seat.askWorst : px > seat.askWorst)) return { why: "worst", seat, left };
  const band = (m.markPrice * most0(m.imBps - m.mmBps)) / 10_000n, pool = sizeOf(lp, m), ours = pool !== 0n && pool > 0n !== long ? abs(pool) : 0n, want = seat.askQty < abs(size) ? seat.askQty : abs(size);
  if ((off > band && ours === 0n) || (seat.near && off > (band < m.markPrice / 10n ? band : m.markPrice / 10n))) return { why: "far", seat, left };
  if (check(p, new Map([[m.key, m]]), a.slot + 1n).state === "broke") return { why: "broke", seat, left };
  return { why: "go", seat, m, p, lp, size, outside: off > band, wants: want, ours, left };
}
/** what the market owes a portfolio since it was settled last; below 0: what it owes the market */
export function gainOf(p: Pfl, m: Mkt): bigint { const l = p.legs.find((y) => y.market.toBase58() === m.key); return l ? unsettledPnl(m, l) : 0n; }
