/** An account has eight places for positions, and Core takes the first free one. Who opens in two markets and closes the first has an empty first place: every place has to be seen, on the real programs */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { isOpen, mkt } from "../../rewrite/core.js";
import { missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool } from "../../rewrite/e2e/seatworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { MAX_LEGS, liquidatePortfolio, marketsOf, startWindDown, unsettledPnl } from "../../rewrite/vendor/core2/index.js";
import { Helper } from "../helper.js";
import { Lanes } from "../lanes.js";
import { Nodes } from "../nodes.js";
import { Bench, Outsider } from "../outsider.js";
import { Reader } from "../reader.js";
import { byHand, draw } from "./accounts.js";
import { Sim, crankOf, type Habit } from "./sim.js";
import { standing } from "../work.js";

const T = { skip: missingPush, timeout: 300_000 };
type Who = ReturnType<Sim["w"]["trader"]>;
/** launched markets that go on being marked, with a pool and a seat on each side; `him`, and somebody rich who takes the other side of all that he does, straight at Core */
const stage = async (seed: number, markets: number, money = 400n) => {
  const s = new Sim(seed), { w } = s, l: Pool[] = []; s.slotMs = [240, 240]; for (let i = 0; i < markets; i++) { const p = await s.market(`T${i}`, 50_000); s.sit(p, 100, true, 9_000); s.sit(p, 100, false, 9_000); l.push(p); }
  const him = w.trader(money * U), rich = w.trader(50_000n * U), move = (p: Pool, buys: boolean, qty: bigint) => { const r = w.send(w.tradeIxs(p.l.market, buys ? him : rich, buys ? rich : him, qty), [him.kp, rich.kp]); assert.ok(r.ok, `trade refused: ${r.code}`); };
  await s.run(5); return { s, w, l, him, rich, move };
};
/** by the chain: place and market of each position */ const chain = (s: Sim, x: Who): string => s.w.P(x).legs.filter(isOpen).map((l) => `${l.index}:${mkt(l)}:${l.rawBasis}`).join();
const known = (r: Reader, x: Who): string => (r.rows.get(x.pfl.toBase58())?.p.legs ?? []).filter(isOpen).map((l) => `${l.index}:${mkt(l)}:${l.rawBasis}`).join();
const reader = (s: Sim, h: Habit = {}) => { const r = new Reader({ nodes: new Nodes([s.node({ takes: [1, 2], ...h })], s.clock), pins: s.pins, log: () => undefined }); return { r, look: async (n = 1) => { for (let i = 0; i < n; i++) { let done = false; const p = r.see(() => 1).then(() => { done = true; }); await s.run(40, () => done); await p; await s.run(2); } } }; };

