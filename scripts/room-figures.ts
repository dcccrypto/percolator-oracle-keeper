/**
 * What somebody who can push the price of a token's pools can win from a market of ours, and by which ways. Every figure on it in src/lean/price/README.md, "The room", is printed here
 * (`room-volume.test.ts` holds the two together):   node --import tsx/esm scripts/room-figures.ts [tokens.json]
 *
 * One push: he fills the long side, buys the token in its pools until the price is k times what it was, waits until our mark is there, closes, fills the short side, sells what he bought back in
 * small steps, and fills the short side up again as the price falls: the limit is in dollars at the price of the moment, so the same dollars are more and more tokens. Assumed: nobody trades against
 * it, he meets no other limit than the room (the program has more: `withPool`), and 1.1 % of what he opens is all he pays us. The token's pool is an ordinary one, x*y = k, that takes its fee from what is put in.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { capOf, Rooms, REVIEWED } from "../src/lean/price/room.ts";
import type { MarketCfg, Says } from "../src/lean/price/pools.ts";

const OPEN = 0.011, { log, sqrt, max, min } = Math;
/** the rule before #657: the volume's part had no tie to the depth or the fee */
export const before = (d: number, f: number, v: number) => min(20_000, 0.0011 * min(1, f / 25) * d + 0.0005 * v);
/** what the pools keep of a push to k times the price and of the way back */
export const cost = (d: number, f: number, k: number) => ((d / 2) * (sqrt(k) - 1 / sqrt(k)) * f) / 1e4;
/** what each way wins for a dollar of room */
export const LONG = (k: number) => k - 1 - OPEN;
export const SHORT_HELD = (k: number) => 1 - 1 / k - OPEN;
export const SHORT = (k: number) => log(k) - OPEN * (1 + log(k));
export const BOTH = (k: number) => LONG(k) + SHORT(k);
const KS = (most: number) => Array.from({ length: 400 }, (_, i) => 1 + ((most - 1) * (i + 1)) / 400);
/** the best push that lifts the price to `most` times at the most */
export const best = (room: number, d: number, f: number, most: number, win = BOTH, costs = cost) => max(0, ...KS(most).map((k) => room * win(k) - costs(d, f, k)));
/** a pool that holds nothing further than 25 % from the price: past that a push costs nothing. The depth that we count promises nothing past it (README, "counted depth") */
const costNarrow = (d: number, f: number, k: number) => cost(d, f, min(k, 1.25));
const FULL = 1e13; // so much volume of others that its part is as large as it can be

export const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
/** three figures: more would promise more than the assumptions hold */
export const about = (n: number) => { const p = 10 ** max(0, Math.floor(Math.log10(max(1, Math.abs(n)))) - 2); return usd(Math.round(n / p) * p); };

