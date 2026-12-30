// push.mts ROOT : the whole grid of depth, fee and volume: is the room anywhere higher than by the rule before
import { pathToFileURL } from "node:url";
const { capOf } = await import(pathToFileURL(`${process.argv[2]}/src/lean/price/room.ts`).href), { before } = await import(pathToFileURL(`${process.argv[2]}/scripts/room-figures.ts`).href);
let n = 0, higher = 0, lower = 0;
for (let i = 0; i <= 60; i++) for (const f of [0.5, 1, 2, 4, 8, 16, 25, 30, 100]) for (let j = 0; j <= 60; j++) {
  const d = 10 ** (3 + (5 * i) / 60), v = 10 ** (2 + (8 * j) / 60), now = capOf(d, f, v), then = before(d, f, v); n++; if (now > then * (1 + 1e-12)) higher++; if (now < then * (1 - 1e-12)) lower++;
}
console.log(`\nGrid of ${n.toLocaleString("en-US")} points (depth $1,000 to $100m, fee 0.5 to 100 bp, volume $100 to $10bn), the same depth and fee: the room is higher than before at ${higher}, lower at ${lower}`);
