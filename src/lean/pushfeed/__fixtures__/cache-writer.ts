// Child process of source-cache.test.ts: hammers the shared cache dir like one of six pusher processes. argv: dir, worker id, rounds. Prints one JSON line.
import { SourceCache } from "../sources/cache.ts";

const [dir, wid, rounds] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4])];
const cache = new SourceCache(dir);
const ids = ["coingecko:solana", "jupiter-v3:m1"];
let missesAfterOwnWrite = 0;
for (let i = 0; i < rounds; i++) {
  for (const id of ids) {
    cache.store(id, { price: 1000 + wid, time: 1_800_000_000 + i }, 1_800_000_000_000 + i);
    // the file exists from our first store on: a reader must never see it missing or torn, whoever else is renaming over it
    if (!cache.read(id)) missesAfterOwnWrite++;
  }
}
console.log(JSON.stringify({ wid, missesAfterOwnWrite }));
