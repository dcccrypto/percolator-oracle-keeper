/** Council seat "attacker", round 3, local simulator only. A stranger lets wishes STAND that nobody can fill (his worst price never comes), again and again, spread over many healthy markets. Others want something from the helper meanwhile.
 *  attacker3-stand.ts <his seats> <markets> <rpm> <who: new|flat|known|first> <stranger: worst|none|unit> <seed> [owners]
 *  new: opens a seat and asks a slot later; flat: his seat was there without a position, he opens and asks; known: had his position long before; first: launches a market and waits for its first price */
import * as ord from "../../rewrite/vendor/companions/orders.js"; import { U } from "../../rewrite/e2e/world.js";
import { Helper } from "../helper.js"; import { Sim } from "./sim.js";
const [a, b, c, who, his, sd, N_ = "10"] = process.argv.slice(2), n = Number(a), M = Number(b), perMin = Number(c), N = Number(N_), s = new Sim(Number(sd)), { w } = s; s.slotMs = [240, 240];
const l: any[] = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 20_000)); const side = (i: number) => i % (2 * M) < M;
const them = Array.from({ length: n }, (_, i) => ({ x: s.sit(l[i % M], 20, side(i), 9_000), long: side(i) })), base = Array.from({ length: M }, (_, i) => s.sit(l[i], 60, false, 9_000)); void base;
const us: any[] = Array.from({ length: N }, (_, i) => (who === "flat" || who === "known" ? s.sit(l[(i * 7) % M], 80, true, 9_000) : null)); if (who === "flat") for (const x of us) { const r = w.fill(x, false, w.P(x.pfl).legs[0].rawBasis, true); if (!r.ok || s.open(x)) throw new Error(`close ${r.code}`); }
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(300); const at = new Map<any, number>(); let asks = 0;
if (his !== "none") s.each.push((slot) => { if (slot % 5) return; for (const { x, long } of them) { if (!s.open(x) || slot - (at.get(x) ?? -1e9) <= 151) continue; const st = w.get(x.seat)!.data[6], id = { seat: x.seat, signer: x.kp.publicKey };
  if (w.send([...(st === 1 ? [ord.dropClose(x.pool.keys, id)] : []), ord.askClose(x.pool.keys, his === "unit" ? { ...id, qty: 1n } : { ...id, qty: ord.ALL, worst: long ? 1_000n * U : 1n })], [x.kp]).ok) { at.set(x, slot); asks++; } } });
await s.run(120); const took: number[] = [], from = k.asked, t0 = s.t, f = who === "first" ? w.pushFeed("NEW", U) : null;
for (let i = 0; i < N; i++) { await s.run(17 + Math.floor(s.dice() * 90)); if (f) { const y = w.launchUser(f); took.push(await s.run(400, () => w.M(y.market).markPrice > 0n)); continue; }
  let x = us[i]; if (who === "new") x = s.sit(l[(i * 7) % M], 80, true, 9_000); else if (who === "flat") { const r = w.fill(x, true, 80_000_000n); if (!r.ok) throw new Error(`open ${r.code}`); } if (who !== "known") await s.run(1);
  w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const q = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : q); }
console.log(`begun anew ${s.lines.filter((x) => /begun anew/.test(x)).length}; ${who} beside ${his} ${n} in ${M}, ${perMin}/min, seed ${sd}: ${took.filter((x) => x < (f ? 400 : 152)).length} of ${N} (${took.join(" ")}); ${asks} asks; ${(((k.asked - from) * 60_000) / (s.t - t0)).toFixed(0)} req/min; conserved ${w.conserved()} ${JSON.stringify(k.sends)} ${JSON.stringify(k.facts().closes)}`); process.exit(0);
