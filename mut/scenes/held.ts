/** held.ts N SLOTS SEED WHO [LIFE] : N quiet markets with both sides open on the terms of the live ones (funding cap 5 bps, base 0, limit 9,000). How often is a price stamp sent, what does it cost, when does it land? */
import { USER_TERMS } from "../../rewrite/e2e/pushworld.js"; import { Helper } from "../helper.js"; import { parseRelayCfg } from "../../rewrite/vendor/companions/feedrelay.js";
const [n, slots, seed] = process.argv.slice(2, 5).map(Number), who = process.argv[5] ?? "saver", life = BigInt(process.argv[6] ?? 9_000), cap = BigInt(process.argv[7] ?? 5), warm = Number(process.argv[8] ?? 0);
Object.assign(USER_TERMS, { maxStaleness: life, fundingCfg: cap ? (3_600n << 48n) | (cap << 32n) : 0n });
const { Sim, crankOf } = await import("./sim.js"); const s = new Sim(seed), l: any[] = [];
for (let i = 0; i < n; i++) { const p = await s.market(`T${i}`, 50_000); s.sit(p, 300, true, 9_000); s.sit(p, 300, false, 9_000); s.sit(p, 40, true, 9_000); l.push(p); }
s.each.push((slot) => { if (slot % 40 === 0) for (const p of l) s.price(p, 1); });
const z: any[] = []; if (who !== "helper") z.push(s.saver([s.node()], { perMin: 120 })); if (who !== "saver") z.push(s.saver([s.node()], { perMin: 60, as: Helper as any }));
const M = (p: any) => s.w.M(p.l.market); /* (quiet for long enough that the premium has died away) */ if (warm) await s.run(warm);
const k0 = z.map((x) => x.sends.sent), t0 = s.t, at0 = s.w.slot, was = l.map((p) => Number(M(p).lastOracleSlot)), gaps: number[] = []; let held = 0;
s.each.push((slot) => l.forEach((p, i) => { const a = Number(M(p).lastOracleSlot); if (a !== was[i]) { gaps.push(a - was[i]); was[i] = a; } if (slot - a > 1_200) held++; }));
await s.run(slots); const min = (s.t - t0) / 60_000, sent = z.map((x, i) => x.sends.sent - k0[i]), carry = l.map((p) => { const r = parseRelayCfg(Buffer.from(s.w.get(p.l.relay)!.data)); return `${r.fundCarry}`; });
gaps.sort((a, b) => a - b); console.log(`${n} markets, ${who}, limit ${life}, cap ${cap}, after ${warm} quiet slots: ${sent.join(" + ")} transactions in ${s.w.slot - at0} slots (${min.toFixed(0)} min), ${(sent.reduce((a, b) => a + b, 0) / min).toFixed(1)} a minute; ${gaps.length} stamps landed, gap median ${gaps[gaps.length >> 1]}, most ${gaps.at(-1)}; market-slots older than 1,200: ${held}; premium ${l.slice(0, 3).map((p) => M(p).premiumEwma - (1n << 62n)).join()}, carry ${carry.slice(0, 3).join()}`);
process.exit(0);