/** the depth and the fee at which a push of up to `most` times brings most */
export function worst(vol: number, most: number, win = BOTH, costs = cost, rule: typeof before = capOf) {
  let top = { usd: 0, depth: 0, fee: 0 };
  for (let i = 0; i <= 400; i++) for (const f of [1, 2, 4, 8, 16, 25, 30, 100]) { const d = 10 ** (4 + (4 * i) / 400), x = best(rule(d, f, vol), d, f, most, win, costs); if (x > top.usd) top = { usd: x, depth: d, fee: f }; }
  return top;
}
/** down first: he sells, short, and buys back, long. The room is that of the deeper pool of before for 132 s, in which the mark falls by a fifth; then it follows the depth, which goes with the root of the price */
export function downFirst(d: number, f: number, vol: number, k: number, costs = cost, n = 1_000): number {
  const R = (p: number) => capOf(d * sqrt(min(1, p * 1.25)), f, vol); let held = R(1), won = -OPEN * held;
  for (let i = 1; i <= n; i++) { const p = k ** (-i / n), was = k ** (-(i - 1) / n); won += held * (was - p); const more = R(p) / p - held; if (more > 0) { held += more; won -= OPEN * more * p; } }
  return won + R(1 / k) * LONG(k) - costs(d / sqrt(k), f, k);
}
/** the most in either order; 25 bp: a lower fee takes as much from the room as from the cost, a higher one costs more */
export function most(vol: number, k: number, costs = cost) {
  let top = worst(vol, k, BOTH, costs); for (let i = 0; i <= 200; i++) { const depth = 10 ** (6 + i / 100), x = downFirst(depth, 25, vol, k, costs); if (x > top.usd) top = { usd: x, depth, fee: 25 }; }
  return top;
}
/** the share of the depth at which no push up to a doubling pays, without volume */
const noPay = (costs = cost) => min(...KS(2).filter((k) => BOTH(k) > 0).map((k) => costs(1, 25, k) / BOTH(k)));
/** the first push of a day from which on volume that he makes himself (2.2 times the depth: all that counts) and pays in full has brought more than none */
export const pays = (f: number, k: number, d = 1e6) => { const v = (2.2 * d), each = (capOf(d, f, v) - capOf(d, f, 0)) * BOTH(k); return Math.ceil((v * f) / 1e4 / each); };
/** how far one push must go for that */
export const paysOnce = () => KS(20).find((k) => 0.0011 * BOTH(k) > 0.0055)!;

/** a day of pushes to k times the price, one each `every` minutes, with the real Rooms; the only volume is that of the pushes */
export function day(d: number, f: number, k: number, every: number) {
  let t = 1.8e12, sum = 0, n = 0, first = 0, last = 0; const trades: [number, number][] = [];
  const r = new Rooms({ now: () => t, log: () => {}, sleep: async () => {}, store: { get: () => undefined, set: () => {} }, fetch }, false);
  for (let m = 0; m < 36 * 60; m++) {
    t += 60_000; const dexVol24hUsd = trades.reduce((a, [at, v]) => (t - at < 864e5 ? a + v : a), 0);
    for (const i of [0, 1]) r.say({ id: "A", pools: [], maxSpreadBps: 200, dexVol24hUsd } as unknown as MarketCfg, i, { px: 1, depth: d, feeBp: f, share: 1 } as Says);
    r.minute(["A"]);
    if (m >= 12 * 60 && (m - 12 * 60) % every === 0) { const x = r.room("A") * BOTH(k) - cost(d, f, k); if (!n++) first = x; last = x; sum += x; trades.push([t, d * (sqrt(k) - 1)]); }
  }
  return { n, first, last, sum };
}
/**
 * The same day against a market's own pool of `money` dollars, by the program's loss book (docs/pool-orders.md, "Whoever can move the price"): a side opens at twice (a tenth of the pool - the loss) at the most,
 * the winners are closed when a fifth of what is left is lost, and a tenth of the pool is forgotten a day. He stops when it has brought most.
 */
export function withPool(money: number, room: number, costs: number, k: number, every: number) {
  let left = money, loss = 0, own = 0, one = 0, top = 0, at = 0; const n = 200, stop = () => loss > left / 5, side = () => min(room, 2 * max(left / 10 - loss, 0));
  const move = (tokens: number, by: number) => { own += tokens * by; left -= tokens * by; loss += tokens * by; };
  for (let i = 1; i * every <= 1440; i++) {
    let held = side(); own -= costs + OPEN * held; for (let j = 0; j < n && !stop(); j++) move(held, k ** ((j + 1) / n) - k ** (j / n));
    held = 0; for (let j = n; j > 0 && !stop(); j--) { const p = k ** (j / n), more = side() / p - held; if (more > 0) { held += more; own -= OPEN * more * p; } move(held, p - k ** ((j - 1) / n)); }
    loss = max(0, loss - ((left / 10) * every) / 1440); if (i === 1) one = own; if (own > top) { top = own; at = i; }
  }
  return { one, top, at };
}
/** the room after two providers answer again that said nothing for so many minutes; $2,100 before */
export function afterSilence(silent: number, minutes: number): number {
  let t = 1.8e12; const start = Math.floor(t / 6e4), m = { id: "A", pools: [], maxSpreadBps: 200, dexVol24hUsd: 2e6 } as unknown as MarketCfg;
  const disk = JSON.stringify({ mark: ["", false, ...Object.values(REVIEWED)].join(" "), rooms: { A: { v: 2100, t, low: Array.from({ length: 60 }, (_, i) => [start - 59 + i, 2100]), words: [{ cap: 2100, t }, { cap: 2100, t }, null] } } });
  const r = new Rooms({ now: () => t, log: () => {}, sleep: async () => {}, fetch, store: { get: () => disk, set: () => {} } }, false);
  for (let i = 0; i < silent; i++) { t += 6e4; r.minute(["A"]); }
  for (let i = 0; i < minutes; i++) { t += 6e4; for (const k of [0, 1]) r.say(m, k, { px: 1, depth: 1e6, feeBp: 25, share: 1 } as Says); r.minute(["A"]); }
  return r.room("A");
}

