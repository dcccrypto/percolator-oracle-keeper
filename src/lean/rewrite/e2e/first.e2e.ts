import { World, U } from "./world.js";
const w = new World(); const btc = w.feed("BTC", 100_000n * U);
const l = w.launch(btc); const t = w.taker(10_000n * U); const k = w.keeper({ takers: [t.pfl] });
const ms = await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n);
console.log("priced after", ms, w.M(l.market).markPrice, w.landed.map((x) => [x.ops, x.err, x.cu, x.bytes]));
console.log(w.lines.join("\n")); console.log(JSON.stringify(k.health(), null, 1));
