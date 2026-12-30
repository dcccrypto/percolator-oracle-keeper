/**
 * Worked examples of what somebody who moves the price of a token's pools could win from a market of ours. Examples, not bounds: each is one sum under the assumptions that are printed with it.
 *   node --import tsx/esm scripts/room-figures.ts > scripts/room-examples.md      (`room-volume.test.ts` compares that file with this, whole)
 *   node --import tsx/esm scripts/room-figures.ts tokens.json                     (what recorded tokens keep of their room, evidence of #657)
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { capOf, Rooms, REVIEWED } from "../src/lean/price/room.ts";
import type { MarketCfg, Says } from "../src/lean/price/pools.ts";

const OPEN = 0.011, { log, sqrt, max, min } = Math;
/** the rule before #657: the volume's part had no tie to the depth or the fee */
export const before = (d: number, f: number, v: number) => min(20_000, 0.0011 * min(1, f / 25) * d + 0.0005 * v);
/** what the pools of a depth of d keep of a push to k times the price and back, or of the same circle begun the other way round from the same pool */
export const cost = (d: number, f: number, k: number) => ((d / 2) * (sqrt(k) - 1 / sqrt(k)) * f) / 1e4;
/** what a dollar of room brings: long on the way up; a short from the top, filled up as the price falls; the two */
export const up = (k: number) => k - 1 - OPEN, back = (k: number) => log(k) - OPEN * (1 + log(k)), both = (k: number) => up(k) + back(k);
/** the same push by somebody who filled a long and a short when the price was 1/m of what it is, at a room of r0, closes that short and pushes; r1 is the room now */
export const held = (r0: number, r1: number, m: number, k: number) => r0 * (m * (k - 1) - 2 * OPEN) + r1 * back(k);
/** a pool that holds nothing further than 25 % from the price: past that a push costs nothing */
const costNarrow = (d: number, f: number, k: number) => cost(d, f, min(k, 1.25));
/** down first: short, then long. The room is that of the pool of before while the mark falls by a fifth (a word counts for 132 s), then it follows the depth */
export function downFirst(d: number, f: number, vol: number, k: number, n = 1_000): number {
  const R = (p: number) => capOf(d * sqrt(min(1, p * 1.25)), f, vol); let open = R(1), won = -OPEN * open;
  for (let i = 1; i <= n; i++) { const p = k ** (-i / n), was = k ** (-(i - 1) / n); won += open * (was - p); const more = R(p) / p - open; if (more > 0) { open += more; won -= OPEN * more * p; } }
  return won + R(1 / k) * up(k) - cost(d, f, k);
}
/** which push of a day is the first after which volume that he makes himself (2.2 times the depth) and pays in full has brought more than it cost */
export const pays = (f: number, k: number, d = 1e6) => { const v = 2.2 * d, each = (capOf(d, f, v) - capOf(d, f, 0)) * both(k); return Math.ceil((v * f) / 1e4 / each); };
/** from which multiple of the price on `f` is over 0 */
const from = (f: (k: number) => number) => { for (let i = 101; i <= 5_000; i++) if (f(i / 100) > 0) return (i / 100).toFixed(2); return "over 50"; };

