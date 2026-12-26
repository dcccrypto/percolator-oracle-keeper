import { play, show, BEGIN, second } from "./zz-risk-play.ts";
// $200,000 a side over all prices. A stranger's one-step position worth 0.8 of the pool's liquidity comes and goes for 90 s, then never again. What is the room of the day afterwards?
const R = 200_000_000_000n, P = (R * 8n) / 10n, base = BEGIN + 80_000, cost = (Number(P) * (Math.sqrt(1.0001 ** 64) - 1)) / 1e6;
const run = async (what: string, on: (t: number) => boolean, perSec = 0) => { const c: [number, number][] = [];
  const x = await play({ secs: 400, markets: 10, perSec, open: true, nodes: [{ rtt: 60 }, second], spacing: () => 64, liq: (i, t) => i ? { L: 10n ** 13n, ticks: [] } : { L: R + (on(t) ? P : 0n), ticks: on(t) ? [[0, P], [64, -P]] : [] }, seen: (t, k) => { if (k.m === "m0") c.push([t, Number(k.capUsd) / 1e6]); } });
  const f = (a: number, b: number) => c.filter((y) => y[0] >= BEGIN + a * 1e3 && y[0] < BEGIN + b * 1e3).map((y) => Math.round(y[1])); console.log(what, JSON.stringify({ strangerPutsInUsd: Math.round(cost), roomBefore: Math.min(...f(15, 80)), leastDuring: Math.min(...f(80, 170)), fourMinutesLater_most: Math.max(...f(300, 400)) }), show(x)); };
await run("control", () => false); const on = (t: number) => t > base && t < base + 90_000 && (t - base) % 6000 < 1500;
await run("in 1.5 s, out 4.5 s, 15 times", on); await run("control, 2 orders a second", () => false, 2); await run("the same, 2 orders a second", on, 2);
// one honest LP takes out ONE such position, once
await run("an LP takes one position out, once, 2 orders a second", (t) => t < base, 2); await run("the same, 4 orders a second", (t) => t < base, 4); await run("its control: he never had it, 4 orders a second", () => false, 4);
