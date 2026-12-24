import { test } from "node:test";
import assert from "node:assert/strict";
import { PriceBook, VENUES, connectVenues, e6 } from "./price-stream.ts";

test("decimal text to 1e-6 units", () => { assert.equal(e6("87000.12345678"), 87_000_123_456n); assert.equal(e6("5"), 5_000_000n); assert.equal(e6("0.1"), 100_000n); for (const x of ["", "-1", "1e5", "NaN", "undefined", "1.2.3"]) assert.equal(e6(x), 0n, x); });
test("the price is the median of the venues that are heard", () => {
  let t = 1_000; const b = new PriceBook({ liveMs: 1_500, minVenues: 2, outlierBps: 30 }, () => t), k = (venue: string, price: bigint) => b.tick({ venue, name: "BTC", price, atMs: t });
  k("a", 100_000n); assert.equal(b.quote("BTC"), null); k("b", 100_100n); assert.deepEqual(b.quote("BTC"), { price: 100_050n, seenMs: 1_000 }); k("c", 100_200n); assert.equal(b.quote("BTC")!.price, 100_100n);
  k("c", 200_000n); assert.equal(b.quote("BTC")!.price, 100_050n, "an outlier does not count"); t = 2_400; b.alive("a"); b.alive("b"); assert.deepEqual(b.quote("BTC"), { price: 100_050n, seenMs: 2_400 });
  t = 3_901; assert.equal(b.quote("BTC"), null, "silence"); b.alive("a"); b.alive("b"); b.gone("b"); assert.equal(b.quote("BTC"), null, "a lost connection"); assert.equal(b.quote("ETH"), null);
});
test("two venues that disagree give no price", () => { const b = new PriceBook({ liveMs: 1_500, minVenues: 2, outlierBps: 30 }, () => 1); b.tick({ venue: "a", name: "X", price: 100_000n, atMs: 1 }); b.tick({ venue: "b", name: "X", price: 101_000n, atMs: 1 }); assert.equal(b.quote("X"), null); });
test("what the venues send", () => {
  const [c, k, s] = VENUES; assert.deepEqual(c!.read({ type: "ticker", product_id: "BTC-USD", best_bid: "1.0", best_ask: "3.0" }), [{ name: "BTC", price: 2_000_000n }]); assert.deepEqual(c!.read({ type: "heartbeat" }), []);
  assert.deepEqual(k!.read({ channel: "ticker", data: [{ symbol: "ETH/USD", bid: 2, ask: 4 }] }), [{ name: "ETH", price: 3_000_000n }]); assert.deepEqual(s!.read({ event: "data", channel: "order_book_solusd", data: { bids: [["1", "9"]], asks: [["2", "9"]] } }), [{ name: "SOL", price: 1_500_000n }]);
  assert.deepEqual(c!.read({ type: "ticker", product_id: "BTC-USD", best_bid: "3", best_ask: "1" }), [{ name: "BTC", price: 0n }], "a crossed book is no price");
});
test("a lost connection takes its prices with it and is opened again", async () => {
  const made: any[] = [], b = new PriceBook({ liveMs: 60_000, minVenues: 1, outlierBps: 30 }), c = connectVenues(b, ["BTC"], { venues: [VENUES[0]!], make: () => { const s: any = { sent: [], send: (x: string) => s.sent.push(x), close: () => {} }; made.push(s); return s; } });
  made[0].onopen(); assert.match(made[0].sent[0], /BTC-USD/); made[0].onmessage({ data: JSON.stringify({ type: "ticker", product_id: "BTC-USD", best_bid: "1", best_ask: "1" }) }); made[0].onmessage({ data: "not json" }); assert.equal(b.quote("BTC")!.price, 1_000_000n);
  made[0].onclose(); assert.equal(b.quote("BTC"), null); await new Promise((r) => setTimeout(r, 1_100)); assert.equal(made.length, 2); c.stop();
});