/** a day of pushes to k times the price, one each `every` minutes, with the real Rooms; the only volume is that of the pushes */
export function day(d: number, f: number, k: number, every: number) {
  let t = 1.8e12, sum = 0, n = 0, first = 0, last = 0; const trades: [number, number][] = [];
  const r = new Rooms({ now: () => t, log: () => {}, sleep: async () => {}, store: { get: () => undefined, set: () => {} }, fetch }, false);
  for (let m = 0; m < 36 * 60; m++) {
    t += 60_000; const dexVol24hUsd = trades.reduce((a, [at, v]) => (t - at < 864e5 ? a + v : a), 0);
    for (const i of [0, 1]) r.say({ id: "A", pools: [], maxSpreadBps: 200, dexVol24hUsd } as unknown as MarketCfg, i, { px: 1, depth: d, feeBp: f, share: 1 } as Says);
    r.minute(["A"]);
    if (m >= 12 * 60 && (m - 12 * 60) % every === 0) { const x = r.room("A") * both(k) - cost(d, f, k); if (!n++) first = x; last = x; sum += x; trades.push([t, d * (sqrt(k) - 1)]); }
  }
  return { n, first, last, sum };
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


const usd = (n: number) => `${Math.round(n) < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
const cents = (n: number) => `$${n.toFixed(2)}`;
const table = (head: string[], rows: (string | number)[][]) => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");

/** the whole of scripts/room-examples.md */
export function examples(): string {
  const V = 2.2, others = (d: number) => V * d, D = 9.1e6, R = 20_000, m1 = 1e6, own1 = capOf(m1, 25, 0), said = (v: number) => (v ? "2.2 times the depth" : "none"), S = 0.0011;
  const VOLS = [0, ...Array.from({ length: 121 }, (_, j) => 10 ** (3 + j / 20))], ownVolume = (rule: typeof before, d: number, f: number) => max(...VOLS.map((v) => rule(d, f, v) * both(2) - cost(d, f, 2) - (v * f) / 1e4));
  return `# Examples, not bounds
Printed by \`scripts/room-figures.ts\`; \`room-volume.test.ts\` compares this file with it, whole.

**No sum here is a limit of anything.** The room is compared once, when somebody opens. Another path of the price, positions from before, more markets or several of these ways together bring other sums, larger ones too.
What a pool of ours can lose is not worked out here: that is the program's loss book, percolator-lean \`companions/docs/pool-orders.md\`, "Whoever can move the price".

**Assumed in every table, unless it says otherwise.** The token's pool is an ordinary one (x*y = k) that takes its fee from what is put in. Nobody else trades while he pushes. Our mark follows the pool at once. He fills his side whole at the room of the start, which does not move meanwhile. He pays us 1.1 % of what he opens and nothing for a close. The program's own limits (loss book, margin, stop) do not get in his way: with a small pool of ours they do. "Others' volume" is 2.2 times the depth in a day, from where on more volume adds nothing at 25 bp. "Before" is the rule before #657.

## 1. One push, begun with empty hands
Long while the price goes to k times what it was; at the top he closes and goes short; he sells back what he bought and fills the short up as the price falls.

${table(["price to", "depth", "pool's fee", "others' volume", "room", "long brings", "short brings", "pool's fees", "he keeps", "room before", "he kept before"],
  [1.5, 2, 3, 10].flatMap((k) => ([[2e6, 1], [m1, 25], [D, 25], [18.2e6, 25]] as const).flatMap(([d, f]) => [0, others(d)].map((v) => { const r = capOf(d, f, v), b = before(d, f, v), c = cost(d, f, k); return [`${k} times`, usd(d), `${f} bp`, said(v), usd(r), usd(r * up(k)), usd(r * back(k)), usd(c), usd(r * both(k) - c), usd(b), usd(b * both(k) - c)]; }))))}

For a dollar of room: ${[1.5, 2, 3, 10].map((k) => `${both(k).toFixed(2)} at ${k} times`).join(", ")}.

## 2. The same push by somebody who holds positions from before
He filled a long and a short, one in each of two seats, when the price was lower. The price then went to m times that without him. Both are worth m times what they were, and the room does not bind them. He closes the short, doubles the price, closes the long, and goes short on the way back as in 1. The depth has gone with the root of the price.

${table(["price went to, without him", "depth then", "others' volume", "room then", "room now", "each side is worth", "from us", "times the room now", "pool's fees", "he keeps"],
  ([[D, others(D)], [m1, 0]] as const).flatMap(([d, v]) => [1, 1.5, 2, 2.5, 3, 5, 10].map((m) => { const r0 = capOf(d, 25, v), now = d * sqrt(m), r1 = capOf(now, 25, v && others(now)), w = held(r0, r1, m, 2), c = cost(now, 25, 2); return [`${m} times`, usd(d), said(v), usd(r0), usd(r1), usd(m * r0), usd(w), (w / r1).toFixed(2), usd(c), usd(w - c)]; })))}

On the program files (controller 9db90da0, signed limit $20,000, council rw-room657-1230-r2, \`prepush.out\`; what the pool lost, sides of $19,900):

${table(["", "our pool", "way up", "way back", "together", "times the limit"], [["empty hands", "$1,000,000", usd(19_930), usd(13_073), usd(33_003), (33_003 / R).toFixed(2)], ["both sides from before, price at 2.5 times", "$1,000,000", usd(49_794), usd(13_027), usd(62_821), (62_821 / R).toFixed(2)], ["the same, way up only", "$300,000", usd(49_794), "not run", "", ""]])}

## 3. Another share of the depth instead of 0.11 %, no volume part
${usd(m1)} of depth at 25 bp, push as in 1, from empty hands. Below the multiple in the second column the sum is negative.

${table(["share of the depth", "positive from", ...[1.5, 2, 3, 5, 10].map((k) => `${k} times`)], [0.0011, 0.00053, 0.0005, 0.0004, 0.0003].map((s) => [`${+(100 * s).toFixed(3)} %`, `${from((k) => s * both(k) - cost(1, 25, k))} times`, ...[1.5, 2, 3, 5, 10].map((k) => usd(s * m1 * both(k) - cost(m1, 25, k)))]))}

## 4. Other ways on the same push
A doubling at 25 bp unless it says otherwise. "$1m": no volume, a room of ${usd(own1)}. "$9.1m": others' volume, a room of ${usd(R)}.

${table(["way", "$1m", "$9.1m"], [
    ["as in 1", usd(own1 * both(2) - cost(m1, 25, 2)), usd(R * both(2) - cost(D, 25, 2))],
    ["down first (short), then up again (long)", usd(downFirst(m1, 25, 0, 2)), usd(downFirst(D, 25, others(D), 2))],
    ["the token's pool holds nothing further than 25 % from the price, so past that the push is free", usd(own1 * both(2) - costNarrow(m1, 25, 2)), usd(R * both(2) - costNarrow(D, 25, 2))],
    ["the liquidity in the token's pool is his, or something else pays for the push (a perp elsewhere, tokens that he sells anyway)", usd(own1 * both(2)), usd(R * both(2))],
    ["all that he pays us comes back to him (creator's share, stake)", usd(own1 * (both(2) + OPEN * (2 + log(2))) - cost(m1, 25, 2)), usd(R * (both(2) + OPEN * (2 + log(2))) - cost(D, 25, 2))],
    ["the last two together", usd(own1 * (both(2) + OPEN * (2 + log(2)))), usd(R * (both(2) + OPEN * (2 + log(2))))],
    ["three times the price, and the pool is empty past 25 %", usd(own1 * both(3) - costNarrow(m1, 25, 3)), usd(R * both(3) - costNarrow(D, 25, 3))],
    ...[2, 3].map((n) => [`${n} markets of ours on the same token, each with the whole room`, usd(n * own1 * both(2) - cost(m1, 25, 2)), usd(n * R * both(2) - cost(D, 25, 2))]),
    ...[0.5, 1].map((s) => [`${100 * s} % of our pool is his`, usd((1 - s) * own1 * both(2) - cost(m1, 25, 2)), usd((1 - s) * R * both(2) - cost(D, 25, 2))]),
  ])}

## 5. Volume is paid once and counts for 24 hours
He trades 2.2 times the depth with himself and pays the pool's fee on it. The push of the day after which that has brought more than it cost:

${table(["pool's fee", "1.5 times the price", "doubled", "three times"], [1, 16, 25].map((f) => [`${f} bp`, ...[1.5, 2, 3].map((k) => `number ${pays(f, k)}`)]))}

One push alone: from ${from((k) => S * both(k) - (V * 25) / 1e4)} times the price on (25 bp).
What one doubling brings with volume of his own, the best of 121 volumes from $1,000 to $1,000,000,000, its fees taken off:

${table(["depth", "pool's fee", "before", "now", "now, without his volume"], [1, 25].flatMap((f) => [50e3, 400e3, 2e6].map((d) => [usd(d), `${f} bp`, usd(ownVolume(before, d, f)), usd(ownVolume(capOf, d, f)), usd(capOf(d, f, 0) * both(2) - cost(d, f, 2))])))}

A doubling each half hour or quarter of an hour, a whole day, by the code of the room; the only volume is that of the pushes:

${table(["every", "depth", "pushes", "the first keeps", "the last keeps", "together"], [30, 15].flatMap((every) => [m1, D].map((d) => { const x = day(d, 25, 2, every); return [`${every} min`, usd(d), x.n, usd(x.first), usd(x.last), usd(x.sum)]; })))}

## 6. Silence
A room of $2,100; then no provider answers, then two do again. The room by the code:

${table(["silent for", "after 1 minute", "1 hour", "5 hours", "10 hours"], [0, 30, 58, 59, 90].map((s) => [`${s} min`, ...[1, 60, 300, 600].map((x) => usd(afterSilence(s, x)))]))}

## 7. What #657 changed
${table(["", "room before", "room now"], [
    ["$100 left in a pool of 25 bp, $40m traded in the last 24 hours", usd(before(100, 25, 40e6)), cents(capOf(100, 25, 40e6))],
    ["$50,000 at 1 bp, $10m of volume (its fees: $1,000)", usd(before(50e3, 1, 1e7)), cents(capOf(50e3, 1, 1e7))],
    ["$2,000,000 at 1 bp, others' volume", usd(before(2e6, 1, others(2e6))), usd(capOf(2e6, 1, others(2e6)))],
    ["$631,000 in a Meteora DAMM v2 pool whose fee fell from 99 % to 1 %, $256,000 of volume (1WIN; the fee was read as none before)", usd(before(631e3, 0, 256e3)), usd(capOf(631e3, 100, 256e3))],
    ["the same with $40m of volume", usd(before(631e3, 0, 40e6)), usd(capOf(631e3, 100, 40e6))],
    ["$1,000,000 at 25 bp, others' volume", usd(before(m1, 25, others(m1))), usd(capOf(m1, 25, others(m1)))],
  ])}
`;
}

