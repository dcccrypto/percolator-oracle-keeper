/**
 * Many owners have a position. One after the other asks on the chain for a close of all that he has (op 15), at any price. How many does the helper fill before the wish ends?
 *   many-seats.ts <seats> <requests a minute of the helper> [all]      all: a helper that differs in one number: it may read every seat in each look
 */
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, seeded } from "./sim.js";

const seats = Number(process.argv[2]), perMin = Number(process.argv[3]), all = process.argv[4] === "all", MARKETS = 8, ASKS = 20;
class ReadsAll extends Helper { protected override get most(): number { return 20; } }

const s = new Sim(22), { w } = s; s.slotMs = [240, 240];
const pools = []; for (let i = 0; i < MARKETS; i++) pools.push(await s.market(`T${i}`, 50_000));
const owners = Array.from({ length: seats }, (_, i) => s.sit(pools[i % MARKETS]!, 60, i % (2 * MARKETS) < MARKETS, 9_000)), open = owners.filter((x) => s.open(x)).length;
s.saver([s.node()], { perMin: 240 }); s.saver([s.node()], { perMin, as: all ? ReadsAll : Helper }); await s.run(400);

const dice = seeded(9), left = [...owners], took: number[] = []; let ended = 0; const from = s.t, asked = s.savers[1]!.is.asked;
for (let i = 0; i < ASKS; i++) {
  await s.run(5 + Math.floor(dice() * 90)); const x = left.splice(Math.floor(dice() * left.length), 1)[0]!;
  w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]);
  const n = await s.run(152, () => !s.open(x)); if (s.open(x)) ended++; else took.push(n);
}
const failed = s.lines.filter((l) => / #1 .*(REFUSED|failed)/.test(l)).length;
process.stdout.write(`${open} seats, helper ${perMin} a minute${all ? ", reads every seat" : ""}: ${took.length} of ${ASKS} filled (after ${took.sort((a, b) => a - b).join(" ")} slots), ${ended} ended unfilled; ${Math.round(((s.savers[1]!.is.asked - asked) * 60_000) / (s.t - from))} requests a minute; ${failed} refused or failed\n`);
process.exit(0);
