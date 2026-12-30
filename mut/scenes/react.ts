/** react.ts CAP SEED : how many slots after its price the mark moves, 24 times at different moments */
import { USER_TERMS } from "../../rewrite/e2e/pushworld.js"; import { parseRelayCfg } from "../../rewrite/vendor/companions/feedrelay.js";
const [cap, seed] = process.argv.slice(2).map(Number); Object.assign(USER_TERMS, { maxStaleness: 9_000n, fundingCfg: cap ? (3_600n << 48n) | (BigInt(cap) << 32n) : 0n });
const { Sim, crankOf } = await import("./sim.js"); const s = new Sim(seed); s.slotMs = [300, 300]; const p = await s.market("T0", 50_000); s.sit(p, 300, true, 9_000); s.sit(p, 300, false, 9_000); s.sit(p, 40, true, 9_000);
const m = () => s.w.M(p.l.market); let x = 1, by = 150; s.each.push((slot) => { if (slot % (by || 40) === 0) s.price(p, x); if (by && slot % by === 0) s.w.send([crankOf(s.w, p.l)]); });
await s.run(26_000); by = 0; const carry = () => parseRelayCfg(Buffer.from(s.w.get(p.l.relay)!.data)).fundCarry; s.saver([s.node()]); const out: number[] = [], ages: number[] = [];
for (let i = 0; i < 24; i++) { await s.run(210 + ((i * 37) % 61)); const was = m().markPrice; ages.push(s.w.slot - Number(m().lastOracleSlot)); x = i % 2 ? 1 : 1.005; s.price(p, x); out.push(await s.run(200, () => m().markPrice !== was)); await s.run(60); }
const o = [...out].sort((a, b) => a - b); console.log(`cap ${cap} seed ${seed}: median ${o[12]}, mean ${(o.reduce((a, b) => a + b) / 24).toFixed(1)}, most ${o[23]} | ${out.join()} | age before ${ages.slice(0, 8).join()} | premium ${m().premiumEwma - (1n << 62n)} carry ${carry()} | sent ${s.savers[0].is.sends.sent}`); process.exit(0);
