/** Larger traders whose takeover is refused every time do not keep a smaller one out, whether our portfolios hold this side of the market already (held) or not (fresh) (Attacker seat, council round 4).
 *  node = the answer of the simulation is made up (116, every time); topup = a real deposit into his own portfolio just before each simulation, enough to be above the margin again */
import assert from "node:assert/strict";
import { U, World, core, mkt, test, type Trader } from "./world.js";
import { keyOf } from "../core.js";
import { check } from "../plan.js";
async function refused(c: any, n: number, held: boolean, how: "node" | "topup", takers = 2) {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: takers }, () => w.taker(100_000n * U)), k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: own.map((t) => t.pfl) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const btc = l[0].market, maker = w.trader(1_000_000n * U), v = w.trader(4_060n * U), V = v.pfl.toBase58(); if (held) w.trade(btc, own[0], maker, U / 10n); w.trade(btc, v, maker, 360n * U);
  const bad = new Map<string, Trader>(); for (let i = 0; i < n; i++) { const t = w.trader(4_464n * U); w.trade(btc, t, maker, 396n * U); bad.set(t.pfl.toBase58(), t); } await w.run(k, 60_000); let trips = 0, paid = 0n;
  w.fault = (m, a) => { if (m !== "simulateTransaction") return undefined; const g = a[0].message, ks = g.staticAccountKeys, hit = ks.map((q: any) => q.toBase58()).find((q: string) => bad.has(q)); if (!hit || !g.compiledInstructions.some((i: any) => i.data[0] === 15)) return undefined; trips++;
    if (how === "node") return { context: { slot: w.slot }, value: { err: { InstructionError: [2, { Custom: 116 }] }, logs: [] } };
    const t = bad.get(hit)!; for (let i = 0; i < 40; i++) { if (check(w.P(t), new Map(w.P(t).legs.map(mkt).map((q) => [q, w.M(keyOf(q))])), BigInt(w.slot)).state === "ok") break; w.deposit(t.pfl, 5n * U); paid += 5n * U; } return undefined; };
  const from = w.lines.length, buf = w.M(btc).buffer, why = new Map<string, number>(); w.post(f[0], 86n * U);
  await w.run(k, 3_000_000, () => { const q = k.liquidator.risk.get(V); if (q) { const y = q.why.replace(/[A-Za-z0-9]{6}…/g, "X").slice(0, 110); why.set(y, (why.get(y) ?? 0) + 1); } return w.M(btc).markPrice <= 86n * U || w.M(btc).status !== core.STATUS.ACTIVE; }); await w.run(k, 20_000);
  const lines = w.lines.slice(from), mine = lines.filter((x) => x.includes(V)); c.diagnostic(JSON.stringify({ n, held, how, takers, trips, paidIn: Number(paid) / 1e6, takenHim: mine.filter((x) => x.includes(" TAKEN OVER ")).length, closedHim: lines.filter((x) => x.includes(`LIQUIDATE ${V.slice(0, 6)}`)).length, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, bufferPaid: Number(buf - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName, conserved: String(w.conserved()), why: [...why] }));
  assert.equal(lines.filter((x) => x.includes(`LIQUIDATE ${V.slice(0, 6)}`)).length, 0); assert.ok(mine.filter((x) => x.includes(" TAKEN OVER ")).length >= 40, "he is served"); assert.ok(w.P(v).capital + w.P(v).totalLockedMm >= 190n * U, "he keeps what is left of his margin"); assert.equal(w.conserved(), 0n); // (the buffer pays for those who are refused every time)
}
for (const [how, held, n, takers] of [["node", false, 2, 2], ["node", false, 3, 2], ["node", false, 3, 6], ["node", false, 11, 2], ["node", true, 3, 2], ["node", true, 11, 2], ["topup", false, 3, 2], ["topup", false, 6, 2]] as const) test(`R_${how}_${held ? "held" : "fresh"}_${n}_${takers} he is served behind ${n} who are refused`, { timeout: 900_000 }, (c: any) => refused(c, n, held, how, takers));
