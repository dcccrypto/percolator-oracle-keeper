/** Council seat "attacker", local simulator only. The page says about 100 closes asked for in the same moment are filled at 120 requests a minute, about 50 at 60. Is that so when they are spread over markets? One of op 16's transactions holds six of ONE market.
 *  attacker-spread.ts <owners> <markets> <usd each> <rpm> [seed] : all ask for a close of all in the same slot; how many are filled before it ends? */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";

const [a, b, c, d, sd] = process.argv.slice(2), n = Number(a), M = Number(b), usd = Number(c), perMin = Number(d);
const s = new Sim(Number(sd ?? 61)), { w } = s; s.slotMs = [240, 240]; const l: any[] = []; for (let i = 0; i < M; i++) l.push(await s.market(`T${i}`, 50_000));
const all = Array.from({ length: n }, (_, i) => s.sit(l[i % M], usd, i % (2 * M) < M, 9_000)); s.saver([s.node()], { perMin: 240 }); const k = s.saver([s.node()], { perMin, as: Helper }); await s.run(200);
for (const x of all) w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]);
const q = await s.run(152, () => !all.some((x) => s.open(x))), left = all.filter((x) => s.open(x)).length; await s.run(40);
process.stdout.write(`${n} owners in ${M} markets ask at once, helper ${perMin} a minute: ${n - left} filled within ${q} slots, ${left} ran out; ${JSON.stringify(k.sends)} ${JSON.stringify(k.facts().closes)}\n`);
process.exit(0);
