/**
 * Who gets a share of the keeper: of its rounds, its transactions, its priority fees, its requests and its alarms. A crowd of seats or markets, a refusing program, a slow node or a key that is short
 * of SOL must not leave the others without it; and what the keeper counts as at stake, as tiny, as lost or as over a line is what it is on chain.
 */
import assert from "node:assert/strict";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { RiskControllerKeeper } from "../../rc.js";
import { missingPush, USER_TERMS, type PushFeed } from "./pushworld.js";
import { SeatWorld, type Pool, type Seat } from "./seatworld.js";
import { FR, U, test, type Launched } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 };
type Keeper = ReturnType<SeatWorld["launchKeeper"]>;
const open = (w: SeatWorld, s: Seat) => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n), usd = (x: bigint) => Number(x) / 1e6;
const count = (w: SeatWorld, op: string) => w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === op).length, 0);
const seat = (w: SeatWorld, p: Pool, x: bigint, bps = 2_165n, buys = true) => { const s = w.sit(p, (x * U * bps) / 10_000n), r = w.fill(s, buys, x * U); assert.ok(r.ok, `fill ${r.code}`); return s; };
const tell = (w: SeatWorld, f: PushFeed, price: bigint) => { w.post(f, price); void w.tell(f.key); };
/** the pushers post what the feeds say, every 10 s */
const posts = (w: SeatWorld, feeds: PushFeed[], ms = 600_000, every = 10_000) => { for (let at = every; at < ms; at += every) w.later.push({ ms: w.ms + at, f: () => { for (const f of feeds) tell(w, f, f.price); } }); };
/** somebody else moves the mark */
const crank = (w: SeatWorld, l: Launched, f: PushFeed) => w.send([FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator })]);
const writes = (tx: Transaction, k: PublicKey) => tx.instructions.some((i) => i.keys.some((x) => x.isWritable && x.pubkey.equals(k)));
/** the instruction of the controller with this number, about one of these accounts */
const op = (w: SeatWorld, tx: Transaction, n: number, about?: Set<string>) => tx.instructions.findIndex((i) => i.programId.equals(w.ids.risk_controller) && i.data[0] === n && (!about || i.keys.some((x) => about.has(x.pubkey.toBase58()))));
const refusal = (at: number, code: string) => Object.assign(new Error(`Transaction simulation failed: Error processing Instruction ${at}: custom program error: ${code}`), { logs: [] });
/** the next transaction that the predicate names is taken by the node and never lands */
const drop = (w: SeatWorld, which: (tx: Transaction) => boolean, times = 1) => {
  const send = w.accept.bind(w), state = { dropped: 0, off: () => { w.accept = send; } };
  w.accept = (raw: Buffer) => { const sig = send(raw); if (state.dropped < times && which(Transaction.from(raw))) { state.dropped++; (w as any).queue = (w as any).queue.filter((x: any) => x.sig !== sig); } return sig; };
  return state;
};
/** one market with a buffer and a pool, and a keeper that has seen its first price */
async function stage(perMin = 600, pool = 130_000n, env: Record<string, string> = {}) {
  const w = new SeatWorld(), f = w.pushFeed("H", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: String(perMin), ...env } }); await w.run(k, 5_000);
  const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, pool * U); return { w, f, k, l, p };
}

