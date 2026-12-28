/** Is each empty market's turn before its mark is half of its life old? conv-idle.ts <markets> <perMin> <slots>. All marks are first set by hand to different ages, so that it needs no long start */
import { U } from "../../rewrite/e2e/world.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";
const [n, perMin, slots] = process.argv.slice(2).map(Number) as [number, number, number], s = new Sim(33), { w } = s; s.slotMs = [240, 240];
await s.market("T0", 50_000); const feeds = [1, 2, 3].map((i) => w.pushFeed(`F${i}`, U)), l = Array.from({ length: n }, (_, i) => w.launchUser(feeds[i % 3]!));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); const t = process.hrtime.bigint();
let priced = -1; for (let at = 0; at < slots; at += 100) { await s.run(100); const none = l.filter((x) => w.M(x.market).markPrice === 0n).length; if (!none && priced < 0) priced = at + 100; if (at % 500 === 400 || at + 100 >= slots) { const m = l.map((x) => w.M(x.market)).filter((x) => x.markPrice > 0n), old = Math.max(...m.map((x) => (Number(w.slot) - Number(x.lastOracleSlot)) / Number(x.maxStaleness))); console.log(`${n} markets ${perMin}/min slot +${at + 100}: ${none} without a price, oldest mark ${(old * 100).toFixed(0)} % of its life (${m[0]?.maxStaleness}); looks ${(k.facts() as any).looks ?? ""}; real ${Number((process.hrtime.bigint() - t) / 1_000_000_000n)} s`); } }
process.exit(0);
