/**
 * rewrite/schedule.ts — who is served in which round when there is more urgent work than transactions (design: docs/lean-keeper-rewrite.md). Pure numbers.
 *
 * Every job has a time after which the buffers begin to pay (`left`), a weight (what they would pay more without it) and takes a share of a transaction (`cost`).
 *   1. Who can be saved? One after the other chooses, the largest weight for its share first: is there still room for him, together with everybody chosen before him, before each of their times is over? Then he is in. The round
 *      that is being filled counts. The same once more with the largest weight first (one large job can be worth more than many small ones that are cheaper); the better of the two answers holds.
 *   2. Those who are in go by time left. So many of them stand in front that everybody is served while he still has RESERVE slots (`must`): they are for refusals and lost transactions.
 *      Among these: who loses most if he waits for the next round? What is lost without him, times the chance that the tries he has left all fail (one in ten each). Many crumbs whose time is over do not push a large one to his last try.
 *   3. Then those who are not in (they lose a little with every step of the price), then the others by what waiting costs them for their share, and whoever has waited long comes up quickly. So a large one is served more often than a small
 *      one, and all together lose least.
 * When there is room for all nobody is left out, and then neither weight nor number of the others can make anybody late.
 */
export interface Job { /** what is lost without it */ weight: number; /** slots until the loss begins; 0 = now */ left: number; /** share of a transaction, above 0 */ cost: number; /** among those who have time: the largest first. It is what he has lost by waiting so far, for his share (that grows with the square of what is missing), and much more after a long wait */ rank?: number }
export interface Plan<T> { /** all of them, in the order in which they are served */ order: T[]; /** those who can not all be served in time */ late: T[]; /** transactions that this round needs so that everybody who is in is served with some time to spare */ must: number }
const /** more rounds than this are not looked at */ ROUNDS = 128, /** slots from handing over to landing */ LANDING = 8, /** half of what a trader with 5 % margin has from there to broke, in the fastest fall that a market with 6 bps a step allows (167 slots) */ RESERVE = 80, /** slots that a lost transaction costs (flights.ts) */ TRY = 18;

/** `room` = transactions in a round, `slots` = how long a round takes */
export function schedule<T extends Job>(jobs: readonly T[], room: number, slots: number, /** of two alike: the first one of these */ tie: (a: T, b: T) => number = () => 0): Plan<T> {
  const len = Math.max(1, slots), last = (x: Job, spare = LANDING) => Math.min(ROUNDS - 1, Math.floor(Math.max(0, x.left - spare) / len)), dense = (a: T, b: T) => b.weight / b.cost - a.weight / a.cost || a.left - b.left || tie(a, b), heavy = (a: T, b: T) => b.weight - a.weight || a.left - b.left || tie(a, b);
  const choose = (by: (a: T, b: T) => number) => {
    const used = new Float64Array(ROUNDS), ok: T[] = [], late: T[] = []; let worth = 0; // used[d] = work that has to be done in round d or before
    for (const x of [...jobs].sort(by)) { const d = last(x); let fits = true; for (let i = d; i < ROUNDS && fits; i++) fits = used[i] + x.cost <= room * (i + 1) + 1e-9; if (!fits) { late.push(x); continue; } for (let i = d; i < ROUNDS; i++) used[i] += x.cost; ok.push(x); worth += x.weight; }
    return { ok, late, worth };
  };
  const a = choose(dense), b = a.late.length ? choose(heavy) : a, best = b.worth > a.worth ? b : a, ok = best.ok.sort((x, y) => x.left - y.left || dense(x, y)), due = new Float64Array(ROUNDS); for (const x of ok) due[last(x, RESERVE)] += x.cost;
  let sum = 0, must = 0; for (let i = 0; i < ROUNDS; i++) { sum += due[i]; must = Math.max(must, sum - room * i); }
  let n = 0; for (let c = 0; n < ok.length && c < must - 1e-9; n++) c += ok[n].cost; best.late.sort(dense); const rest = ok.slice(n).sort((x, y) => { const a = x.rank ?? 0, b = y.rank ?? 0; return a === b ? x.left - y.left || dense(x, y) : b > a ? 1 : -1; }), risk = new Map(ok.slice(0, n).map((x) => [x, (x.weight / x.cost) * 0.1 ** (Math.max(0, x.left - LANDING) / TRY)]));
  return { order: [...ok.slice(0, n).sort((x, y) => risk.get(y)! - risk.get(x)! || x.left - y.left || tie(x, y)), ...best.late, ...rest], late: best.late, must };
}