test("W_UNENDED_LAUNCHES a stranger begins 400 launches and ends none: a market that a creator ends a moment after the keeper saw it begin is served within seconds", T, async (c) => {
  const w = new SeatWorld(), f = w.pushFeed("H", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 5_000);
  const begin = () => { const x = w.launchIxs(f, { terms: USER_TERMS, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); w.must(x.first, x.signers); return x; };
  for (let i = 0; i < 400; i++) begin(); await w.run(k, 25_000);
  const x = begin(); await w.run(k, 8_000); w.must(x.second, x.second_); const t0 = w.ms, key = x.l.market.toBase58(); await w.run(k, 90_000, () => k.served.has(key));
  c.diagnostic(`served after ${(w.ms - t0) / 1000} s`); assert.ok(k.served.has(key) && w.ms - t0 <= 12_000, `${(w.ms - t0) / 1000} s`);
});

test("W_REFUSED_AHEAD a slow node and six larger seats that the program refuses: seven new seats below their line are still closed in time, and none of them goes broke", T, async (c) => {
  const { w, f, k, l, p } = await stage(60), bad = Array.from({ length: 6 }, () => seat(w, p, 800n)), good = Array.from({ length: 7 }, () => seat(w, p, 200n)), them = new Set(bad.map((s) => s.pfl.toBase58()));
  posts(w, [f]); await w.run(k, 40_000); tell(w, f, (U * 70n) / 100n);
  w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; w.pass(1_400); const at = op(w, Transaction.from(a[0]), 22, them); if (at >= 0) throw refusal(at, "0x411"); return undefined; };
  const had = w.M(l.market).buffer, t0 = w.ms; await w.run(k, 250_000, () => !good.some((s) => open(w, s)));
  const broke = good.filter((s) => w.landed.some((x) => x.ok && x.ops.includes("percolator:12") && x.keys.includes(s.pfl.toBase58()))).length;
  c.diagnostic(`closed after ${(w.ms - t0) / 1000} s, ${broke} broke, the buffer paid $${usd(had - w.M(l.market).buffer)}`);
  assert.ok(!good.some((s) => open(w, s))); assert.equal(broke, 0); assert.ok(w.ms - t0 <= 90_000, `${(w.ms - t0) / 1000} s`);
});

test("W_FEE_OWN transactions for one market get lost and it pays the highest fee: the price of the market that shares its transactions is not moved at that fee", T, async (c) => {
  const w = new SeatWorld(), fh = w.pushFeed("H", U), fe = w.pushFeed("E", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 5_000);
  const h = w.launchUser(fh), e = w.launchUser(fe); await w.run(k, 60_000, () => w.M(h.market).markPrice > 0n && w.M(e.market).markPrice > 0n);
  for (const l of [h, e]) assert.ok(w.fill(w.sit(w.pool(l, 50_000n * U), 500n * U), true, 1_000n * U).ok);
  posts(w, [fh, fe]); await w.run(k, 40_000); const d = drop(w, (tx) => writes(tx, e.market), 6); tell(w, fe, (U * 105n) / 100n); await w.run(k, 60_000, () => k.chain.fees.tip([e.market.toBase58()]) >= 1_000_000); d.off();
  const theirs = k.chain.fees.tip([e.market.toBase58()]); assert.ok(theirs >= 1_000_000, `${theirs}`); const from = w.signed.size; tell(w, fh, (U * 105n) / 100n); tell(w, fe, (U * 115n) / 100n); await w.run(k, 15_000);
  const paid = [...w.signed.values()].slice(from).filter((x) => writes(x.tx, h.market)).map((x) => Math.max(0, ...x.tx.instructions.filter((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 3).map((i) => Number(i.data.readBigUInt64LE(1)))));
  c.diagnostic(`the other pays ${theirs}; ours paid ${Math.max(...paid)} in ${paid.length} transactions`); assert.ok(paid.length > 0); assert.ok(Math.max(...paid) <= k.chain.fees.first, `${Math.max(...paid)}`);
});

test("W_NO_PRICE_PLACES a hundred and thirty broke seats on a market whose price stopped take no place: a smaller broke seat of another market is closed", T, async (c) => {
  const w = new SeatWorld(), fh = w.pushFeed("H", U), fe = w.pushFeed("E", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "60" } }); await w.run(k, 5_000);
  const h = w.launchUser(fh), e = w.launchUser(fe); await w.run(k, 60_000, () => w.M(h.market).markPrice > 0n && w.M(e.market).markPrice > 0n);
  w.buffer(h.market, 5_000n * U); w.buffer(e.market, 5_000n * U); const ph = w.pool(h, 130_000n * U), pe = w.pool(e, 130_000n * U), theirs = Array.from({ length: 130 }, () => seat(w, pe, 38n));
  const fall = (l: Launched, f: PushFeed, to: bigint) => { for (let i = 0; i < 60 && w.M(l.market).markPrice > (U * to) / 100n; i++) { w.pass(20_000); w.post(f, (U * 70n) / 100n); if (f !== fh) w.post(fh, fh.price); crank(w, l, f); } };
  fall(e, fe, 71n); fe.live = false; for (let i = 0; i < 185; i++) { w.pass(10_000); w.post(fh, fh.price); }
  assert.ok(BigInt(w.slot) - w.M(e.market).lastOracleSlot > w.M(e.market).maxStaleness); assert.ok(theirs.every((s) => open(w, s)));
  await w.run(k, 45_000); const ours = seat(w, ph, 20n); fall(h, fh, 76n); w.pass(25_000); /* (too old for op 22: only the Core's liquidation is left) */
  await w.run(k, 60_000, () => { k.chain.bucket.empty(); /* (a busy node: room for few closings in a round) */ return !open(w, ours); }); c.diagnostic(`health ${k.health().code}`); assert.ok(!open(w, ours), "still open");
});

