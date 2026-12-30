// push.mts ROOT : what one push brings at the best, nobody trading against it: push the pools by 5 to 100 %, wait for the mark, close at 1.1 % of the position, sell back (the same sum as `best` in room-volume.test.ts).
// `others`: the volume is made by others and costs him nothing. `own`: he makes it himself and pays the fees. Before = own + 0.05 % of the volume, no tie (room.ts of f60117b7)
import { pathToFileURL } from "node:url";
const { capOf } = await import(pathToFileURL(`${process.argv[2]}/src/lean/price/room.ts`).href);
const MOVES = Array.from({ length: 20 }, (_, i) => 0.05 * (i + 1)), old = (d: number, f: number, v: number) => Math.min(20_000, 0.0011 * Math.min(1, f / 25) * d + 0.0005 * v);
const best = (room: number, d: number, f: number) => Math.max(0, ...MOVES.map((m) => room * (m - 0.011) - (d * (Math.sqrt(1 + m) - 1) * f) / 1e4));
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`, DEPTHS = [25e3, 100e3, 500e3, 1e6, 2e6, 5e6, 9.1e6, 20e6, 50e6], TIMES = [0, 0.5, 1, 2.2, 5, 20];
for (const f of [1, 4, 16, 25, 100]) {
  console.log(`\nfee ${f} bp, volume made by others, 2.2 times the depth or more in a day (the volume part is then as large as it can be)`);
  for (const d of DEPTHS) { const v = 2.2 * d, all = TIMES.map((x) => best(capOf(d, f, x * d), d, f)); console.log(`  depth ${usd(d).padStart(12)}: room now ${usd(capOf(d, f, v)).padStart(8)}, before ${usd(old(d, f, v)).padStart(8)}; one push brings now ${usd(best(capOf(d, f, v), d, f)).padStart(8)}, before ${usd(best(old(d, f, v), d, f)).padStart(8)}; over volumes of 0 to 20 times the depth, now min ${usd(Math.min(...all))} max ${usd(Math.max(...all))}, before max ${usd(Math.max(...TIMES.map((x) => best(old(d, f, x * d), d, f))))}`); }
}
let most = -Infinity, at = "", was = -Infinity, wasAt = "", more = 0, n = 0;
for (let i = 0; i <= 120; i++) for (const f of [0.5, 1, 2, 4, 8, 16, 25, 30, 100]) for (let j = 0; j <= 80; j++) {
  const d = 10 ** (3 + (5 * i) / 120), v = 10 ** (2 + (8 * j) / 80), cost = (v * f) / 1e4, a = best(capOf(d, f, v), d, f), b = best(old(d, f, v), d, f), alone = best(capOf(d, f, 0), d, f); n++;
  if (a > b + 1e-6) more++;
  if (a - cost > Math.max(most, alone) && a - cost > alone + 0.01) { most = a - cost; at = `depth ${usd(d)}, ${f} bp, volume ${usd(v)}: ${usd(a - cost)}, without the volume ${usd(alone)}`; }
  if (b - cost > was && b - cost > alone + 0.01) { was = b - cost; wasAt = `depth ${usd(d)}, ${f} bp, volume ${usd(v)}: ${usd(b - cost)}, without the volume ${usd(alone)}`; }
}
console.log(`\ngrid of ${n} points (depth $1,000 to $100m, fee 0.5 to 100 bp, volume $100 to $10bn): a push brings more than before at ${more} of them`);
console.log(`volume that he makes himself and pays in full, where it brings more than no volume: now ${at || "nowhere"}; before ${wasAt || "nowhere"}`);
