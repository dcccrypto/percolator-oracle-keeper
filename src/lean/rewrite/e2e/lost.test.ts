/** What the third self-attack of 25 Dec found (25 Dec, selfattack/SELF-ATTACK-3.md of the lane): a portfolio of ours whose money is used up only by losses that its account does not show, a stranger who keeps an account from being
 * written, and priority fees on a node that loses one transaction in twenty */
import assert from "node:assert/strict";
import { FR, SLOT, U, World, core, test, type Launched, type Trader } from "./world.js";
import { FAR, check, inTrouble, slotsLeft } from "../plan.js";
const T = (n: string, f: (c: any) => Promise<void>) => test(n, { timeout: 1_500_000 }, f), id = (t: Trader) => t.pfl.toBase58(), NAMES = ["BTC", "ETH", "SOL"];
function push(w: World, x: Launched, end: () => boolean): void { const go = () => { if (end()) return; w.send([FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: x.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator })]); w.later.push({ ms: w.ms + SLOT, f: go }); }; w.later.push({ ms: w.ms + SLOT, f: go }); }
const random = (seed: number) => { let x = (seed * 2_654_435_761) >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; }; };
interface Stage { w: World; l: Launched[]; own: Trader[]; make: () => ReturnType<World["keeper"]> }
const stage = (perMin: number, pools = 6, money = 1_000_000n, terms: any = {}): Stage => { const w = new World(), l = NAMES.map((x) => w.launch(w.feed(x, 100n * U), { terms })), own = Array.from({ length: pools }, () => w.taker(money * U)); return { w, l, own, make: () => w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: own.map((t) => t.pfl), env: { LEAN_RPC_PER_MIN: String(perMin) } }) }; };
const markets = (s: Stage) => new Map(s.l.map((x) => [x.market.toBase58(), s.w.M(x.market)]));
/** those of them that the keeper closed, out of its log */
const closedOf = (w: World, from: number, who: readonly Trader[]): string[] => { const names = new Set(who.map((t) => id(t).slice(0, 6))); return w.lines.slice(from).filter((x) => names.has(/CLOSED LIQUIDATE (\w{6})/.exec(x)?.[1] ?? "")); };
const least = (s: Stage, who: readonly Trader[], had = FAR): number => { const m = markets(s); for (const t of who) { const q = check(s.w.P(t), m, BigInt(s.w.slot)); if (inTrouble(q)) had = Math.min(had, q.state === "broke" ? 0 : slotsLeft(q.after ?? q.p, m, () => true)); } return had; };
/** prices go there, as fast as they may */
const to = async (s: Stage, k: any, on: number[], price: bigint, look?: () => void) => { let end = false; const { w, l } = s, there = () => { look?.(); return on.every((i) => w.M(l[i].market).markPrice === price * U || w.M(l[i].market).status !== core.STATUS.ACTIVE); }; for (const i of on) { w.post(l[i].feed, price * U); push(w, l[i], () => end); } await w.run(k, 400_000, there); await w.run(k, 10_000); end = true; };

/**
 * Two portfolios of ours. The first took over a part of a big long and has $380 left; then nobody is in trouble for a while, BTC goes on falling, and that money is used up by its own loss, which its ACCOUNT does not show. Then ten
 * honest longs need a takeover. The second portfolio has $1,000,000 and a small ETH long. `crowd` longs on ETH fall at the same time and keep the keeper busy (`crowd` + 10 is below L)
 */
async function paper(c: any, o: { margin: number; crowd: number; perMin: number; early?: boolean }): Promise<void> {
  const s = stage(o.perMin, 1, 2_300n), { w, l, own } = s; own.push(w.taker(1_000_000n * U)); const k = s.make(); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 10_000n * U);
  const maker = w.trader(50_000_000n * U), big = w.trader(2_835n * U); w.trade(l[0].market, own[0], maker, 10_000n); w.trade(l[1].market, own[1], maker, 10_000n); w.trade(l[0].market, big, maker, 270n * U);
  const honest = Array.from({ length: 10 }, () => { const t = w.trader(U * BigInt(o.margin)); w.trade(l[0].market, t, maker, 10n * U); return t; }), crowd = Array.from({ length: o.crowd }, () => { const t = w.trader(113n * U); w.trade(l[1].market, t, maker, 10n * U); return t; }); await w.run(k, 60_000);
  let over = false, left = FAR; if (o.early) { w.post(l[1].feed, 70n * U); push(w, l[1], () => over); } await to(s, k, [0], 90n); w.deposit(big.pfl, 100_000n * U); await w.run(k, 20_000); const from = w.lines.length, buf = w.M(l[0].market).buffer;
  w.post(l[0].feed, 74n * U); if (!o.early) { w.post(l[1].feed, 80n * U); push(w, l[1], () => over); } push(w, l[0], () => over); await w.run(k, 400_000, () => { left = least(s, honest, left); return w.M(l[0].market).markPrice === 74n * U && (o.early || w.M(l[1].market).markPrice === 80n * U); }); over = true; await w.run(k, 10_000);
  const closed = [...closedOf(w, from, honest), ...closedOf(w, from, crowd)]; c.diagnostic(JSON.stringify({ ...o, closed: closed.length, leastSlotsLeft: left, bufferPaid: Number(buf - w.M(l[0].market).buffer) / 1e6 })); assert.equal(w.conserved(), 0n); assert.equal(closed.length, 0, "closed beside a portfolio with $1,000,000"); assert.ok(left >= 40, `${left} left`);
}
T("PAPER_174 our money is used up only on paper, 60 a minute", (c) => paper(c, { margin: 174, crowd: 100, perMin: 60 }));
T("PAPER_177 the same, a little later", (c) => paper(c, { margin: 177, crowd: 100, perMin: 60 }));
T("PAPER_EARLY 120 a minute, ETH falls first", (c) => paper(c, { margin: 175, crowd: 150, perMin: 120, early: true }));