test("W_SHORT_OF_SOL the key is short of SOL: a side that a liquidation left with units of nothing is cleared all the same", T, async () => {
  const { w, f, k, p } = await stage(), him = seat(w, p, 500n), other = w.sit(p, 500n * U); assert.ok(w.fill(other, false, 500n * U).ok);
  posts(w, [f]); await w.run(k, 30_000); w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, 90_000_000);
  (k as any).under = () => []; (k as any).stop = async () => {}; /* (he is left to go broke) */ tell(w, f, (U * 78n) / 100n); await w.run(k, 300_000, () => !open(w, him)); assert.ok(open(w, other), "the other side is left with units of nothing");
  await w.run(k, 30_000); assert.ok(!open(w, other), "not cleared");
});

test("W_WATCH_OURS fifty markets of strangers with a little in them: the market of the manifest keeps its place among the feeds that are watched", T, async () => {
  const w = new SeatWorld(), ours = w.feed("BTC", 100n * U), l = w.launch(ours), k = w.launchKeeper({ official: { BTC: l }, told: true, env: { LEAN_RPC_PER_MIN: "600" } }), watched = () => (k.watch as any).ids.has(ours.key.toBase58()) as boolean;
  await w.run(k, 10_000); assert.ok(watched()); const all = Array.from({ length: 50 }, (_, i) => w.launch(w.feed(`E${i}`, U))); await w.run(k, 60_000, () => all.every((x) => w.M(x.market).markPrice > 0n));
  for (const x of all) assert.ok(w.fill(w.sit(w.pool(x, 500n * U), 10n * U), true, 10n * U).ok); await w.run(k, 40_000); assert.ok(watched(), "not watched any more");
});

test("W_REFUSED_FILLS sixty larger marked winners that the program refuses to fill do not keep six smaller ones from being filled", T, async (c) => {
  const { w, f, k, p } = await stage(600, 50_000n), all = [...Array(60).fill(44n), ...Array(6).fill(30n)].map((x: bigint) => { const s = w.sit(p, x * U); assert.ok(w.fill(s, true, x * U).ok); return s; });
  const bad = new Set(all.slice(0, 60).map((s) => s.seat.toBase58())), good = all.slice(60); posts(w, [f], 2_500_000); await w.run(k, 40_000);
  w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; const at = op(w, Transaction.from(a[0]), 16, bad); if (at >= 0) throw refusal(at, "0x41f"); return undefined; };
  tell(w, f, 5n * U); let over = 0; await w.run(k, 1_500_000, () => { if (!over && k.winners.over.size) over = w.slot; return over > 0 && (w.slot - over >= 200 || !good.some((s) => open(w, s))); });
  const left = good.filter((s) => open(w, s)).length; c.diagnostic(`${left} of 6 open ${w.slot - over} slots after the line`); assert.ok(over > 0); assert.equal(left, 0); assert.ok(w.slot - over <= 100);
});