test("PLACE_EACH somebody opens in as many markets as an account has places and closes them from the first to the last: the list shows him in every place, and all adds up", T, async () => {
  const { s, l, him, move } = await stage(3, MAX_LEGS, 4_000n); for (const p of l) move(p, true, 10n * U); assert.equal(s.w.P(him).legs.filter(isOpen).length, MAX_LEGS);
  for (let gone = 0; gone < MAX_LEGS; gone++) { const legs = s.w.P(him).legs.filter(isOpen); assert.deepEqual(legs.map((x) => x.index), Array.from({ length: MAX_LEGS - gone }, (_, i) => gone + i));
    const { r, look } = reader(s); await look(); assert.equal(known(r, him), chain(s, him), `a first look, ${gone} places empty`); for (let i = 0; i < 4; i++) { await s.run(61); await look(); assert.equal(known(r, him), chain(s, him), "after another list"); assert.deepEqual(l.filter((p) => r.hidden(p.l.market.toBase58())), []); }
    move(l[gone], false, 10n * U); }
  const { r, look } = reader(s); await look(3); assert.equal(chain(s, him), ""); assert.equal(known(r, him), "");
});
test("PLACE_ALONE nobody else holds a position in his market: it is known all the same", T, async () => {
  const s = new Sim(5), { w } = s, l = [await s.market("T0", 50_000), await s.market("T1", 50_000)], him = w.trader(400n * U), rich = w.trader(9_000n * U); for (const p of l) for (const [a, b] of [[him, rich]]) assert.ok(w.send(w.tradeIxs(p.l.market, a, b, 10n * U), [a.kp, b.kp]).ok); assert.ok(w.send(w.tradeIxs(l[0].l.market, rich, him, 10n * U), [him.kp, rich.kp]).ok);
  const { r, look } = reader(s); await look(3); assert.deepEqual(w.P(him).legs.filter(isOpen).map((x) => x.index), [1]); assert.deepEqual([...r.live()], [l[1].l.market.toBase58()]); assert.equal(known(r, him), chain(s, him));
});
test("PLACE_BETWEEN the first place is emptied after a list was made and before it arrives: the next looks show what is", T, async () => {
  const { s, w, l, him, move } = await stage(7, 2); move(l[0], true, 10n * U); move(l[1], true, 10n * U); let armed = false, hits = 0;
  const { r, look } = reader(s, { also: (m, a) => { if (m !== "getProgramAccounts" || !a[0].equals(s.pins.percolator) || !armed) return undefined; armed = false; hits++; const was = (w.conn as any).getProgramAccounts(...a); return Promise.resolve(was).then((x: unknown) => { move(l[0], false, 10n * U); return x; }); } });
  await look(3); assert.equal(known(r, him), chain(s, him)); armed = true; await s.run(61); await look(2); assert.equal(hits, 1); await look(3); assert.deepEqual(w.P(him).legs.filter(isOpen).map((x) => x.index), [1]); assert.equal(known(r, him), chain(s, him)); for (const p of l) assert.equal(r.hidden(p.l.market.toBase58()), false);
  await s.run(61); await look(3); assert.equal(known(r, him), chain(s, him));
});
test("PLACE_QUIET an account with a position in the first place and one in the second: no market is ever said not to add up, over ten lists (8Wp8hxcY on devnet)", T, async (c) => {
  const { s, l, move } = await stage(9, 2); move(l[0], true, 10n * U); move(l[1], true, 10n * U); const k = s.saver([s.node()]); await s.run(20); let n = 0, bad = 0; s.each.push(() => { n++; if ((k.facts().doesNotAddUp as string[]).length) bad++; }); await s.run(600); c.diagnostic(`${bad} of ${n} slots, ${k.facts().lists} lists`); assert.ok((k.facts().lists as number) >= 10); assert.equal(bad, 0); assert.equal(k.sends.refused, 0, "nobody is broke here: nothing is sent for him");
});