const feeOf = (w: World, sig: string): { cu: number; fee: number } => { let cu = 200_000, fee = 0; for (const i of w.signed.get(sig)!.tx.instructions) if (i.programId.toBase58().startsWith("ComputeBudget")) { if (i.data[0] === 2) cu = i.data.readUInt32LE(1); if (i.data[0] === 3) fee = Number(i.data.readBigUInt64LE(1)); } return { cu, fee }; }, lose = (w: World, sig: string) => { (w as any).queue = (w as any).queue.filter((x: any) => x.sig !== sig); };
/** A stranger launches a market U and has `bad` accounts with $2 of BTC and a little of U. While BTC falls he fills U's account up to the limit of a block and pays more than we do: whatever of ours writes U is taken by the node and never lands */
async function locked(c: any, o: { n: number; bad: number; perMin?: number }): Promise<void> {
  const s = stage(o.perMin ?? 120), { w, l } = s, k = s.make(), B = l[0].market, u = w.launch(w.feed("WIF", 100n * U)), UK = u.market.toBase58(); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 10_000n * U); const maker = w.trader(50_000_000n * U);
  const honest = Array.from({ length: o.n }, () => { const t = w.trader(113n * U); w.trade(B, t, maker, 10n * U); return t; }); for (let i = 0; i < o.bad; i++) { const t = w.trader(248_000n); w.trade(B, t, maker, 20_000n); w.trade(u.market, t, maker, 2_000n); } await w.run(k, 60_000);
  const acc = w.accept.bind(w); let gone = 0, end = false, left = FAR; (w as any).accept = (raw: Buffer) => { const sig = acc(raw); if (w.signed.get(sig)!.tx.instructions.some((i) => i.keys.some((q) => q.isWritable && q.pubkey.toBase58() === UK))) { gone++; lose(w, sig); } return sig; };
  const from = w.lines.length; w.post(l[0].feed, 80n * U); push(w, l[0], () => end); await w.run(k, 600_000, () => { left = least(s, honest, left); return w.M(B).markPrice === 80n * U; }); end = true; await w.run(k, 10_000);
  const closed = closedOf(w, from, honest).length; c.diagnostic(JSON.stringify({ ...o, neverLanded: gone, leastSlotsLeft: left, closed })); assert.ok(gone > 0, "the case"); assert.equal(closed, 0); assert.ok(left >= 40, `${left} left`);
}
T("LOCKED_10 150 honest and ten whose transactions never land", (c) => locked(c, { n: 150, bad: 10 }));
T("LOCKED_60 250 and 60", (c) => locked(c, { n: 250, bad: 60 }));
T("LOCKED_SLOW 80 and 40, 60 requests a minute", (c) => locked(c, { n: 80, bad: 40, perMin: 60 }));

/** nobody is in trouble, the prices move a little every five seconds for ten minutes, and the node loses one transaction in `drop`: what do our prices cost in an hour, in SOL? */
async function fees(c: any, drop: number, most: number): Promise<void> {
  const s = stage(120), { w, l } = s, k = s.make(), r = random(8); await w.run(k, 20_000); const maker = w.trader(50_000_000n * U); for (const x of l) for (let i = 0; i < 10; i++) w.trade(x.market, w.trader(1_000n * U), maker, 10n * U); await w.run(k, 60_000);
  const acc = w.accept.bind(w); let n = 0, sol = 0, end = false; (w as any).accept = (raw: Buffer) => { const sig = acc(raw), { cu, fee } = feeOf(w, sig); if (++n % drop === 0) lose(w, sig); else sol += (5_000 + (cu * fee) / 1e6) / 1e9; return sig; };
  const move = () => { if (end) return; for (const x of l) w.post(x.feed, BigInt(Math.round(1e8 * (1 + (r() - 0.5) * 0.01)))); w.later.push({ ms: w.ms + 5_000, f: move }); }; w.later.push({ ms: w.ms, f: move }); await w.run(k, 600_000); end = true; c.diagnostic(JSON.stringify({ drop, sent: n, lost: k.chain.fees.lost, solAnHour: sol * 6 })); assert.ok(n > 200); assert.ok(sol * 6 < most, `${sol * 6} SOL an hour`);
}
T("FEES_20 a node that loses one in twenty is no reason to pay more", (c) => fees(c, 20, 0.1));