test("W_LARGE_NEIGHBOURS eight markets grow to $180,000 each: a $6,000 market beside them is not tiny, and health still says that its mark is not moved", T, async (c) => {
  const w = new SeatWorld(), fh = w.pushFeed("H", U), feeds = Array.from({ length: 8 }, (_, i) => w.pushFeed(`E${i}`, U, 1_000_000n * U)), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600" } }); await w.run(k, 5_000);
  const h = w.launchUser(fh), es = feeds.map((f) => w.launch(f, { terms: { ...USER_TERMS, maxOi: 1_000_000n * U }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } })); await w.run(k, 90_000, () => [h, ...es].every((x) => w.M(x.market).markPrice > 0n));
  w.buffer(h.market, 5_000n * U); const ph = w.pool(h, 50_000n * U); assert.ok(w.fill(w.sit(ph, 3_000n * U), true, 3_000n * U).ok);
  for (const l of es) { const p = w.pool(l, 2_000_000n * U); for (const buys of [true, false]) assert.ok(w.fill(w.sit(p, 40_000n * U), buys, 90_000n * U).ok); }
  posts(w, [fh, ...feeds]); await w.run(k, 40_000); w.fault = (m) => { if (m === "sendTransaction") throw new Error("503 Service Unavailable"); return undefined; };
  tell(w, fh, (U * 105n) / 100n); await w.run(k, 25_000); const x = k.health(); c.diagnostic(x.reasons.slice(0, 3).join(" | "));
  assert.equal(x.code, 2); assert.ok(x.undone.work.some((y) => y.what === `mark/${h.market.toBase58()}`), JSON.stringify(x.undone.work));
});

test("W_MANY_ASKED 260 seats that were sent for do not keep the keeper from asking what became of a price update: a lost one raises the fee", T, async (c) => {
  const w = new SeatWorld(), k = w.launchKeeper(); await w.run(k, 5_000); const slot = w.slot, asked = (k as any).asked as Map<string, unknown>;
  for (let i = 0; i < 260; i++) asked.set(`seat-${i}`, { slot: slot - 15, n: 1, part: 0, sig: `sig-${i}` });
  k.chain.unsure.set("never landed", { market: "a market", slot: slot - 20 }); await (k as any).lost(slot);
  c.diagnostic(`fee ${k.chain.fees.tip(["a market"])}, ${k.chain.unsure.size} still unasked`); assert.equal(k.chain.unsure.size, 0); assert.ok(k.chain.fees.tip(["a market"]) > k.chain.fees.first);
  // and the other way round
  asked.clear(); for (let i = 0; i < 300; i++) k.chain.unsure.set(`price-${i}`, { market: `m${i}`, slot: slot - 20 }); const him = { slot: slot - 15, n: 1, part: 0, sig: "his" }; asked.set("a seat", him); await (k as any).lost(slot); assert.equal(him.sig, undefined, "what became of his is known"); assert.ok(k.chain.unsure.size > 0);
});

test("W_SIMULATION_SAID_NO a node whose simulation fails for the transaction as a whole has given its verdict: nothing is sent past the simulation", T, async (c) => {
  const w = new SeatWorld(), k = w.launchKeeper(); await w.run(k, 5_000); const sent: boolean[] = [];
  w.fault = (m, a) => { if (m !== "sendTransaction") return undefined; sent.push(!!a[1]?.skipPreflight); throw new Error("Transaction simulation failed: Error processing transaction: AccountInUse"); };
  const r = await k.chain.fire([SystemProgram.transfer({ fromPubkey: w.keeperKey.publicKey, toPubkey: w.admin.publicKey, lamports: 1 })], true);
  c.diagnostic(`sends, true where the simulation was skipped: ${sent.join(" ")}`); assert.equal(r.ok, false); assert.deepEqual(sent, [false]);
});

