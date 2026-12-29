import * as ord from "../../rewrite/vendor/companions/orders.js"; import { Helper } from "../helper.js"; import { Sim, seeded } from "./sim.js";
const sd = Number(process.argv[2]), s = new Sim(sd), l: any[] = []; s.slotMs = [240, 240]; for (let i = 0; i < 4; i++) l.push(await s.market(`T${i}`, 50_000));
const all = Array.from({ length: 120 }, (_, i) => s.sit(l[i % 4], 60, i % 8 < 4, 9_000)); s.saver([s.node()], { perMin: 240 }); s.saver([s.node({ short: 0.5 })], { perMin: 120, as: Helper }); await s.run(200);
const dice = seeded(9), took: number[] = []; for (const x of all.slice(0, 24)) { await s.run(5 + Math.floor(dice() * 40)); s.w.send([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const n = await s.run(152, () => !s.open(x)); took.push(s.open(x) ? 152 : n); }
console.log(`${sd}: ${took.filter((n) => n < 152).length} of 24; ${took.join(" ")}`); process.exit(0);
