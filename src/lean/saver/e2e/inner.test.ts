/** -32603 as web3.js hands it on for an ordinary answer (the number in `code`, not in the words); and a request that got one and whose last answer was another. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { test } from "../../rewrite/e2e/world.js";
import { Helper } from "../helper.js";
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

test("INNER_TWO a market in two requests, one of which gets -32603 every time: after the first time it is asked once, the other's answer does not make it forget", T, async (c) => {
  const s = new Sim(12); s.slotMs = [400, 400]; const p = await s.market("T0", 200_000), seats = Array.from({ length: 60 }, () => s.sit(p, 100, true, 9_000)), bad = seats[59].pfl.toBase58(), times: number[] = [];
  s.saver([s.node({ also: (m, a) => { if (m !== "getMultipleAccounts" || !a[0].some((k: any) => k.toBase58() === bad)) return undefined; times.push(s.t); throw inner(); } })], { perMin: 120, as: Helper }); await s.run(600);
  const runs: number[] = []; for (const [i, t] of times.entries()) if (i && t - times[i - 1] < 2_000) runs[runs.length - 1]++; else runs.push(1);
  c.diagnostic(`asked ${times.length} times, in runs of ${runs.join(", ")}`); assert.ok(runs.length >= 5); assert.ok(Math.max(...runs.slice(2)) <= 2, `${runs}`);
});

test("INNER_NEIGHBOUR a market that shared a request with a refused one and one -32603 is asked again as before, once an answer for it came", T, async (c) => {
  const s = new Sim(11); s.slotMs = [400, 400]; const p = await s.market("T0", 50_000); s.sit(p, 500, true, 9_000); const q = await s.market("T1", 50_000), bad = s.sit(q, 500, true, 9_000).pfl.toBase58(); let from = Infinity, moments = 0;
  const h = s.saver([s.node({ also: (m, a) => { if (m !== "getMultipleAccounts" || !a[0].some((k: any) => k.toBase58() === bad)) return undefined; if (s.t >= from && s.t < from + 4_500 && a[0].some((k: any) => k.equals(p.l.market))) { moments++; throw inner(); } throw new Error("403 excluded"); } })], { perMin: 120, as: Helper });
  await s.run(100); from = s.t; await s.run(400); const means = (h.is[0] as unknown as { means: Set<string> }).means; c.diagnostic(`-32603 given ${moments} times; marked: ${[...means].map((k) => k.slice(0, 6))}`);
  assert.ok(moments > 0); assert.ok(!means.has(p.l.market.toBase58()));
});