test("W_HUNDRED_RECORDS a pool with 101 taker records: they are read in parts of at most 100, as a node answers", T, async () => {
  const w = new SeatWorld(), l = w.launchUser(w.pushFeed("H", U)), p = w.pool(l, 50_000n * U); for (let i = 0; i < 101; i++) w.sit(p, 0n);
  const conn: any = { ...w.conn, getProgramAccounts: async (program: PublicKey, o: unknown) => (await (w.conn as any).getProgramAccounts(program, o)).value,
    getMultipleAccountsInfo: async (keys: PublicKey[]) => { if (keys.length > 100) throw new Error("Too many inputs provided; max 100"); return (await w.conn.getMultipleAccountsInfoAndContext(keys, { commitment: "confirmed" })).value; } };
  const rc = new RiskControllerKeeper({ conn, payer: w.keeperKey, program: w.ids.risk_controller, markets: [{ name: "H", cfg: p.cfg }], live: true, log: () => {} });
  await assert.doesNotReject((rc as any).syncRecords({ name: "H", cfg: p.cfg }, l.market));
});

test("W_WHOLE_TRANSACTIONS a node with room for two closings: seven seats of $490 in one transaction go before single seats of $550 in four other markets", T, async (c) => {
  const w = new SeatWorld(), fh = w.pushFeed("H", U), feeds = Array.from({ length: 4 }, (_, i) => w.pushFeed(`E${i}`, U)), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "60" } }); await w.run(k, 5_000);
  const h = w.launchUser(fh), es = feeds.map((f) => w.launchUser(f)); await w.run(k, 90_000, () => [h, ...es].every((x) => w.M(x.market).markPrice > 0n));
  w.buffer(h.market, 5_000n * U); const ph = w.pool(h, 130_000n * U), ours = Array.from({ length: 14 }, () => seat(w, ph, 490n)); for (const l of es) seat(w, w.pool(l, 50_000n * U), 550n);
  posts(w, [fh, ...feeds], 400_000); await w.run(k, 40_000);
  for (const f of [fh, ...feeds]) w.post(f, (U * 70n) / 100n);
  for (let i = 0; i < 20 && w.M(h.market).markPrice > (U * 85n) / 100n; i++) { w.pass(20_000); [fh, ...feeds].forEach((f, j) => { w.post(f, (U * 70n) / 100n); crank(w, [h, ...es][j], f); }); }
  k.chain.bucket.empty(); await k.round(); w.pass(1_000); const closed = ours.filter((s) => !open(w, s)).length; c.diagnostic(`${closed} of 14 closed in the first round`); assert.ok(closed >= 7, `${closed}`);
});

test("W_WELL_FOR_A_ROUND a side of a pool that is well for one round in fifty does not make op 22 wait for op 23 from the start again", T, (c) => {
  const w = new SeatWorld(), win = w.launchKeeper().winners as any, m = { oiLong: 1_000n, oiShort: 1_000n }, list = [{ x: { market: "M", priced: 1n << 60n }, m, two: 1n }], at = new Map([["M", [{ size: 1n }, { size: -1n }]]]);
  let held = 0; for (let slot = 100; slot < 300; slot += 2) { const well = (slot - 100) % 50 === 48; list[0].two = well ? 0n : 1n; if (!well) m.oiLong = m.oiLong > 20n ? m.oiLong - 12n : 1_000n; /* (op 23 closes a little) */ win.wide23(list, at, slot); if (win.first23("M", slot)) held += 2; }
  c.diagnostic(`op 22 waited in ${held} of 200 slots`); assert.ok(held > 0 && held <= 70, `${held}`);
});

