/** -32603 as web3.js hands it on for an ordinary answer (the number in `code`, not in the words), and with another error after it. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { Sim, Watch, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
const inner = () => Object.assign(new Error("failed to get info about accounts 9xQe: Internal error"), { name: "SolanaJSONRPCError", code: -32603 });
for (const then of ["the same each time", "429 after it"] as const) test(`INNER_CODE every request with one seat of another market in it gets -32603; ${then}`, T, async (c) => {
  const s = new Sim(11); s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), l = Array.from({ length: 10 }, () => s.sit(p, 900, true, 2_300)), see = new Watch(s, p, l), q = await s.market("T1", 50_000), bad = s.sit(q, 500, true, 9_000).pfl.toBase58();
  const first = new Map<string, number>(); const no: Habit = { also: (m, a) => { if (m !== "getMultipleAccounts") return undefined; const keys = a[0].map((k: any) => k.toBase58()); if (!keys.includes(bad)) return undefined; const id = keys.join(), t = first.get(id); if (then === "429 after it" && t !== undefined && s.t - t < 4_500) throw new Error("429 Too Many Requests"); first.set(id, s.t); throw inner(); } };
  s.saver([s.node(no)], { perMin: 240 }); await s.run(60); const was = Number(s.w.M(p.l.market).markPrice); s.price(p, 0.35); await s.run(900); const mark = Number(s.w.M(p.l.market).markPrice) / was;
  c.diagnostic(`mark at ${mark.toFixed(3)}, under the line for ${see.under} slots at most, ${see.broke.size} broke`); /* (blind, the mark stands at 1. With the 429s the looks take longer, so it moves later) */ assert.ok(mark <= (then === "429 after it" ? 0.7 : 0.56), `${mark}`); assert.ok(see.under <= 20, `${see.under}`); assert.equal(see.broke.size, 0);
});
