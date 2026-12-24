/** One refusal and small strangers: a large BTC trader goes on being taken over, and the buffer pays nothing. Skipped without the program files, see world.ts */
import test from "node:test";
import assert from "node:assert/strict";
import { U, World, missing } from "./world.js";

for (const [name, size] of [["GIFT12: $1.12 each", 1n], ["END12: he has 40 times the size", 40n]] as const) test(`BTC falls 14 %, a stranger pays $2 into his portfolio between our read and our transaction, 12 strangers hold $10 of BTC. ${name}`, { skip: missing, timeout: 900_000 }, async () => {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = [0, 1].map(() => w.taker(50_000n * U * (size > 1n ? 8n : 1n)));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: own.map((t) => t.pfl) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const btc = l[0].market, maker = w.trader(1_000_000n * U * size), v = w.trader(4_060n * U * size); w.trade(btc, v, maker, 360n * U * size); for (let i = 0; i < 12; i++) w.trade(btc, w.trader(1_120_000n), maker, U / 10n);
  await w.run(k, 90_000); const V = v.pfl.toBase58(), from = w.lines.length, buffer = w.M(btc).buffer; let given = false;
  w.fault = (m) => { if (!given && (m === "simulateTransaction" || m === "sendTransaction") && k.liquidator.risk.has(V)) { given = true; w.deposit(v.pfl, 2n * U * size); } };
  w.post(f[0], 86n * U); await w.run(k, 3_000_000, () => w.M(btc).markPrice <= 8_601n * U / 100n); await w.run(k, 30_000);
  assert.ok(given); assert.ok(w.lines.slice(from).filter((x) => x.includes(" TAKEN OVER ") && x.includes(V)).length > 40, "he was not taken over"); assert.equal(w.M(btc).buffer, buffer, "the buffer paid"); assert.equal(w.M(btc).statusName, "Active"); assert.ok(w.P(v).capital + w.P(v).totalLockedMm > 100n * U * size);
});
