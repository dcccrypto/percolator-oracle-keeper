/** see-prices.ts [SECONDS] : the pusher's own price of BTC, ETH and SOL from the public exchange streams, and how often it moves. Reads only. */
import { PriceBook, connectVenues } from "../../src/lean/price-stream.ts";
const S = Number(process.argv[2] ?? 12), b = new PriceBook(), n: Record<string, number> = {}; b.onChange((x) => (n[x] = (n[x] ?? 0) + 1));
const c = connectVenues(b, ["BTC", "ETH", "SOL"], { log: console.log });
setTimeout(() => { for (const x of ["BTC", "ETH", "SOL"]) { const q = b.quote(x); console.log(x, q ? `${Number(q.price) / 1e6}, heard ${Date.now() - q.seenMs} ms ago` : "no price", `${n[x] ?? 0} changes in ${S} s`); } c.stop(); process.exit(0); }, S * 1000);
