/**
 * A trader of ours in trouble among many: whoever makes a crowd, and whoever makes one of our transactions fail, must not decide when he is served (turns.ts). On the real programs.
 * The cases of council round 3 (refusal by himself, by a gift, by a stranger's own takeover), and a crowd that looks important because of positions in a market of its own.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { U, World, core, missing, mkt, type Trader } from "./world.js";
import { planTakeover } from "../plan.js";
import { keyOf } from "../core.js";

const T = (n: string, f: (c: TestContext) => Promise<void>) => test(n, { skip: missing, timeout: 1_500_000 }, f), keys = (t: Trader[]) => t.map((x) => x.pfl), tight = { imBps: 5_000n, mmBps: 4_950n };
/** how one transaction of ours fails, once: he closes a small position between our read and our transaction, on our market or on a launched one; somebody pays into his portfolio; a stranger takes him over first */
type Trip = "none" | "own" | "user" | "gift" | "stranger";
interface Case { money: bigint; units: bigint; to: bigint; /** how many others, with $10 of BTC */ crowd: number; cents?: bigint; /** the others' positions in a market of their own, whose price falls too: $ each */ side?: bigint; trip: Trip; takers: number }

async function fall(c: TestContext, o: Case) {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: o.takers }, () => w.taker(50_000n * U)), user = [0, 1].map(() => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const btc = l[0].market, maker = w.trader(1_000_000n * U), other = w.trader(1_000_000n * U), y = o.trip === "own" ? l[2] : w.launch(f[2]), meme = w.feed("MEME", 100n * U), theirs = o.side ? Array.from({ length: 6 }, () => w.launch(meme, { terms: tight })) : [];
  await w.run(k, 60_000, () => [y, ...theirs].every((q) => w.M(q.market).markPrice > 0n));
  for (let i = 0; i < o.crowd; i++) { const t = w.trader((o.cents ?? 112n) * 10_000n + ((o.side ?? 0n) * 5_030n * U) / 10_000n); if (o.side) w.trade(theirs[i % theirs.length].market, t, other, (o.side * U) / 100n); w.trade(btc, t, maker, U / 10n); }
  const v = w.trader(o.money * U), name = v.pfl.toBase58(); w.trade(btc, v, maker, o.units); if (o.trip === "own" || o.trip === "user") w.trade(y.market, v, other, U / 50n); await w.run(k, 60_000);
  let tripped = o.trip === "none"; const str = o.trip === "stranger" ? w.trader(20_000n * U) : null;
  const act = (): boolean => { // a real transaction of somebody else, once
    if (o.trip === "gift") { w.deposit(v.pfl, 2n * U); return true; } if (!str) return w.send(w.tradeIxs(y.market, other, v, U / 50n), [v.kp, other.kp]).ok;
    const L = w.P(v), S = w.P(str), p = planTakeover(L, btc.toBase58(), S, new Map([...new Set([...L.legs, ...S.legs].map(mkt))].map((q) => [q, w.M(keyOf(q))])), BigInt(w.slot)); if (!p.ok) return false;
    return w.send([...p.refresh.map((q) => core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: q.who === "loser" ? v.pfl : str.pfl, markets: q.markets.map((z) => z.market) })), core.takeover(w.ids.percolator, { dex: w.dex.publicKey, loserPortfolio: v.pfl, takerPortfolio: str.pfl, taker: str.kp.publicKey, markets: p.passed.map((z) => z.market), market: btc, contracts: p.ask })], [str.kp]).ok; };
  w.fault = (method, a) => { if (tripped || method !== "simulateTransaction") return undefined; const m = a[0].message, ks = m.staticAccountKeys;
    if (ks.some((q: any) => q.toBase58() === name) && m.compiledInstructions.some((i: any) => ks[i.programIdIndex].equals(w.ids.percolator) && i.data[0] === 15)) tripped = act(); return undefined; };
  const from = w.lines.length, buffer = w.M(btc).buffer; w.post(f[0], o.to * U); if (o.side) w.post(meme, 93n * U);
  await w.run(k, 3_000_000, () => w.M(btc).markPrice <= o.to * U || w.M(btc).status !== core.STATUS.ACTIVE); await w.run(k, 30_000);
  const lines = w.lines.slice(from), taken = lines.filter((x) => x.includes(" TAKEN OVER ")), of = taken.filter((x) => x.includes(name)).length, r = { ...Object.fromEntries(Object.entries(o).map(([a, b]) => [a, String(b)])), tripped, takeoversOfHim: of, takeoversOfOthers: taken.length - of, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, closed: lines.filter((x) => x.includes("LIQUIDATE") && x.includes(name.slice(0, 6))).length, bufferPaid: Number(buffer - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName };
  c.diagnostic(JSON.stringify(r)); assert.equal(w.conserved(), 0n); assert.equal(tripped, true, "the transaction in between did not happen"); assert.equal(r.closed, 0, "he went broke"); assert.ok(of > 10, `he was taken over ${of} times`); assert.ok(r.left > 0, "nothing is left to him"); assert.equal(r.bufferPaid, 0, "the buffer of BTC paid"); assert.equal(r.btc, "Active");
}
const whale = { money: 4_060n, units: 360n * U, to: 86n, crowd: 12, takers: 2 };
for (const trip of ["own", "user", "gift"] as const) T(`${{ own: "he moves on our market", user: "he moves on a launched market", gift: "a stranger pays into his portfolio" }[trip]} while we take him over, among twelve small ones: he is served in the next round`, (c) => fall(c, { ...whale, trip }));
T("a stranger takes a piece of him over just before us, with 300 small ones on BTC in trouble at the same time", (c) => fall(c, { ...whale, crowd: 300, cents: 111n, takers: 6, trip: "stranger" }));
T("300 with $10 on BTC and $2,000 in markets of their own, short there by more than he is on BTC: he comes first all the same", (c) => fall(c, { ...whale, crowd: 300, side: 2_000n, takers: 6, trip: "gift" }));