/** what the README says, word for word */
export function said(): Record<string, string> {
  const w = most(FULL, 2), none = most(0, 2), narrow = most(FULL, 2, costNarrow), three = most(FULL, 3), v = (d: number) => 2.2 * d, day30 = day(1e6, 25, 2, 30);
  return {
    "a doubling takes from us, for each dollar of room": `${BOTH(2).toFixed(2)} times the room`,
    "the most that a doubling takes from us": about(20_000 * BOTH(2)),
    "the most that he keeps of it": about(w.usd), "where": `$${(w.depth / 1e6).toFixed(1)}m`,
    "with no volume at all": about(none.usd), "where, no volume": `$${(none.depth / 1e6).toFixed(1)}m`,
    "$1m, 25 bp, others' volume": about(best(capOf(1e6, 25, v(1e6)), 1e6, 25, 2)), "$1m, 25 bp, no volume": about(best(capOf(1e6, 25, 0), 1e6, 25, 2)),
    "$2m, 1 bp, others' volume": about(best(capOf(2e6, 1, v(2e6)), 2e6, 1, 2)), "$2m, 1 bp, before": about(best(before(2e6, 1, v(2e6)), 2e6, 1, 2)),
    "a pool that is empty past 25 %": about(narrow.usd), "three times the price": about(three.usd),
    "two markets on one pool, $1m, no volume": about(best(2 * capOf(1e6, 25, 0), 1e6, 25, 2)),
    "share that would not pay": `${(100 * noPay()).toFixed(2)} %`,
    "own volume pays from": `from the ${pays(25, 2)}th doubling`, "one push with own volume pays from": `${paysOnce().toFixed(1)} times the price`,
    "a day of doublings, $1m, the first and the last": `from ${about(day30.first)} to ${about(day30.last)} a push`,
  };
}

