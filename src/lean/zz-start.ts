import { play, show, BEGIN, second } from "./zz-risk-play.ts";
// two healthy-speed nodes; node 2's state and news are `lag` ms old for the whole run (or until heal); who is heard first at the start of the process is the race of two websockets
const run = async (what: string, lag: number, firstWs: 1 | 2, dup: number, heal = Infinity, mode?: any) => {
  let worst = 0, n = 0, oldTicks = 0, px = 0; const t1 = BEGIN + (firstWs === 1 ? 1000 : 1400), t2 = BEGIN + (firstWs === 2 ? 1000 : 1400);
  const x = await play({ secs: 60, markets: 10, perSec: 2, dup, roundFrom: BEGIN + 2500, nodes: [{ rtt: 60, ws: (t) => t >= t1, mode }, { ...second, late: 60, ws: (t) => t >= t2, behind: (t) => (t < heal ? lag : 0) }], wsNames: (i, s, t) => (i === 1 && t < heal ? s - Math.round(lag / 216) : s),
    seen: (t, k, over) => { n++; if (k.at > over) { oldTicks++; worst = Math.max(worst, k.at - over); } } });
  console.log(what.padEnd(58), JSON.stringify({ lagMs: lag, firstWs, dup, ticks: n, datedLaterThanTrueEnd: oldTicks, worstMs: Math.round(worst) }), show(x), x.logs.slice(0, 3).join(" | "));
};
for (const dup of [1, 3]) for (const lag of [0, 650, 1300, 2160, 4320, 60000]) for (const f of [1, 2] as const) await run(f === 1 ? "node 1 heard first" : "node 2 (behind) heard first", lag, f, dup);
await run("node 2 first, behind only for the first 10 s after BEGIN", 4320, 2, 3, BEGIN + 10_000);
