import { play, show, BEGIN, second } from "./zz-risk-play.ts";
// ONE wrong word (a slot number far ahead) from node 2's websocket, everything else is right. When: the k-th word that the process hears
for (const dup of [1, 3]) for (const k of [0, 1, 2, 3, 5]) for (const ahead of [0, 1000, 1000000]) { if (ahead === 0 && k) continue; let n = -1, ticks = 0;
  const x = await play({ secs: 60, markets: 10, perSec: 2, dup, roundFrom: BEGIN + 2500, nodes: [{ rtt: 60, ws: (t) => t >= BEGIN + 1050 }, { ...second, ws: (t) => t >= BEGIN + 1000 }], wsNames: (i, s) => { n++; return n === k ? s + ahead : s; }, seen: () => { ticks++; } });
  console.log(ahead ? `word ${k + 1} is ${ahead} slots ahead` : "control: no wrong word", JSON.stringify({ dup, ticks }), show(x), [...new Set(x.logs)].slice(0, 3).join(" | ")); }