test("W_CUT_AND_OPENED a market that was over the limit, without positions, is served again soon after $10,000 opened in it", T, async (c) => {
  const w = new SeatWorld(), fh = w.pushFeed("H", U), fe = w.pushFeed("E", U), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "600", LEAN_MAX_MARKETS: "10" } }); await w.run(k, 5_000);
  const h = w.launchUser(fh), key = h.market.toBase58(); w.pass(12_000); w.post(fh, U); crank(w, h, fh); w.buffer(h.market, 5_000n * U); const ph = w.pool(h, 130_000n * U);
  const es = Array.from({ length: 11 }, () => w.launchUser(fe)); w.pass(12_000); w.post(fe, U);
  for (const l of es) { crank(w, l, fe); assert.ok(w.fill(w.sit(w.pool(l, 500n * U), 10n * U), true, 2n * U).ok); }
  for (let i = 0; i < 40; i++) w.launchUser(fe);
  posts(w, [fh, fe]); await w.run(k, 250_000, () => { const x = k.registry.launches.get(key); return k.cut >= 40 && !k.served.has(key) && !!x && w.ms - x.atMs < 5_000; }); assert.ok(!k.served.has(key), "it was cut");
  w.post(fh, U); crank(w, h, fh); const all = Array.from({ length: 10 }, () => seat(w, ph, 1_000n)); tell(w, fh, (U * 70n) / 100n);
  const t0 = w.ms; await w.run(k, 120_000, () => k.served.has(key)); const after = (w.ms - t0) / 1000; await w.run(k, 120_000, () => !all.some((s) => open(w, s)));
  c.diagnostic(`served again after ${after} s`); assert.ok(k.served.has(key) && after <= 25, `${after} s`); assert.ok(!all.some((s) => open(w, s)));
});

test("W_ALL_PLANNED every transaction that is planned for the pools over their lines is sent, also when there are 21 of them", T, async (c) => {
  const w = new SeatWorld(), k = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "1500" } }); await w.run(k, 5_000);
  const items = Array.from({ length: 21 }, (_, i) => ({ key: `two:${i}`, group: `two:${i}`, ixs: [SystemProgram.transfer({ fromPubkey: w.keeperKey.publicKey, toPubkey: w.admin.publicKey, lamports: i + 1 })] }));
  k.winners.plan = () => items as any; const from = w.signed.size; await (k as any).stop(w.slot); await k.quiet(); c.diagnostic(`${w.signed.size - from} of 21 sent`); assert.equal(w.signed.size - from, 21);
});

/** (ten longs of $500 just above their line while the token is far below the mark) */
test("W_QUIET_PUSHERS pushers that are silent for longer than op 22 allows: the mark is not moved on, and no seat goes broke before it can be closed", T, async (c) => {
  const { w, f, k, l, p } = await stage(1_500, 50_000n), all = Array.from({ length: 10 }, () => seat(w, p, 500n));
  f.live = false; await w.run(k, 30_000); const had = w.M(l.market).buffer, low = (U * 60n) / 100n;
  for (let s = 0; s < 180; s += 10) { w.pass(10_000); w.post(f, low); } while (w.M(l.market).markPrice > 925_000n) { crank(w, l, f); w.pass(400); }
  w.pass(22_000); await w.run(k, 40_000, () => !all.some((s) => open(w, s)));
  c.diagnostic(`mark ${usd(w.M(l.market).markPrice)}, the buffer paid $${usd(had - w.M(l.market).buffer)}`); assert.equal(count(w, "percolator:12"), 0); assert.equal(w.M(l.market).buffer, had);
});

