// two climb old slots in the stop, for one of them new, the third silent or wrong: who counts?
import { again, at, behind, goesOn, who, two, type Says } from "../../src/lean/price/corpus/ways.ts";
const c = { stop: 1_800, ms: 400 }, real = at(c), silent: Says = (s) => (s < -200 ? real(s) : null);
const own = (n: number) => again(real, 10, 700, n), from = (n: number, up: number): Says => (s) => real(s)! - Math.max(0, n - Math.max(0, Math.floor((s - up) * 1)));
const say = (what: string, says: [Says, Says, Says]) => { const g = [...who(says, { to: 1_990 })], x = g.filter(([s, m]) => s >= 80 && s < 1_855 && two(m)); console.log(`${what}: ${x.length} s with two, from ${x[0]?.[0] ?? "-"} to ${x.at(-1)?.[0] ?? "-"}; back at ${g.find(([s, m]) => s > 1_855 && two(m))?.[0]}`); };
for (const n of [200, 1_450]) for (const m of [60, 300, 1_450]) for (const up of [600, 750]) for (const [w, p2] of [["silent", silent], ["right", real], ["goes on", goesOn(c)], ["old", (s: number) => (s < 0 ? real(s) : goesOn(c)(s)! - 1_450)]] as [string, Says][]) say(`1 climbs ${n} of its own, 3 was ${m} behind and catches up from ${up}, 2 ${w}`, [own(n), p2, from(m, up)]);
for (const [w, p2] of [["silent", silent], ["goes on", goesOn(c)]] as [string, Says][]) say(`both climb 1,450 of their own, 2 ${w}`, [own(1_450), p2, own(1_450)]);
