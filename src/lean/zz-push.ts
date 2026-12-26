import { play, BEGIN, second } from "./zz-risk-play.ts";
// m0 has two pools: a large one ($20,000 a side, pool 0) and a small one ($6,000 a side, pool 2). From 60 s on the small one is pushed 10 % up. Rule 2: no price (they are 10 % apart). Rule 3: the small one alone gives none
const F = BEGIN + 60_000, B = 20_000_000_000n, S = 6_000_000_000n;
const run = async (what: string, pos: (t: number) => boolean, push: number, perSec: number) => { let wrong = 0, most = 0, first = 0, prices = 0; const secs = 160, runs: number[] = []; let lastT = 0;
  const x = await play({ secs, markets: 10, mixed: true, perSec, on: 1, open: true, nodes: [{ rtt: 60 }, second], spacing: () => 64, pxOf: (i, t) => (i === 2 && t >= F ? push : 1), liq: (i, t) => i === 0 ? { L: B + (pos(t) ? B : 0n), ticks: pos(t) ? [[0, B], [64, -B]] : [] } : i === 2 ? { L: S, ticks: [] } : { L: 10n ** 13n, ticks: [] },
    seen: (t, k) => { if (k.m !== "m0" || t < F + 1000) return; prices++; const off = Number(k.px) / 1e6 / 1.0012 - 1; if (off > 0.02) { if (!first) first = t; wrong++; most = Math.max(most, off); lastT = t; } } });
  console.log(what, JSON.stringify({ ordersPerSec: perSec, pricesOfM0AfterThePush: prices, ofThemOver2pctOff: wrong, mostOffPct: +(100 * most).toFixed(1), firstAfterS: first ? (first - F) / 1000 : null, lastAfterS: lastT ? (lastT - F) / 1000 : null })); };
for (const r of [0, 1, 3]) { await run("control: small pool pushed, no position", () => false, 1.1, r); await run("control: position taken out, small pool not pushed", (t) => t < F, 1, r); await run("position of $64 taken out once and small pool pushed", (t) => t < F, 1.1, r); }
await run("position in 1.5 s, out 4.5 s, small pool pushed", (t) => t > F && (t - F) % 6000 < 1500, 1.1, 0);