/** what recorded tokens keep of their room */
function honest(tokens: string) {
  const say = (s = "") => console.log(s);
  const T = JSON.parse(readFileSync(tokens, "utf8")) as { read: [string, number, number, number][]; busy: [number, number][] }, mid = (l: number[]) => l.sort((a, b) => a - b)[Math.floor(l.length / 2)]!, less = T.busy.filter(([d, v]) => capOf(d, 25, v) < 0.995 * before(d, 25, v)), small = T.busy.filter(([d]) => d < 1e5);
  say(`Honest tokens, mainnet limits. ${T.read.length} read from the chain on 26 Dec, ${T.read.filter(([, d, f, v]) => capOf(d, f, v) >= 0.995 * before(d, f, v)).length} keep all`);
  for (const [n, d, f, v] of T.read) if (capOf(d, f, v) < 0.995 * before(d, f, v)) say(`  ${n}: ${usd(d)} at ${f} bp, traded ${(v / d).toFixed(1)} times over in a day: ${usd(before(d, f, v))} to ${usd(capOf(d, f, v))}`);
  say(`  ${T.busy.length} busy tokens of 30 Dec, fee taken as 25 bp: ${T.busy.length - less.length} keep all, ${less.length} lose, the deepest of them ${usd(max(...less.map(([d]) => d)))}, the least traded ${min(...less.map(([d, v]) => v / d)).toFixed(1)} times over; ${small.length} of $25,000 to $100,000: median ${usd(mid(small.map(([d, v]) => before(d, 25, v))))} to ${usd(mid(small.map(([d, v]) => capOf(d, 25, v))))}`);
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) { if (process.argv[2]) honest(process.argv[2]); else process.stdout.write(examples()); }