function print(tokens?: string) {
  const say = (s = "") => console.log(s), POINTS = [[50e3, 1], [2e6, 1], [50e3, 25], [1e6, 25], [9.1e6, 25], [18.2e6, 25]] as const, RULES = [["now", capOf], ["before", before]] as const;
  say("0. What README says"); for (const [k, v] of Object.entries(said())) say(`  ${k}: ${v}`);
  say("\n1. One push, nobody trades against it. `long`: the way up alone (all that was counted until round 1). `held`: and a short from the top, opened once. `all`: the short filled up as the price falls");
  for (const [most, name] of [[1.5, "half as much again"], [2, "doubled"], [3, "three times"], [10, "ten times"]] as const) for (const [d, f] of POINTS) for (const [vol, whose] of [[0, "no volume"], [2.2 * d, "others' volume, 2.2 times the depth"]] as const)
    say(`  price ${name}, ${usd(d)} at ${f} bp, ${whose}: ${RULES.map(([n, rule]) => { const R = rule(d, f, vol); return `${n} room ${usd(R)}, long ${usd(best(R, d, f, most, LONG))}, held ${usd(best(R, d, f, most, (k) => LONG(k) + SHORT_HELD(k)))}, all ${usd(best(R, d, f, most))}`; }).join("; ")}`);
  say("\n2. Where it is most (depth $10,000 to $100m, 1 to 100 bp)");
  for (const most of [1.5, 2, 3, 10]) for (const [vol, whose] of [[0, "no volume"], [FULL, "others' volume without end"]] as const) for (const [n, rule] of RULES) {
    const row = ([["long", LONG, cost], ["all", BOTH, cost], ["all, pool empty past 25 %", BOTH, costNarrow]] as const).map(([what, win, c]) => { const x = worst(vol, most, win, c, rule); return `${what} ${usd(x.usd)} (at ${usd(x.depth)}, ${x.fee} bp)`; });
    say(`  price up to ${most} times, ${whose}, ${n}: ${row.join("; ")}; whatever the push costs him, we lose at the most ${usd(20_000 * BOTH(most))}`);
  }
  say("\n3. Other ways to win on the same push (doubling, 25 bp)");
  const D = 9.1e6, R = 20_000, A = R * BOTH(2), c2 = cost(D, 25, 2);
  say(`  down first (short, then long): ${usd(downFirst(1e6, 25, 0, 2))} at $1m without volume (up first ${usd(best(capOf(1e6, 25, 0), 1e6, 25, 2))})`);
  for (const k of [1.5, 2, 3]) for (const [vol, whose] of [[0, "no volume"], [FULL, "others' volume without end"]] as const) { const a = most(vol, k), b = most(vol, k, costNarrow); say(`  the most in either order, price up to ${k} times, ${whose}: ${usd(a.usd)} at ${usd(a.depth)}; in a pool empty past 25 % ${usd(b.usd)} at ${usd(b.depth)}`); }
  say(`  his own liquidity in the token's pool, the push then costs next to nothing: $1m without volume ${usd(1100 * BOTH(2))}, the most ${usd(A)}`);
  say(`  something else pays for the push (a perp elsewhere, tokens that he sells anyway, a loan against the token): from us never more than ${usd(A)}; what he wins there is not ours and not bounded by our limit`);
  say(`  all that he pays us comes back to him (creator's share, stake): ${usd(A - c2)} becomes ${usd(A - c2 + R * OPEN * (2 + log(2)))}`);
  for (const s of [0, 0.5, 1]) say(`  he owns ${100 * s} % of our pool, the others' shorts are full and lose all when the price doubles: ${usd((1 - s) * A + s * R - c2)}`);
  for (const n of [1, 2, 3, 5]) say(`  ${n} of our markets on the same pool: $1m without volume ${usd(best(n * capOf(1e6, 25, 0), 1e6, 25, 2))}, with others' ${usd(best(n * capOf(1e6, 25, 2.2e6), 1e6, 25, 2))}; $9.1m with others' ${usd(best(n * R, D, 25, 2))}`);
  say("\n4. Again and again. Volume counts 24 h and is paid once: 2.2 times the depth, paid in full, has brought more than none from push number");
  for (const f of [1, 16, 25]) say(`  ${f} bp: price 1.5 times ${pays(f, 1.5)}, doubled ${pays(f, 2)}, three times ${pays(f, 3)}`);
  say(`  one push alone: from ${paysOnce().toFixed(1)} times the price on`);
  for (const every of [30, 15]) for (const d of [1e6, 9.1e6]) { const x = day(d, 25, 2, every); say(`  a doubling each ${every} minutes, ${usd(d)}, nobody else trades (the pushes are the volume): ${x.n} pushes, the first ${usd(x.first)}, the last ${usd(x.last)}, together ${usd(x.sum)}`); }
  say("  against the money of our own pool, by the program's loss book; room $20,000, doublings, one each 15 minutes, stops when it has brought most");
  for (const P of [1e3, 8e3, 20e3, 100e3, 300e3, 1e6]) say(`    pool ${usd(P)}: ${([["$9.1m at 25 bp", c2], ["a push that costs nothing", 0]] as const).map(([n, c]) => { const x = withPool(P, R, c, 2, 15); return `${n}: one push ${usd(x.one)}, the day ${usd(x.top)} (${x.at} pushes, ${((100 * x.top) / P).toFixed(0)} % of the pool)`; }).join("; ")}`);
  for (const v of [0, 2.2e6]) say(`    the launch page's line, a pool of 0.86 % of the depth, $1m, volume ${usd(v)}: ${((x) => `one push ${usd(x.one)}, the day ${usd(x.top)}`)(withPool(8_600, capOf(1e6, 25, v), cost(1e6, 25, 2), 2, 15))}`);
  say(`  the depth's share at which no push up to a doubling pays, 25 bp, no volume: ${(100 * noPay()).toFixed(3)} %; in a pool empty past 25 % ${(100 * noPay(costNarrow)).toFixed(3)} % (ours 0.11 %)`);
  say("\n5. Silence. $2,100 of room, then no provider answers, then two do; the room after 1 minute, 1 hour, 5 hours, 10 hours");
  for (const s of [0, 30, 58, 59, 90]) say(`  ${s} minutes: ${[1, 60, 300, 600].map((m) => usd(afterSilence(s, m))).join(", ")}`);
  say("\n6. The goal's examples");
  say(`  $100 left in a pool: $${capOf(100, 25, 40e6).toFixed(2)}, before ${usd(before(100, 25, 40e6))}; $50,000 at 1 bp with $10m of own volume (fees ${usd(1000)}): room $${capOf(50e3, 1, 1e7).toFixed(2)}, before ${usd(before(50e3, 1, 1e7))}, one push then brought ${usd(best(before(50e3, 1, 1e7), 50e3, 1, 2) - 1000)} after the fees`);
  const VOLS = [0, ...Array.from({ length: 121 }, (_, j) => 10 ** (3 + j / 20))], own = (rule: typeof before, d: number, f: number) => max(...VOLS.map((v) => best(rule(d, f, v), d, f, 2) - (v * f) / 1e4));
  for (const f of [1, 25]) for (const d of [50e3, 400e3, 2e6]) say(`  own volume paid in full, one doubling, ${usd(d)} at ${f} bp: before ${usd(own(before, d, f))}, now ${usd(own(capOf, d, f))}, now without volume ${usd(best(capOf(d, f, 0), d, f, 2))}`);
  if (!tokens) return;
  const T = JSON.parse(readFileSync(tokens, "utf8")) as { read: [string, number, number, number][]; busy: [number, number][] }, mid = (l: number[]) => l.sort((a, b) => a - b)[Math.floor(l.length / 2)]!, less = T.busy.filter(([d, v]) => capOf(d, 25, v) < 0.995 * before(d, 25, v)), small = T.busy.filter(([d]) => d < 1e5);
  say(`\n7. Honest tokens, mainnet limits. ${T.read.length} read from the chain on 26 Dec, ${T.read.filter(([, d, f, v]) => capOf(d, f, v) >= 0.995 * before(d, f, v)).length} keep all`);
  for (const [n, d, f, v] of T.read) if (capOf(d, f, v) < 0.995 * before(d, f, v)) say(`  ${n}: ${usd(d)} at ${f} bp, traded ${(v / d).toFixed(1)} times over in a day: ${usd(before(d, f, v))} to ${usd(capOf(d, f, v))}`);
  say(`  ${T.busy.length} busy tokens of 30 Dec, fee taken as 25 bp: ${T.busy.length - less.length} keep all, ${less.length} lose, the deepest of them ${usd(max(...less.map(([d]) => d)))}, the least traded ${min(...less.map(([d, v]) => v / d)).toFixed(1)} times over; ${small.length} of $25,000 to $100,000: median ${usd(mid(small.map(([d, v]) => before(d, 25, v))))} to ${usd(mid(small.map(([d, v]) => capOf(d, 25, v))))}`);
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) print(process.argv[2]);
