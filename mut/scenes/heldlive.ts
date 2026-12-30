/** heldlive.ts N SEED PERMIN CAP SEATS NODES HELPERMIN EMPTY : heldplaces as the keepers of devnet run: each with NODES nodes, the helper with HELPERMIN requests a minute, and EMPTY markets in which nobody holds anything. N quiet markets whose price the relay holds, beside three pools whose price falls with SEATS longs each. How often does a renewal take a place that a close wanted, and what does that cost? */
import { USER_TERMS } from "../../rewrite/e2e/pushworld.js"; import { Helper } from "../helper.js";
const [n, seed, perMin, cap, many, nodes, helps, empty] = process.argv.slice(2, 10).map(Number);
Object.assign(USER_TERMS, { maxStaleness: 9_000n, fundingCfg: cap ? (3_600n << 48n) | (BigInt(cap) << 32n) : 0n });
const { Sim, Watch, crankOf } = await import("./sim.js"); const s = new Sim(seed), l: any[] = [], hot: any[] = [], none: any[] = [], at2 = () => Array.from({ length: nodes }, () => s.node()); s.slotMs = [240, 400];
for (let i = 0; i < n; i++) { const p = await s.market(`T${i}`, 50_000); s.sit(p, 300, true, 9_000); s.sit(p, 300, false, 9_000); s.sit(p, 40, true, 9_000); l.push(p); }
for (let i = 0; i < empty; i++) none.push(await s.market(`E${i}`, 50_000));
let by = true; s.each.push((slot) => { if (slot % 40 === 0) for (const p of [...l, ...none, ...hot]) if (!p.x) s.price(p, 1); if (by && slot % 150 === 0) for (const p of [...l, ...none]) s.w.send([crankOf(s.w, p.l)]); });
await s.run(30_000); by = false; for (let i = 0; i < 3; i++) hot.push(await s.market(`H${i}`, 50_000));
const seats = hot.map((p) => Array.from({ length: many }, () => s.sit(p, 9_000 / many, true, 2_300))), see = hot.map((p, i) => new Watch(s, p, seats[i])); await s.run(1_300);
const quiet = new Set(l.map((p) => p.l.market.toBase58())), k: any[] = [s.saver(at2(), { perMin }), s.saver(at2(), { perMin: helps, as: Helper as any })]; let all = 0, rest = 0, took = 0, looks = 0, tight = 0;
for (const z of k[0].is as any[]) { const fire = z.fire.bind(z), send = z.send.bind(z); z.fire = (load: any[], other: boolean) => { const j = load.flat(); if (j.length) { all++; if (j.every((y: any) => y.kind === "mark" && quiet.has(y.market))) { rest++; if (z.short) took++; } } return fire(load, other); }; z.send = (...a: any[]) => { const r = send(...a); looks++; if (z.short) tight++; return r; }; }
await s.run(600); const calm = { all, rest, took, looks }; all = rest = took = looks = tight = 0; for (const [i, p] of hot.entries()) { p.x = true; s.price(p, 0.6); void i; }
const at = s.w.slot; await s.run(900, () => !seats.flat().some((y) => s.open(y))); const left = seats.flat().filter((y) => s.open(y)).length;
console.log(`${n} held beside 3 falling with ${many} each, ${perMin}/min, ${nodes} nodes, helper ${helps}, ${empty} empty, cap ${cap}: quiet 600 slots ${JSON.stringify(calm)}; fall: ${s.w.slot - at} slots, ${left} left, ${all} sent, ${rest} only renewals, ${took} of them while something else had no place, ${tight} of ${looks} looks short; under the line longest ${see.map((x) => x.under).join()}, pools left ${see.map((x) => (100 * x.left).toFixed(1)).join()} %`);
process.exit(0);
