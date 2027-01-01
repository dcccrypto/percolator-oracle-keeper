// who pays: one ended pool, real programs; the saver of the head, of the base, or the head's with op 23 before op 22 also for the ended seats (gate)
import * as fs from "node:fs";
import { LAST, RC, ID } from "./whoids.js";
import { isOpen, mkt } from "../../rewrite/core.js";
import { unsettledPnl } from "../../rewrite/vendor/core2/index.js";
import { crankOf as _c } from "./sim.js";
const o = JSON.parse(process.argv[2]); const { Sim, Watch, crankOf } = (await import(`../../${({ head: "saver", base: "saverbase", gate: "savergate" } as any)[o.saver]}/e2e/sim.js`)) as any;
const s = new Sim(o.seed ?? 1, o.prog === "next" || o.prog === "back" ? LAST : undefined), { w } = s; s.slotMs = [400, 400];
const p = await s.market("R", o.pool), mk = () => Number(w.M(p.l.market).markPrice) / 1e6, P0 = mk(), seats: any[] = [];
const put = async (l: any[]) => { for (const [usd, buys, m] of l) { seats.push(s.sit(p, usd, buys, m)); await s.run(2); } }; await put(o.seats);
if (o.climb) for (let i = 0; i < 900 && Math.abs(mk() / (P0 * o.climb) - 1) > 0.002; i++) { s.price(p, P0 * o.climb); await s.run(6); w.send([crankOf(w, p.l)]); }
if (o.late) await put(o.late);
w.must([RC.notice(w.ids.risk_controller, { cfg: p.cfg, creator: p.l.creator.publicKey })], [p.l.creator]); await s.run(5); w.ms += (604_800 + o.day) * 1000; s.price(p, mk()); await s.run(8);
const M = () => w.M(p.l.market), full = (x: any) => s.money(x) + w.P(x.pfl).legs.filter((l: any) => isOpen(l) && mkt(l) === M().key).reduce((n: number, l: any) => n + Number(unsettledPnl(M(), l)) / 1e6, 0), f2 = (x: number) => Number(x.toFixed(2));
const val = () => ({ pool: full(p.lp), seats: seats.map(full), buffer: Number(M().buffer) / 1e6, fees: Number(M().rewardAccrued) / 1e6 }), sum = (v: any) => v.pool + v.buffer + v.fees + v.seats.reduce((a: number, b: number) => a + b, 0);
const data = ID(w.ids.risk_controller).toBase58(); let asked = 0; const also = (m: string, a: any[]) => { if (m === "getMultipleAccounts" && a[0].some((k: any) => k.toBase58() === data)) { asked++; if (o.norule === true || (o.norule && asked <= o.norule)) throw new Error("503"); } return undefined; };
let warm: any = null; if (o.warm) { (p.l.feed as any).live = false; await s.run(170); warm = s.saver([s.node({ also })]); await s.run(o.warm); (w as any).program(w.ids.risk_controller, fs.readFileSync(new URL('../../rewrite/e2e/programs/risk_controller.so', import.meta.url))); await s.run(o.gap ?? 1); (p.l.feed as any).live = true; }
const a = val(), slot0 = w.slot, m0 = mk(), W = new Watch(s, p, seats); s.price(p, m0 * o.jump);
const gone: string[] = [], was = seats.map((x) => s.open(x)), n0 = w.landed.length; s.each.push((slot: number) => { seats.forEach((x, i) => { if (was[i] && !s.open(x)) { was[i] = false; gone.push(`${i}:${slot - slot0}`); } }); if (slot - slot0 === o.at) { const q = fs.readFileSync(o.prog === "back" ? new URL("../../rewrite/e2e/programs/risk_controller.so", import.meta.url) : LAST.risk_controller); (w as any).program(w.ids.risk_controller, q); } if (o.follow && slot % 6 === 0) s.price(p, m0 * o.jump); if (o.keep && slot % 3 === 0) s.price(p, mk() * ((slot / 3) % 2 ? 1 + o.keep : 1 - o.keep)); });
const sv = warm ?? s.saver([s.node({ also, ...(o.habit ?? {}) }), ...(o.good ? [s.node()] : [])], o.perMin ? { perMin: o.perMin } : {}); await s.run(o.slots, () => !was.some(Boolean)); const end = w.slot - slot0; await s.run(20); const b = val(), ops = (k: string) => w.landed.slice(n0).filter((x: any) => x.ops.join().includes(k)).length;
console.log(JSON.stringify({ n: o.name, saver: o.saver, prog: o.prog, rule: o.norule ?? "ok", day: o.day, jump: o.jump, seed: o.seed ?? 1, mark: `${f2(m0)}>${f2(mk())}`, closed: was.some(Boolean) ? `${was.filter(Boolean).length} open` : end, under: W.under, wide: W.wide, dPool: f2(b.pool - a.pool), dBuf: f2(b.buffer - a.buffer), dFees: f2(b.fees - a.fees), dSeats: b.seats.map((x, i) => f2(x - a.seats[i])).join(" "), dSum: f2(sum(b) - sum(a)), op23: ops("risk_controller:23"), op22: ops("risk_controller:22"), broke: W.broke.size, sent: sv.sends.sent, asked, over: Number(s.savers[0].paid().over.toFixed(6)), gone: gone.slice(0, 14).join(" ") })); process.exit(0);
