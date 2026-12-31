/** -32603 as web3.js hands it on for an ordinary answer (the number in `code`, not in the words); and a request that got one and whose last answer was another. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { Saver } from "../saver.js";
import { Sim, Watch, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
const inner = () => Object.assign(new Error("failed to get info about accounts 9xQe: Internal error"), { name: "SolanaJSONRPCError", code: -32603 });
for (const then of ["the same each time", "429 as the last answer"] as const) test(`INNER_CODE every request with one seat of another market in it gets -32603; ${then}`, T, async (c) => {
  const s = new Sim(11); s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), l = Array.from({ length: 10 }, () => s.sit(p, 900, true, 2_300)), see = new Watch(s, p, l), q = await s.market("T1", 50_000), bad = s.sit(q, 500, true, 9_000).pfl.toBase58();
  const has = (keys: readonly any[]) => keys.some((k) => k.toBase58() === bad); let no: Habit = {}, as: typeof Saver | undefined;
  if (then === "the same each time") no = { also: (m, a) => { if (m === "getMultipleAccounts" && has(a[0])) throw inner(); return undefined; } };
  // (what `get` does with these: the -32603 first; unless that is taken as a refusal at once, four seconds go by and the last answer is that of a full node)
  else as = class extends Saver { protected override async get(keys: readonly any[], good?: any, refuses?: (e: unknown) => boolean): Promise<any> { if (!has(keys)) return super.get(keys, good, refuses); if (refuses?.(inner())) throw inner(); await s.clock.sleep(4_000); throw new Error("429 Too Many Requests"); } };
  s.saver([s.node(no)], { perMin: 240, as }); await s.run(60); const was = Number(s.w.M(p.l.market).markPrice); s.price(p, 0.35); await s.run(900); const mark = Number(s.w.M(p.l.market).markPrice) / was;
  c.diagnostic(`mark at ${mark.toFixed(3)}, under the line for ${see.under} slots at most, ${see.broke.size} broke`); /* (blind, the mark stands at 1) */ assert.ok(mark <= 0.7, `${mark}`); assert.ok(see.under <= 20, `${see.under}`); assert.equal(see.broke.size, 0);
});
