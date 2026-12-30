// push.mts ROOT : the whole grid of depth, fee and volume: is the room anywhere higher than before, and from which price on does volume pay that he makes himself and pays in full
import { pathToFileURL } from "node:url";
const { capOf } = await import(pathToFileURL(`${process.argv[2]}/src/lean/price/room.ts`).href), { best, before, usd } = await import(pathToFileURL(`${process.argv[2]}/scripts/room-figures.ts`).href);
let n = 0, higher = 0; const TIMES = [1.5, 2, 3, 4, 4.5, 5, 7, 10], gain = new Map<string, [number, string]>();
for (let i = 0; i <= 60; i++) for (const f of [0.5, 1, 2, 4, 8, 16, 25, 30, 100]) for (let j = 0; j <= 60; j++) {
  const d = 10 ** (3 + (5 * i) / 60), v = 10 ** (2 + (8 * j) / 60), now = capOf(d, f, v), then = before(d, f, v); n++; if (now > then * (1 + 1e-12)) higher++;
  if (i % 3 || j % 3) continue;
  for (const k of TIMES) { const alone = best(capOf(d, f, 0), d, f, k); for (const [name, R] of [["now", now], ["before", then]] as const) { const more = best(R, d, f, k) - (v * f) / 1e4 - alone, key = `${k} ${name}`; if (more > 0.01 && more > (gain.get(key)?.[0] ?? 0)) gain.set(key, [more, `${usd(more)} more than without it, depth ${usd(d)}, ${f} bp, volume ${usd(v)}`]); } }
}
console.log(`\n8. Grid of ${n.toLocaleString("en-US")} points (depth $1,000 to $100m, fee 0.5 to 100 bp, volume $100 to $10bn): the room is higher than before at ${higher}`);
for (const k of TIMES) console.log(`  own volume paid in full, one push, price up to ${k} times: now ${gain.get(`${k} now`)?.[1] ?? "pays nowhere"}; before ${gain.get(`${k} before`)?.[1] ?? "pays nowhere"}`);