test("W_FAR_AHEAD shorts of $20 on twenty-four tokens that rose fifty times do not take the price updates of two full markets that fall", T, async (c) => {
  const w = new SeatWorld(), k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "60" } }); await w.run(k, 5_000);
  const make = (name: string) => { const f = w.pushFeed(name, U); return { f, l: w.launchUser(f) }; }, crash = [make("C0"), make("C1")], pump = Array.from({ length: 24 }, (_, i) => make(`P${i}`)), every = [...crash, ...pump];
  await w.run(k, 90_000, () => every.every((x) => w.M(x.l.market).markPrice > 0n));
  const all = crash.flatMap((x) => { w.buffer(x.l.market, 5_000n * U); const p = w.pool(x.l, 130_000n * U); return Array.from({ length: 16 }, () => seat(w, p, 500n)); });
  for (const x of pump) { w.buffer(x.l.market, 5_000n * U); seat(w, w.pool(x.l, 10_000n * U), 20n, 10_000n, false); }
  posts(w, every.map((x) => x.f), 600_000, 6_000); await w.run(k, 50_000);
  let tokens = 20, at = w.ms; w.fault = () => { tokens = Math.min(20, tokens + (w.ms - at) / 1000); at = w.ms; if (tokens < 1) throw new Error("429 Too Many Requests"); tokens--; return undefined; };
  for (const x of pump) tell(w, x.f, 50n * U); for (const x of crash) tell(w, x.f, (U * 75n) / 100n);
  const t0 = w.ms, far: bigint[] = []; await w.run(k, 200_000, () => { for (const x of pump) far.push((k as any).ahead(x.l.market.toBase58(), 2)); return !all.some((s) => open(w, s)); }); assert.ok(far.some((x) => x > 0n) && far.every((x) => x <= 2_500n), "a price fifty times as high counts as a quarter more");
  const left = all.filter((s) => open(w, s)).length; c.diagnostic(`${left} of 32 open after ${(w.ms - t0) / 1000} s`); assert.equal(left, 0);
});

test("W_MANY_POOLS eight pools over their lines at once, and a node that is slow: in each of them op 23 closes pairs before op 22 gives the pool anything", T, async (c) => {
  const w = new SeatWorld(), pools = Array.from({ length: 8 }, (_, i) => { const f = w.pushFeed(`M${i}`, U); return { f, l: w.launchUser(f), p: null as unknown as Pool }; }), cranks = (l: typeof pools) => { for (let i = 0; i < l.length; i += 6) w.send(l.slice(i, i + 6).map((x) => FR.crank(w.ids.feed_relay, { cfg: x.l.relay, market: x.l.market, source: x.f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.l.relay)[0], percolator: w.ids.percolator }))); };
  w.pass(800); cranks(pools); w.pass(800);
  for (const x of pools) { w.buffer(x.l.market, 5_000n * U); x.p = w.pool(x.l, 10_000n * U); for (let i = 0; i < 2; i++) seat(w, x.p, 950n, 20_000n); for (let i = 0; i < 2; i++) seat(w, x.p, 1_000n, 34_000n, false); }
  const k = w.launchKeeper({ told: true, env: { LEAN_RPC_PER_MIN: "1500" } }); await w.run(k, 40_000);
  const to = 4n * U, low = () => pools.filter((x) => w.M(x.l.market).markPrice < to); for (let step = 0; step < 120 && low().length; step++) { w.pass(10_000); for (const x of pools) w.post(x.f, to + U / 10n); for (let r = 0; r < 3; r++) { cranks(low()); w.pass(400); } }
  posts(w, pools.map((x) => x.f), 300_000); for (const x of pools) x.f.price = 5n * U;
  const mine = k as any, stop = mine.stop; mine.stop = async () => []; await k.round(); await k.quiet(); const due = k.winners.plan(mine.pooled(w.slot), k.markets, k.book.rows, (p) => k.seats.get(p), w.slot, 6).filter((i) => i.key.startsWith("two:")); assert.ok(new Set(due.map((i) => i.market)).size >= 6, `${due.length} pairs: nothing else is due, so op 23 has all six places`); for (const x of mine.winners.wideAt.values()) x.sent = false; mine.winners.turn.clear(); mine.stop = stop; // (nothing of it was sent)
  const from = w.landed.length; w.fault = (m) => { if (m === "getMultipleAccounts") w.pass(4_000); return undefined; }; await w.run(k, 60_000);
  const done = w.landed.slice(from).filter((x) => x.ok), first = (x: (typeof pools)[number]) => done.filter((t) => t.keys.includes(x.p.cfg.toBase58())).flatMap((t) => t.ops).find((o) => o === "risk_controller:22" || o === "risk_controller:23");
  const wrong = pools.filter((x) => first(x) === "risk_controller:22").length; c.diagnostic(`op 22 first in ${wrong} pools; ${count(w, "risk_controller:23")} of op 23`); assert.ok(count(w, "risk_controller:23") > 0); assert.equal(wrong, 0);
});

