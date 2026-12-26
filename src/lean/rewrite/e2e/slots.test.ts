/** Slots are not 400 ms: devnet makes one in 239 ms, 216 at its fastest. What the chain counts in slots ends sooner than a clock says (aw4-slots-0126) */
import assert from "node:assert/strict";
import { Transaction } from "@solana/web3.js";
import { Chain } from "../chain.js";
import { PushWorld, missingPush, type PushFeed } from "./pushworld.js";
import { FR, U, core, test } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 };
for (const slotMs of [239, 216]) test(`S_HASH_${slotMs} the node gives no new blockhash for 40 s: nothing is signed with one that is dead or nearly so, and the first new one is used at once`, T, async (c) => {
  const w = new PushWorld({}, true); w.slotMs = slotMs; const born = new Map<string, number>(), ages: number[] = []; let down = false; w.fault = (m, a) => { if (m === "getLatestBlockhash") { if (down) throw new Error("429 Too Many Requests"); const h = (w as any).nextHash() as string; born.set(h, w.slot); return { blockhash: h, lastValidBlockHeight: w.slot + 150 }; } if (m === "sendTransaction") ages.push(w.slot - born.get(Transaction.from(a[0]).recentBlockhash!)!); return undefined; };
  const f = w.pushFeed("H", U), l = w.launchUser(f), chain = new Chain({ conn: w.conn, payer: w.keeperKey, now: () => w.ms, perMin: 600 }), ix = FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator }), fire = () => chain.fire([ix], true).catch(() => null);
  await fire(); down = true; for (let i = 0; i < 40; i++) { w.pass(1_000); await fire(); } const during = ages.length; down = false; await fire(); c.diagnostic(`${during} sent meanwhile, the oldest blockhash ${Math.max(...ages)} slots`); assert.ok(during >= 15); assert.ok(Math.max(...ages) <= 120, `${Math.max(...ages)} slots`); assert.equal(ages.length, during + 1);
});
/** the keeper always has work, its budget is never three quarters full; anybody tries every 15 s to end each market */
const busy = async (slotMs: number, lives: bigint[], ms: number) => {
  const w = new PushWorld({}, true); w.slotMs = slotMs; const feeds: PushFeed[] = [], make = (name: string, maxStaleness: bigint) => { const f = w.pushFeed(name, U); feeds.push(f); return w.launch(f, { terms: { imBps: 2_000n, mmBps: 1_000n, maxMoveBps: 90n, maxStaleness, tradeFeeBps: 10n, liqFeeBps: 50n, maxOi: 10_000n * U, fundingCfg: 0n }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); };
  const ours = lives.map((x, i) => make(`M${i}`, x)), k = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "60" } }); await w.run(k, 60_000, () => ours.every((x) => w.M(x.market).markPrice > 0n)); const post = () => { for (const f of feeds) w.post(f, U); w.later.push({ ms: w.ms + 10_000, f: post }); }; post();
  (k as any).chain.had.clear(); const round = k.round.bind(k); k.round = async () => { const own = (k as any).chain.own; while (own.fill >= 0.65) own.take(1); return round(); }; const from = w.landed.length, end = () => { for (const x of ours) if (w.M(x.market).statusName === "Active") w.send([core.startWindDown(w.ids.percolator, { market: x.market })]); w.later.push({ ms: w.ms + 15_000, f: end }); }; w.later.push({ ms: w.ms + 15_000, f: end });
  await w.run(k, ms); return { w, k, ours, ended: ours.filter((x) => w.M(x.market).statusName !== "Active").length, sent: w.landed.slice(from).filter((x) => x.ops.some((o) => o.startsWith("feed_relay"))).length };
};
test("S_RENEW the keeper is busy for 20 minutes, slots of 239 ms: the prices of empty markets with terms of 1,500 and 4,500 slots are renewed in time, nobody can end them", T, async (c) => {
  const { ended, sent } = await busy(239, [1_500n, 4_500n], 1_200_000); c.diagnostic(`${sent} transactions with prices`); assert.equal(ended, 0); assert.ok(sent <= 20, `${sent}`);
});
test("S_RENEW_CROWD many empty markets of a stranger that are due too while the budget is low: six share one transaction, those with the longest terms first, and there are six of these a minute; with room all of them go", T, async () => {
  const { w, k, ours } = await busy(239, [1_500n, 4_500n], 5_000), K = k as any, own = K.chain.own, items = [...Array.from({ length: 30 }, (_, i) => ({ key: `X${i}` })), ...ours.map((x) => ({ key: x.market.toBase58() }))].map((x) => ({ ...x, group: "empty", renew: true, ixs: [], text: "", own: false })), go = () => (K.move(items, false) as { key: string }[]).map((x) => x.key), low = () => { while (own.fill >= 0.65) own.take(1); };
  K.chain.had.clear(); low(); w.pass(20_000); low(); const a = go(); assert.equal(a.length, 6); assert.deepEqual(a.slice(0, 2), [ours[1], ours[0]].map((x) => x.market.toBase58())); assert.equal(go().length, 0); let n = 0; for (let i = 0; i < 60; i++) { w.pass(1_000); low(); n += go().length; } assert.ok(n >= 30 && n <= 42, `${n} in a minute`); w.pass(60_000); own.take(-1_000); assert.equal(go().length, 32);
});
