/** table 3: seats near their line on a market with a long price life, real programs */
import { missingPush, USER_TERMS } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { standing } from "../work.js";
import { Sim } from "./sim.js";
const T = { skip: missingPush, timeout: 290_000 };
for (const floor of [80_000]) for (const seed of [31]) for (const step of [0.0008, 0.0014]) test(`row ${floor} ${seed} ${step}`, T, async () => {
  const terms = { ...USER_TERMS }; Object.assign(USER_TERMS, { maxStaleness: 9_000n, fundingCfg: (3_600n << 48n) | (5n << 32n) }); try {
    const s = new Sim(seed); s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), l = [2_300, 2_350, 2_400, 2_500, 2_600, 2_700].map((bps) => s.sit(p, 300, true, bps)); s.sit(p, 1_500, false, 9_000); s.saver([s.node()], { perMin: 240 }); s.floor = floor; await s.run(300);
    let px = 1, most = 0; const under = new Map<number, number>(), last: number[] = []; s.each.push((slot) => { if (slot % 20 === 0) s.price(p, (px *= slot % 40 === 0 ? 1 - step : 1 + step * 0.36)); const m = s.w.M(p.l.market); for (const [i, x] of l.entries()) if (s.open(x)) last[i] = standing(s.w.P(x), m, null) ?? 0; for (const [i, x] of l.entries()) if (s.open(x) && (standing(s.w.P(x), m, null) ?? 1e9) < 1_000) { const n = (under.get(i) ?? 0) + 1; under.set(i, n); most = Math.max(most, n); } });
    await s.run(12_000); const paid = s.savers[0].paid(); console.log(`T3 ${process.env.WHICH} floor ${floor} seed ${seed} step ${step}: price ${px.toFixed(3)} mark ${(Number(s.w.M(p.l.market).markPrice) / 1e6).toFixed(3)}, closed ${l.filter((x) => !s.open(x)).length} of 6, under their line at most ${most} slots (${[...under.values()].join(",")}), standing before the end (1000 = the line) ${last.map((n) => n.toFixed(0)).join(",")}, fees offered above the lowest: ${s.lines.length}, sent ${s.savers[0].is.is[0].sends.sent}, over ${paid.over.toFixed(5)}, conserved ${s.w.conserved()}`);
  } finally { Object.assign(USER_TERMS, terms); }
});