test("W_FAR_BEHIND with little room the seats of a market whose feed is half below its mark are closed before small seats of a market whose price stands", T, async (c) => {
  const w = new SeatWorld(), fa = w.pushFeed("FLAT", 100n * U, 1_000_000n * U), fb = w.pushFeed("FALLS", 100n * U, 1_000_000n * U), a = w.launchUser(fa), b = w.launchUser(fb);
  w.buffer(a.market, 10_000n * U); w.buffer(b.market, 10_000n * U); const pa = w.pool(a, 100_000n * U), pb = w.pool(b, 100_000n * U), k = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "600" } });
  await w.run(k, 4_000, () => w.M(a.market).markPrice === 100n * U && w.M(b.market).markPrice === 100n * U);
  for (let i = 0; i < 7; i++) { assert.ok(w.fill(w.sit(pa, 33n * U), true, 1_500_000n).ok); assert.ok(w.fill(w.sit(pb, 230n * U), true, 10n * U).ok); }
  const to = [86_500_000n, 50n * U], at = [86_600_000n, 89_100_000n];
  for (let i = 0; i < 80 && (w.M(a.market).markPrice > at[0] || w.M(b.market).markPrice > at[1]); i++) { w.pass(2_000); [fa, fb].forEach((f, j) => { w.post(f, to[j]); if (w.M([a, b][j].market).markPrice > at[j]) crank(w, [a, b][j], f); }); }
  const k2: Keeper = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "60" } }), sent: string[] = []; let may = false;
  w.fault = (m, x) => { if (m !== "sendTransaction") return undefined; const tx = Transaction.from(x[0]); if (op(w, tx, 22) < 0) return undefined; if (!may) return Promise.reject(new Error("503")); sent.push(writes(tx, a.market) ? "flat" : "falls"); return undefined; };
  await w.run(k2, 4_000); may = true; await w.run(k2, 20_000, () => sent.length > 0); c.diagnostic(sent.join(" ")); assert.equal(sent[0], "falls");
});

test("W_JUST_OVER a pool that is 0.4 % over its stop line is not left alone: the winning seat is marked", T, async (c) => {
  const w = new SeatWorld(), f = w.pushFeed("H", 100n * U, 1_000_000n * U), l = w.launchUser(f); w.buffer(l.market, 10_000n * U); const p = w.pool(l, 50_000n * U), k = w.launchKeeper({ env: { LEAN_RPC_PER_MIN: "600" } });
  await w.run(k, 4_000, () => w.M(l.market).markPrice === 100n * U); const s = w.sit(p, 7_000n * U); assert.ok(w.fill(s, true, 80n * U).ok);
  for (let i = 0; i < 200 && w.M(l.market).markPrice < 204_500_000n; i++) { w.pass(4_000); w.post(f, 204_600_000n); crank(w, l, f); }
  w.post(f, 204_600_000n); await w.run(k, 20_000); c.diagnostic(`mark ${usd(w.M(l.market).markPrice)}, ${k.winners.stats.asked} asked`); assert.ok(k.winners.stats.asked > 0 && (w.get(s.seat)!.data[6] === 2 || !w.P(s).legs.some((x) => x.rawBasis > 0n)), "neither marked nor closed");
});
