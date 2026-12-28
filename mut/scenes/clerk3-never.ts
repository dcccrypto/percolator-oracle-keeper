// requests a minute with one wish at a price that never comes, against none (page: "some 21 at 60 and 36 at 120, lists included")
import type { Pool } from "../../rewrite/e2e/seatworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";
const [perMin, seed, wish] = process.argv.slice(2).map(Number);
const s = new Sim(seed), l: Pool[] = []; s.slotMs = [240, 240]; l.push(await s.market("T0", 50_000));
const xs = Array.from({ length: 4 }, () => s.sit(l[0], 100, true, 9_000));
s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }) as any; await s.run(300);
const h = () => k.lanes?.is?.[0] ?? k.is?.[0] ?? k.k?.is?.[0]; const t0 = s.t, a0 = k.asked, sp0 = h()?.spent ?? 0; let asks = 0;
for (let i = 0; i < 10; i++) { if (wish) { const x = xs[0]; const d = s.w.get(x.seat)!.data[6] === 1 ? [ord.dropClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey })] : []; if (s.w.send([...d, ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL, worst: 50_000_000n })], [x.kp]).ok) asks++; } await s.run(150); }
const min = (s.t - t0) / 60_000; console.log(Object.keys(k).join(","), `perMin=${perMin} seed=${seed} wish=${wish} asks=${asks} requests/min=${((k.asked - a0) / min).toFixed(1)} closes-spent/min=${(((h()?.spent ?? 0) - sp0) / min).toFixed(1)}`);