/** he is long $1,500 on $400 in the last market, the price halves: after how many slots is he out? */
const falls = async (seed: number, before: (x: Awaited<ReturnType<typeof stage>>) => void | Promise<void>, after: (x: Awaited<ReturnType<typeof stage>>) => void, markets = 3): Promise<{ slots: number; places: number[] }> => {
  const x = await stage(seed, markets), { s, w, l, him, move } = x, last = l.at(-1)!; s.each.push((slot) => { if (slot % 10 === 0) for (const p of l) w.send([crankOf(w, p.l)]); });
  await before(x); move(last, true, 1_500n * U); after(x); const places = w.P(him).legs.filter(isOpen).map((y) => y.index); s.saver([s.node()]); const b = new Lanes<Outsider>({ nodes: [s.node()], clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), bench = new Bench(() => b.is, () => s.t); void b.run(new AbortController().signal); await s.run(200); assert.ok(w.P(him).legs.some((y) => mkt(y) === last.l.market.toBase58() && isOpen(y)));
  assert.doesNotMatch(bench.verdict().reasons.join(), /add up|not seen|nobody sees/); s.price(last, 0.5); const slots = await s.run(1_500, () => !w.get(him.pfl) || !w.P(him).legs.some((y) => mkt(y) === last.l.market.toBase58() && isOpen(y))); return { slots, places };
};
test("PLACE_SAVED whoever has no money left is closed as fast from any place as from the first: $1,500 on $400, the price halves", T, async (c) => {
  const first = await falls(11, () => undefined, () => undefined), out: string[] = [`from place 0 after ${first.slots}`]; assert.deepEqual(first.places, [0]); assert.ok(first.slots < 700, `${first.slots}`);
  const same = async (name: string, places: number[], before: Parameters<typeof falls>[1], after: Parameters<typeof falls>[2], markets = 3) => { const r = await falls(11, before, after, markets); out.push(`${name} after ${r.slots}`); assert.deepEqual(r.places, places); assert.ok(r.slots <= first.slots + 12, `${name}: ${r.slots} slots, ${first.slots} from the first place`); };
  await same("from place 1", [1], ({ l, move }) => move(l[0], true, U), ({ l, move }) => move(l[0], false, U)); await same("from place 2", [2], ({ l, move }) => { move(l[0], true, U); move(l[1], true, U); }, ({ l, move }) => { move(l[0], false, U); move(l[1], false, U); }); await same("beside two others", [0, 1, 2], ({ l, move }) => { move(l[0], true, U); move(l[1], false, U); }, () => undefined);
  c.diagnostic(out.join("; "));
});
test("PLACE_FOREIGN one of his places is in a market that was made without our launcher, which nobody lists: he is closed in ours all the same", T, async (c) => {
  const r = await falls(11, async ({ s, l, move }) => { move(await byHand(s, l[0]), true, U); }, () => undefined); c.diagnostic(`${r.slots} slots`); assert.deepEqual(r.places, [0, 1]); assert.ok(r.slots < 700, `${r.slots}`);
});
test("PLACE_SPLIT he loses in two markets, in neither of them more than he has: closed when both together leave nothing, and the outsider says so when nobody does it", T, async (c) => {
  const go = async (saves: boolean) => { const x = await stage(13, 2), { s, w, l, him, move } = x; s.each.push((slot) => { if (slot % 10 === 0) for (const p of l) w.send([crankOf(w, p.l)]); }); for (const p of l) move(p, true, 700n * U); if (saves) s.saver([s.node()]); const o = new Lanes<Outsider>({ nodes: [s.node()], clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), bench = new Bench(() => o.is, () => s.t); void o.run(new AbortController().signal); await s.run(100);
    for (const p of l) s.price(p, 0.62); const said: string[] = [], n = await s.run(1_200, () => { const v = bench.verdict(); if (v.code === 2) said.push(...v.reasons); return !w.get(him.pfl) || !w.P(him).legs.some(isOpen) || said.some((y) => y.includes(him.pfl.toBase58())); }); return { n, open: w.P(him).legs.filter(isOpen).length, said: said.filter((y) => y.includes(him.pfl.toBase58())) }; };
  const a = await go(true), b = await go(false); c.diagnostic(`closed after ${a.n}; without a saver: ${b.said[0]}`); assert.equal(a.open, 0); assert.deepEqual(a.said, []); assert.equal(b.open, 2); assert.match(b.said[0], /is broke and owes \$\d+/);
});
test("PLACE_LAST the same from the last place of all", T, async (c) => { const r = await falls(11, ({ l, move }) => { for (const p of l.slice(0, -1)) move(p, true, U); }, ({ l, move }) => { for (const p of l.slice(0, -1)) move(p, false, U); }, MAX_LEGS); c.diagnostic(`${r.slots} slots`); assert.deepEqual(r.places, [MAX_LEGS - 1]); assert.ok(r.slots < 700, `${r.slots}`); });
/** he fills `n` places in the order of the markets; the large position is in market `bad`, whose price halves. After how many slots is he out there, and what of the others is left? */
const fills = async (n: number, bad: number, o: { habit?: (x: Awaited<ReturnType<typeof stage>>) => Habit; then?: (x: Awaited<ReturnType<typeof stage>>) => void } = {}) => {
  const x = await stage(17, n), { s, w, l, him, move } = x, key = l[bad].l.market.toBase58(), there = () => !!w.get(him.pfl) && w.P(him).legs.some((y) => mkt(y) === key && isOpen(y)); s.each.push((slot) => { if (slot % 10 === 0) for (const p of l) w.send([crankOf(w, p.l)]); });
  l.forEach((p, i) => move(p, i === bad || i % 2 === 0, i === bad ? 1_500n * U : 5n * U)); assert.equal(w.P(him).legs.findIndex((y) => mkt(y) === key), bad); s.saver([s.node(o.habit?.(x))]); await s.run(100); o.then?.(x); s.price(l[bad], 0.5); const slots = await s.run(1_500, () => !there()); return { slots, left: w.get(him.pfl) ? w.P(him).legs.filter(isOpen).length : 0 };
};
test("PLACE_FULL 2, 3 and all places filled, the bad one first, in the middle or last: closed as fast each time, and the others go on", T, async (c) => {
  const out: string[] = []; for (const [n, bad] of [[1, 0], [2, 0], [2, 1], [3, 1], [MAX_LEGS, 0], [MAX_LEGS, 4], [MAX_LEGS, MAX_LEGS - 1]]) { const r = await fills(n, bad); out.push(`${bad + 1} of ${n} after ${r.slots}, ${r.left} left`); assert.ok(r.slots < 700, out.at(-1)); assert.equal(r.left, n - 1, "Core ends only what can not be paid"); } c.diagnostic(out.join("; "));
});
test("PLACE_NO_PRICE another of his markets has no price any more, or the launcher's record of it comes in no list: he is closed where he is broke", T, async (c) => {
  const a = await fills(3, 1, { then: ({ l }) => { (l[2].l.feed as PushFeed).live = false; } }), b = await fills(3, 1, { habit: ({ s, w, l }) => ({ also: (m, q) => (m === "getProgramAccounts" && q[0].equals(s.pins.launcher) ? (w.conn as any).getProgramAccounts(...q).then((r: any) => ({ ...r, value: r.value.filter((y: any) => !Buffer.from(y.account.data).includes(l[2].l.market.toBuffer())) })) : undefined) }) }); c.diagnostic(`${a.slots} and ${b.slots} slots`); assert.ok(a.slots < 700); assert.ok(b.slots < 700);
});
test("PLACE_HELD he owes in a market without a young price too: Core refuses to end him (106) until that price comes back, then he is ended at once", T, async (c) => {
  const { s, w, l, him, move } = await stage(19, 2); let on = true; s.each.push((slot) => { if (slot % 10 === 0) for (const [i, p] of l.entries()) if (i === 0 || on) w.send([crankOf(w, p.l)]); }); for (const p of l) move(p, true, 900n * U); await s.run(20); for (const p of l) s.price(p, 0.55); await s.run(200); on = false; (l[1].l.feed as PushFeed).live = false; const life = Number(w.M(l[1].l.market).maxStaleness), end = () => w.send([liquidatePortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: him.pfl, markets: marketsOf(w.P(him)).map((y) => y.market) })]);
  await s.run(life + 20); const no = end(); assert.equal(no.ok, false); c.diagnostic(`a price lives ${life} slots; without one Core says ${no.code}`); assert.equal(no.code, 106); s.saver([s.node()]); await s.run(30); assert.ok(w.P(him).legs.some(isOpen)); (l[1].l.feed as PushFeed).live = true; on = true; s.price(l[1], 0.55); const n = await s.run(400, () => !w.get(him.pfl) || !w.P(him).legs.some(isOpen)); c.diagnostic(`ended ${n} slots after it came back`); assert.ok(n < 120, `${n}`);
});
test("PLACE_LOSS somebody's gain waits for the loss of an account with places in two markets: the helper has it booked", T, async (c) => {
  const { s, w, l, him, move } = await stage(29, 2), key = l[0].l.market; s.each.push((slot) => { if (slot % 10 === 0) for (const p of l) w.send([crankOf(w, p.l)]); }); move(l[0], true, 900n * U); move(l[1], true, 5n * U); s.price(l[0], 0.85); await s.run(400); const due = (): number => { const y = w.P(him).legs.find((x) => mkt(x) === key.toBase58()); return y ? Number(unsettledPnl(w.M(key), y)) / 1e6 : 0; }, was = due(); assert.ok(was < -50, `${was}`);
  s.saver([s.node()], { as: Helper }); const n = await s.run(400, () => due() > -1); c.diagnostic(`owed $${(-was).toFixed(0)}, booked after ${n} slots`); assert.ok(n < 60, `${n}`); assert.equal(w.P(him).legs.filter(isOpen).length, 2);
});
test("PLACE_END one of his two markets winds down: his place there is cleared and it is resolved, the other one goes on", T, async (c) => {
  const { s, w, l, him, move } = await stage(31, 2), key = l[0].l.market, there = () => w.P(him).legs.some((x) => mkt(x) === key.toBase58()); s.each.push((slot) => { if (slot % 10 === 0) w.send([crankOf(w, l[1].l)]); }); move(l[0], true, 50n * U); move(l[1], true, 50n * U); await s.run(20); (l[0].l.feed as PushFeed).live = false;
  for (let i = 0; i < 200 && w.M(key).statusName === "Active"; i++) { w.pass(60_000); s.price(l[1], 1); w.send([crankOf(w, l[1].l)]); w.send([startWindDown(w.ids.percolator, { market: key })]); } assert.equal(w.M(key).statusName, "WindDown"); assert.ok(there());
  s.saver([s.node()], { as: Helper }); const n = await s.run(900, () => w.M(key).statusName === "Resolved" && !there()); c.diagnostic(`${w.M(key).statusName} after ${n} slots`); assert.equal(w.M(key).statusName, "Resolved"); assert.equal(there(), false); assert.deepEqual(w.P(him).legs.filter(isOpen).map(mkt), [l[1].l.market.toBase58()]); assert.equal(w.conserved(), 0n);
});
test("PLACE_CROWD a stranger has 300 small accounts with places in 2,100 markets that nobody lists: those of the large account are read at once and stay young, with one request in 12 slots", T, async (c) => {
  const { s, w, l, him, move } = await stage(23, 1), hand = await byHand(s, l[0]); move(l[0], true, 5n * U); move(hand, true, U); const small = w.P(him); move(l[0], true, 1_500n * U); const { r, look } = reader(s, { takes: [1, 1] }), z = r as any; await look(); const all = r.rows, row = all.get(him.pfl.toBase58())!; assert.equal(row.p.legs.length, 2); let n = 0; const key = () => { const b = Buffer.alloc(32, 7); b.writeUInt32LE(++n); return new PublicKey(b); };
  const crowd = Array.from({ length: 300 }, () => ({ ...small, key: key().toBase58(), legs: [small.legs[0], ...Array.from({ length: 7 }, (_, i) => ({ ...small.legs[1], index: i + 1, market: key() }))] })); all.delete(him.pfl.toBase58()); for (const p of crowd) all.set(p.key, { p, slot: r.slot, at: r.slot }); all.set(him.pfl.toBase58(), row); z.beside.clear(); z.besideAt = -Infinity;
  const ask = (): string[] => z.besides(), his = mkt(row.p.legs[1]), first = ask(); assert.equal(first.length, 90); assert.equal(first[0], his); assert.deepEqual(ask(), [], "once in 12 slots"); for (const k of first) z.beside.set(k, { m: null, slot: z.slot }); let gap = 0, asked = 0; const seen = new Set<string>(first);
  for (let i = 0; i < 600; i++) { z.slot++; const x = ask(); if (x.length) asked++; for (const k of x) { seen.add(k); z.beside.set(k, { m: null, slot: z.slot }); } gap = Math.max(gap, z.slot - z.beside.get(his).slot); } c.diagnostic(`his was at most ${gap} slots old, ${asked} requests in 600 slots, ${seen.size} of 2,101 markets read`); assert.ok(gap <= 60, `${gap}`); assert.equal(asked, 50); assert.equal(seen.size, 2_101);
  // an answer from before the newest one changes nothing; and when they are gone nothing of theirs is kept
  const other = hand.l.market, at = z.slot, acct = { data: Buffer.from(w.get(other)!.data), owner: s.pins.percolator }, said = (slot: number): bigint => { z.beside.set(his, { m: { ...w.M(other), markPrice: 7n }, slot: at }); z.use({ slot, unix: 0n, of: new Map([[his, acct]]) }, []); return z.beside.get(his).m.markPrice; }; assert.equal(his, other.toBase58()); assert.equal(said(at - 1), 7n); assert.equal(said(at), w.M(other).markPrice); for (const p of crowd) all.delete(p.key); z.slot += 100; ask(); assert.deepEqual([...z.beside.keys()], [his]);
});
test("PLACE_POOLLESS a market on a public feed without a pool: who has nothing left there is ended by Core at once, there is nobody else to do it", T, async (c) => {
  const s = new Sim(101), { w } = s; s.slotMs = [240, 240]; const f = w.feed("SOL", U), l = w.launch(f), key = l.market.toBase58(); for (let i = 0; i < 40 && w.M(l.market).markPrice === 0n; i++) { await s.run(5); w.send([crankOf(w, l)]); } w.buffer(l.market, 5_000n * U); const him = w.trader(165n * U), rich = w.trader(10_000n * U), there = () => !!w.get(him.pfl) && w.P(him).legs.some((y) => mkt(y) === key && isOpen(y)); w.trade(l.market, him, rich, 1_500n * U); await s.run(5);
  const end = () => w.would([liquidatePortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: him.pfl, markets: marketsOf(w.P(him)).map((y) => y.market) })]) !== null; w.post(f, 500_000n); for (let i = 0; i < 1_500 && !end(); i++) { await s.run(1); w.send([crankOf(w, l)]); } assert.ok(end(), "Core lets us"); assert.ok(there()); s.saver([s.node()]); const n = await s.run(300, () => !there()); c.diagnostic(`ended after ${n} slots`); assert.ok(n <= 30, `${n}`);
});
test("PLACE_DECOYS a stranger has 25 accounts of $350 at Core under their margin, which op 22 refuses: a seat of $10 is closed as fast as without them, and nothing is sent for them", T, async (c) => {
  const go = async (decoys: number) => { const s = new Sim(1_202), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), rich = w.trader(50_000n * U), x = s.sit(p, 10, true, 2_300); assert.equal(Number(w.P(x.pfl).legs[0].rawBasis), 10e6); for (let i = 0; i < decoys; i++) w.trade(p.l.market, w.trader(75n * U), rich, 350n * U); await s.run(5); s.price(p, 0.85); for (let i = 0; i < 600 && w.M(p.l.market).markPrice > 860_000n; i++) { await s.run(1); w.send([crankOf(w, p.l)]); } assert.ok(s.open(x)); assert.ok(standing(w.P(x.pfl), w.M(p.l.market), null)! < 950, "he is under his line"); const k = s.saver([s.node()], { perMin: 120 }), n = await s.run(600, () => !s.open(x)); return { n, sends: { ...k.sends } }; };
  const a = await go(25), b = await go(0); c.diagnostic(`closed after ${a.n} slots, without them after ${b.n}; ${JSON.stringify(a.sends)}`); assert.ok(a.n <= b.n + 5, `${a.n}`); assert.equal(a.sends.refused, 0);
});
test("PLACE_PAIRS the largest long is a stranger's account at Core, which op 23 refuses: the side that is worth more than half of the pool is made smaller all the same", T, async (c) => {
  const go = async (strange: boolean) => { const s = new Sim(1_205), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 5_000), long = s.sit(p, 900, true, 10_000); s.sit(p, 900, false, 30_000); if (strange) w.trade(p.l.market, w.trader(10_000n * U), w.trader(30_000n * U), 2_000n * U); await s.run(5); s.price(p, 3.5); for (let i = 0; i < 1_500 && w.M(p.l.market).markPrice < 3_450_000n; i++) { await s.run(1); w.send([crankOf(w, p.l)]); }
    const size = () => (s.open(long) ? w.P(long).legs[0].rawBasis : 0n), was = size(), k = s.saver([s.node()]), n = await s.run(600, () => size() < was); return { n, sends: { ...k.sends } }; };
  const a = await go(true), b = await go(false); c.diagnostic(`after ${a.n} slots, without him after ${b.n}; ${JSON.stringify(a.sends)}`); assert.ok(b.n < 600); assert.ok(a.n <= b.n + 5, `${a.n}`); assert.equal(a.sends.refused, 0);
});
test("PLACE_DRAWN accounts that open and close at random in up to nine markets, one of them made by hand, some without a price: whoever Core lets us end is ended within 50 slots (accounts.ts)", { ...T, timeout: 900_000 }, async (c) => {
  let ended = 0; for (const seed of [2, 3, 7]) { const x = await draw(seed); ended += x.ended; c.diagnostic(`seed ${seed}: ${x.ended} ended, the longest after ${x.most}: ${x.shapes.join("; ")}`); assert.deepEqual(x.bad, []); } assert.ok(ended >= 6, `${ended}`);
});
