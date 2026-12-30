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
// longer pushes. The mark follows by 10 % a minute, so a price of 2 times takes 7 minutes, 3 times 12, 5 times 17, 10 times 24, held against everybody
const upTo = (room: number, d: number, f: number, max: number) => Math.max(0, ...Array.from({ length: 200 }, (_, i) => (max * (i + 1)) / 200).map((m) => room * (m - 0.011) - (d * (Math.sqrt(1 + m) - 1) * f) / 1e4));
console.log("\nlonger pushes, 25 bp, volume made by others, 2.2 times the depth");
for (const max of [1, 2, 4, 9]) for (const d of [1e6, 9.1e6]) console.log(`  price up to ${max + 1} times, depth ${usd(d)}: now ${usd(upTo(capOf(d, 25, 2.2 * d), d, 25, max))}, before ${usd(upTo(old(d, 25, 2.2 * d), d, 25, max))}, with no volume at all ${usd(upTo(capOf(d, 25, 0), d, 25, max))}`);
let n = 0, higher = 0; const pays = new Map<number, string>(), was = new Map<number, string>(), top = new Map<number, number>(), topWas = new Map<number, number>();
for (let i = 0; i <= 60; i++) for (const f of [0.5, 1, 2, 4, 8, 16, 25, 30, 100]) for (let j = 0; j <= 60; j++) {
  const d = 10 ** (3 + (5 * i) / 60), v = 10 ** (2 + (8 * j) / 60), cost = (v * f) / 1e4, now = capOf(d, f, v), then = old(d, f, v), none = capOf(d, f, 0); n++; if (now > then * (1 + 1e-12)) higher++;
  for (const max of [1, 2, 4, 5, 6, 9]) {
    const alone = upTo(none, d, f, max), a = upTo(now, d, f, max) - cost, b = upTo(then, d, f, max) - cost, say = (x: number) => `depth ${usd(d)}, ${f} bp, volume ${usd(v)}: ${usd(x)}, without the volume ${usd(alone)}`;
    if (a > alone + 0.01 && a - alone > (top.get(max) ?? 0)) { top.set(max, a - alone); pays.set(max, say(a)); } if (b > alone + 0.01 && b - alone > (topWas.get(max) ?? 0)) { topWas.set(max, b - alone); was.set(max, say(b)); }
  }
}
console.log(`\ngrid of ${n} points (depth $1,000 to $100m, fee 0.5 to 100 bp, volume $100 to $10bn): the room is higher than before at ${higher} of them, so no push of any length brings more than before`);
for (const max of [1, 2, 4, 5, 6, 9]) console.log(`volume that he makes himself and pays in full, price up to ${max + 1} times, where it brings most over no volume: now ${pays.get(max) ?? "nowhere"}; before ${was.get(max) ?? "nowhere"}`);
