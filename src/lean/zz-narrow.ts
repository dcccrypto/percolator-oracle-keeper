import { play, show, BEGIN, second } from "./zz-risk-play.ts";
// pool 1 = m0's only pool: $20,000 a side over all prices ($40,000 depth). A stranger puts in and takes out ONE position over one step of 0.64 % around the price
const R = 20_000_000_000n; const PART = Number(process.argv[2] ?? 1), P = BigInt(Math.round(Number(R) * PART));
const cost = (Number(P) * (Math.sqrt(1.0001 ** 64) - 1)) / 1e6;
const run = async (what: string, on: (t: number) => boolean, o: any = {}) => {
  const caps: [number, number][] = []; let prev = BEGIN + 15_000, holes: string[] = [];
  const x = await play({ secs: o.secs ?? 200, markets: 10, perSec: o.perSec ?? 0, open: true, nodes: [{ rtt: 60 }, second], spacing: () => 64, orderIf: o.orderIf, on: o.on,
    liq: (i, t) => i !== (o.pool ?? 0) ? { L: 10n ** 13n, ticks: [] } : { L: R + (on(t) ? P : 0n), ticks: on(t) ? [[0, P], [64, -P]] : [] },
    seen: (t, k) => { if (k.m !== "m0" || t < BEGIN + 15_000) return; if (t - prev > 4_000) holes.push(`${((prev - BEGIN) / 1000).toFixed(0)}-${((t - BEGIN) / 1000).toFixed(0)}s`); prev = t; caps.push([t, Number(k.capUsd) / 1e6]); } });
  if (BEGIN + (o.secs ?? 200) * 1000 - prev > 4000) holes.push(`${((prev - BEGIN) / 1000).toFixed(0)}s-end`);
  const cs = caps.map((c) => c[1]); console.log(what, JSON.stringify({ strangerPutsInUsd: +cost.toFixed(0), capFirst: cs[0], capLeast: Math.min(...cs), capLast: cs.at(-1), noPriceForM0: holes }), show(x));
};
const base = BEGIN + 40_000;
await run("control: nothing put in", () => false);
await run("position in for 40 s, then out for good", (t) => t > base && t < base + 40_000);
await run("in 7 s, out 7 s, over and over", (t) => t > base && Math.floor((t - base) / 7_000) % 2 === 0);
await run("control: 4 orders a second on markets 0-9, nothing put in", () => false, { perSec: 4 });
await run("in 40 s then out for good, while 4 orders a second come on markets 0-9", (t) => t > base && t < base + 40_000, { perSec: 4, secs: 420 });
console.log("--- faster than 5 s, no orders at all");
const fast = (a: number, b: number, n = 1e9) => (t: number) => t > base && Math.floor((t - base) / (a + b)) < n && (t - base) % (a + b) < a;
await run("in 3 s, out 3 s, over and over", fast(3000, 3000));
await run("in 1.5 s, out 4.5 s, over and over", fast(1500, 4500));
await run("the same, 1 order a second on markets 0-9", fast(1500, 4500), { perSec: 1 });
await run("control for it: nothing put in, 1 order a second", () => false, { perSec: 1 });
await run("the same, 2 orders a second on markets 0-9", fast(1500, 4500), { perSec: 2 });
await run("control for it: nothing put in, 2 orders a second", () => false, { perSec: 2 });
