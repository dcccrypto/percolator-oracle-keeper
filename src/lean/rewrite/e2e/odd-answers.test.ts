/**
 * The launch keeper when something is odd: a node that answers wrongly, late, in part or not at all, a clock that is set back, a key short of SOL, a full disk; and states of the chain in which it has to do something,
 * or has to be quiet. Every case is something that went wrong once.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import { loadRewriteConfig } from "../config.js";
import { LaunchKeeper } from "../launch.js";
import { runRewrite } from "../main.js";
import { missingPush, USER_TERMS } from "./pushworld.js";
import { SeatWorld, type Seat } from "./seatworld.js";
import { FR, U, core, test } from "./world.js";

const T = { skip: missingPush, timeout: 600_000 }, PER_MIN = { LEAN_RPC_PER_MIN: "600" };
const open = (w: SeatWorld, s: Seat) => !!w.get(s.pfl) && w.P(s).legs.some((l) => l.rawBasis > 0n), ops = (w: SeatWorld, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op)).length;
const posts = (w: SeatWorld) => { for (let at = 10_000; at < 1_500_000; at += 10_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) if (f.live) { w.post(f, f.price); void w.tell(f.key); } } }); };
const move = (w: SeatWorld, pct: bigint) => { for (const f of w.feeds) { w.post(f, (U * pct) / 100n); void w.tell(f.key); } };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
/** the node gives one answer of its own, for the first read that asks for `key` (or the first read at all) */
const odd = (w: SeatWorld, key: PublicKey | null, answer: (keys: PublicKey[]) => unknown, times = 1) => { const seen = { n: 0 }; w.fault = (m, a) => (m === "getMultipleAccounts" && seen.n < times && (!key || (a[0] as PublicKey[]).some((x) => x.equals(key))) ? (seen.n++, answer(a[0])) : undefined); return seen; };
/** one market of a user with a pool, `n` longs of `usd` dollars with `bps` of margin, a keeper that serves them, pushers who post every 10 s */
async function stage(n: number, usd: bigint, o: { bps?: bigint; pool?: bigint } = {}) {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: PER_MIN }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); w.buffer(l.market, 5_000n * U); const p = w.pool(l, (o.pool ?? 130_000n) * U);
  const sit = (size = usd) => { const s = w.sit(p, (size * U * (o.bps ?? 2_165n)) / 10_000n), r = w.fill(s, true, size * U); assert.ok(r.ok, `fill ${r.code}`); return s; }, all = Array.from({ length: n }, () => sit());
  posts(w); await w.run(k, 40_000); const had = w.M(l.market).buffer; return { w, f, k, l, p, all, sit, had, paid: () => had - w.M(l.market).buffer };
}
/** markets on Pyth feeds, each with a trade of $100 between two accounts */
async function pyth(n: number, told: boolean) {
  const w = new SeatWorld(), feeds = Array.from({ length: n }, (_, i) => w.feed(`P${i}`, U)), k = w.launchKeeper({ told, env: PER_MIN }); await w.run(k, 5_000); const l = feeds.map((f) => w.launch(f)); await w.run(k, 120_000, () => l.every((x) => w.M(x.market).markPrice > 0n));
  for (const x of l) w.trade(x.market, w.trader(1_000n * U), w.trader(1_000n * U), 100n * U); await w.run(k, 15_000); return { w, k, feeds, l };
}
/** a pool that is past its loss stop (written into its config, at a flat price): the keeper marks the longs, to close them */
async function past(n: number) {
  const s = await stage(n, 1_500n, { bps: 9_000n, pool: 50_000n }), { w, p } = s;
  const lose = (x: bigint) => { const a = w.get(p.cfg)!, d = Buffer.from(a.data); d.writeBigUInt64LE(x, 392); w.set(p.cfg, d, a.owner, a.lamports); }, marked = (x: Seat) => w.get(x.seat)!.data[6] === 2;
  return { ...s, lose, marked };
}

// ---- the keeper as it is started
/** main.ts as on devnet, with a node on HTTP in front of the test chain; `during` runs beside the keeper, which is then stopped */
async function started(w: SeatWorld, env: Record<string, string>, fault: (method: string, params: any[]) => number | null, during: (lines: string[]) => Promise<void>) {
  const conn = w.conn as any, acct = (a: any) => (a ? { data: [Buffer.from(a.data).toString("base64"), "base64"], executable: false, lamports: a.lamports, owner: a.owner.toBase58(), rentEpoch: 0 } : null);
  const answer: Record<string, (p: any[]) => Promise<unknown> | unknown> = {
    getGenesisHash: () => "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    getSlot: () => w.slot, getEpochInfo: () => ({ absoluteSlot: w.slot, blockHeight: w.slot, epoch: 1, slotIndex: 0, slotsInEpoch: 432_000 }),
    getLatestBlockhash: async () => ({ context: { slot: w.slot }, value: await conn.getLatestBlockhash() }),
    getMultipleAccounts: async (p) => { const r = await conn.getMultipleAccountsInfoAndContext(p[0].map((x: string) => new PublicKey(x)), p[1]); return { context: r.context, value: r.value.map(acct) }; },
    getProgramAccounts: async (p) => { const r = await conn.getProgramAccounts(new PublicKey(p[0]), p[1]); return { context: r.context, value: r.value.map((x: any) => ({ pubkey: x.pubkey.toBase58(), account: acct(x.account) })) }; },
    getSignatureStatuses: (p) => conn.getSignatureStatuses(p[0]), simulateTransaction: (p) => conn.simulateTransaction(VersionedTransaction.deserialize(Buffer.from(p[0], "base64"))), sendTransaction: (p) => conn.sendRawTransaction(Buffer.from(p[0], "base64"), p[1]),
  };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const x of req) chunks.push(x as Buffer); const j = JSON.parse(Buffer.concat(chunks).toString()), say = (status: number, body: object) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, ...body })); };
    const status = fault(j.method, j.params ?? []); if (status !== null) return say(status, { error: { code: -32005, message: "Too Many Requests" } });
    try { say(200, { result: await answer[j.method](j.params ?? []) }); } catch (e: any) { say(200, { error: { code: -32002, message: String(e?.message ?? e) } }); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-")), key = path.join(dir, "key.json"); fs.writeFileSync(key, JSON.stringify([...w.keeperKey.secretKey]), { mode: 0o600 });
  const lines: string[] = [], before = process.listeners("SIGINT"), term = process.listeners("SIGTERM"), url = `http://127.0.0.1:${(server.address() as any).port}`;
  const run = runRewrite({ ...w.manifest(), network: "devnet" }, { LEAN_KEEPER: "launch", LEAN_CLUSTER: "devnet", LEAN_RPC_URL: url, LEAN_KEYPAIR: key, LEAN_WS_URL: "off", LEAN_RPC_FALLBACKS: "off", LEAN_RPC_PER_MIN: "600", LEAN_INFLIGHT_FILE: path.join(dir, "inflight.json"), ...env }, ["--live"], (l) => { lines.push(l); }, () => undefined);
  run.catch(() => undefined); try { await Promise.race([during(lines), run]); } finally {
    for (const [name, had] of [["SIGINT", before], ["SIGTERM", term]] as const) for (const f of process.listeners(name)) if (!had.includes(f)) { (f as () => void)(); process.removeListener(name, f); }
    server.closeAllConnections(); server.close(); await run.finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
}
const until = async (done: () => boolean, ms: number) => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 100)); };

test("W_429 the keeper as it is started is told of a node that is crowded: what it could not send it knows as refused for too many requests, not as an answer that never came", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("T0", U); w.launchUser(f); let said = "";
  await started(w, {}, (m) => (m === "sendTransaction" ? 429 : null), async (lines) => { await until(() => lines.some((l) => l.startsWith("NOT SENT")), 20_000); said = lines.find((l) => l.startsWith("NOT SENT")) ?? "nothing was said"; });
  assert.match(said, /429|Too Many Requests/i);
});

test("W_DISK a health file that can not be written is said in the log, and nothing half written is left", T, async () => {
  const w = new SeatWorld(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "health-")), file = path.join(dir, "health.json"); fs.mkdirSync(file);
  try {
    await started(w, { LEAN_HEALTH_FILE: file, LEAN_HEALTH_MS: "200" }, () => null, async (lines) => { await until(() => lines.some((l) => /health file can not be written/.test(l)), 5_000); assert.ok(lines.some((l) => /health file can not be written/.test(l)), lines.slice(-5).join("\n")); });
    assert.deepEqual(fs.readdirSync(dir), ["health.json"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("W_VERDICT a node that simulated a transaction and says that it fails is not handed the same one again without the simulation", T, async () => {
  const w = new SeatWorld(), k = w.launchKeeper({ env: PER_MIN }); let sends = 0; w.fault = (m) => { if (m !== "sendTransaction") return undefined; sends++; throw new Error("Transaction simulation failed: Attempt to debit an account but found no record of a prior credit."); };
  const r = await k.chain.fire([SystemProgram.transfer({ fromPubkey: w.keeperKey.publicKey, toPubkey: w.admin.publicKey, lamports: 1 })], true, false, 5_000); assert.ok(!r.ok); assert.equal(sends, 1);
});

// ---- the clock
test("W_CLOCK the machine's clock is set back by five minutes while a round runs: the pause after it is as short as always", T, async () => {
  const w = new SeatWorld(), real = Date.now; let back = 0; Date.now = () => real() - back;
  try {
    const k = new LaunchKeeper({ gatherMs: 0, cfg: loadRewriteConfig(w.manifest(), PER_MIN), conn: w.conn, watch: null, payer: w.keeperKey, live: true, log: () => undefined }); await k.round(); await k.quiet();
    w.fault = (m) => { if (m === "getMultipleAccounts") back = 300_000; return undefined; }; const pause = await k.round(); await k.quiet(); assert.equal(back, 300_000); assert.ok(pause <= 10_000, `${pause} ms`); assert.ok(k.stats.roundMs >= 0, `${k.stats.roundMs} ms`);
  } finally { Date.now = real; }
});

// ---- answers that are wrong
test("W_AHEAD one answer is 5,000 slots ahead of all others: the price falls by 30 % after it and the traders are closed all the same", T, async () => {
  const s = await stage(5, 1_000n), { w, k, all } = s; const seen = odd(w, null, (keys) => ({ context: { slot: w.slot + 5_000 }, value: keys.map((x) => w.get(x)) })); await w.run(k, 4_000); assert.equal(seen.n, 1); w.fault = () => undefined; assert.ok(k.chain.slot <= w.slot, `${k.chain.slot}`);
  move(w, 70n); await w.run(k, 120_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x)), k.health().reasons.join()); assert.equal(s.paid(), 0n);
});

test("W_AHEAD_WS a price is told with a slot far ahead and the price update is lost: the market is moved again a moment later", T, async () => {
  const { w, k, feeds: [f], l: [l] } = await pyth(1, true), send = w.accept.bind(w); let lost = 0; w.accept = (raw: Buffer) => (lost++ ? send(raw) : "lost");
  w.post(f, (U * 98n) / 100n); const a = w.get(f.key)!; for (const x of [...w.listens.values()]) if (!x.program && x.key === f.key.toBase58()) x.f(a, { slot: w.slot + 5_000 }); await settle(); await k.quiet(); assert.ok(k.chain.slot <= w.slot, `${k.chain.slot}`); assert.equal(lost, 0, "nothing is sent for such a price");
  w.post(f, (U * 80n) / 100n); await w.run(k, 60_000, () => w.M(l.market).markPrice < (U * 99n) / 100n); assert.ok(lost > 0); assert.ok(w.M(l.market).markPrice < (U * 99n) / 100n, `the mark is ${w.M(l.market).markPrice}`);
});

test("W_REFUSE one answer about a new market is from before it was made: the market is served all the same", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("T0", U), k = w.launchKeeper({ told: true, env: PER_MIN }); await w.run(k, 5_000); const l = w.launchUser(f);
  const seen = odd(w, l.market, (keys) => ({ context: { slot: w.slot - 30 }, value: keys.map((x) => (x.equals(l.market) ? { data: Buffer.alloc(10), owner: PublicKey.default, lamports: 1_000_000, executable: false } : w.get(x))) }));
  await w.run(k, 60_000, () => k.served.has(l.market.toBase58())); assert.equal(seen.n, 1); assert.ok(k.served.has(l.market.toBase58()), k.registry.launches.get(l.market.toBase58())?.why);
});

test("W_OLD_POOL a node that is behind does not show a pool's config yet: the pool stays known", T, async () => {
  const s = await stage(5, 1_000n), { w, k, l, p } = s, lp = () => k.controllers.rcs.get(l.market.toBase58())?.lp?.toBase58(); assert.equal(lp(), p.lp.pfl.toBase58());
  const seen = odd(w, p.cfg, (keys) => ({ context: { slot: w.slot - 30 }, value: keys.map((x) => (x.equals(p.cfg) ? { data: Buffer.alloc(0), owner: PublicKey.default, lamports: 1_000_000, executable: false } : w.get(x))) })); move(w, 85n); let gone = false; await w.run(k, 20_000, () => { gone ||= seen.n > 0 && lp() !== p.lp.pfl.toBase58(); return seen.n > 0; }); assert.equal(seen.n, 1); assert.ok(!gone && lp() === p.lp.pfl.toBase58(), `${lp()}`);
});

test("W_NO_SEAT one answer does not show the seat of a trader: it is asked for again in seconds, not after a minute", T, async () => {
  const s = await stage(0, 1_000n), { w } = s, him = s.sit(), k = w.launchKeeper({ told: true, env: PER_MIN }); const seen = odd(w, him.seat, (keys) => ({ context: { slot: k.book.rows.get(him.pfl.toBase58())?.slot ?? w.slot }, value: keys.map((x) => (x.equals(him.seat) ? null : w.get(x))) }));
  await w.run(k, 25_000); assert.equal(seen.n, 1); assert.ok(k.seats.get({ key: him.pfl.toBase58(), owner: him.seat } as any));
});

test("W_OLD_PRICE a node that is behind gives the price of before the fall with every read: the traders are closed all the same", T, async () => {
  const s = await stage(3, 1_000n), { w, k, f, l, all } = s, slot = w.slot, old = w.get(f.key)!, under = (k as any).under; (k as any).under = () => []; move(w, 86n); await w.run(k, 120_000, () => w.M(l.market).markPrice <= (U * 894n) / 1_000n); (k as any).under = under; assert.ok(all.every((x) => open(w, x)));
  w.fault = (m, a) => (m === "getMultipleAccounts" && (a[0] as PublicKey[]).some((x) => x.equals(f.key)) ? { context: { slot }, value: (a[0] as PublicKey[]).map((x) => (x.equals(f.key) ? old : w.get(x))) } : undefined);
  await w.run(k, 20_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x)), `the keeper holds the price ${k.prices.feeds.get(l.market.toBase58())?.price}`);
});

test("W_SHORT_ANSWER two answers are shorter than what was asked for: nobody counts as gone", T, async () => {
  const s = await stage(5, 1_000n), { w, k, l, all } = s; move(w, 86n); await w.run(k, 35_000, () => w.M(l.market).markPrice <= (U * 93n) / 100n); (k.book as any).lastMs = w.ms;
  let cut = 0; w.fault = (m, a) => { if (m !== "getMultipleAccounts" || cut >= 2) return undefined; const keys = a[0] as PublicKey[], at = keys.findIndex((y) => all.some((x) => y.equals(x.pfl))); if (at < 0) return undefined; cut++; return { context: { slot: w.slot }, value: keys.slice(0, at).map((x) => w.get(x)) }; };
  for (let i = 0; i < 2; i++) { await k.round(); await k.quiet(); w.pass(1_200); } assert.equal(cut, 2); assert.equal(all.filter((x) => k.book.rows.get(x.pfl.toBase58())?.none).length, 0);
});

test("W_FORCED_ODD while a pool has its winners closed, a node that is behind gives its old books and no seat: neither is believed", T, async () => {
  const s = await past(3), { w, k, l, p, all, lose, marked } = s, x = all[0], key = x.pfl.toBase58(), winners = k.winners as any, loss = () => winners.books.get(l.market.toBase58())?.loss, slot = w.slot, old = w.get(p.cfg)!; w.pass(4_000);
  lose(15_000n * U); await k.round(); await k.quiet(); assert.equal(loss(), 15_000n * U); let seen = odd(w, p.cfg, (keys) => ({ context: { slot }, value: keys.map((y) => (y.equals(p.cfg) ? old : w.get(y))) })); await k.round(); await k.quiet(); assert.equal(seen.n, 1); assert.equal(loss(), 15_000n * U, "the old books took the place of the new ones");
  w.fault = () => undefined; await w.run(k, 60_000, () => marked(x) && winners.marked.get(key)?.since != null); assert.ok(marked(x)); seen = odd(w, x.seat, (keys) => ({ context: { slot: w.slot - 30 }, value: keys.map((y) => (y.equals(x.seat) ? null : w.get(y))) })); await k.round(); await k.quiet(); assert.equal(seen.n, 1); assert.ok(winners.marked.has(key), "he counts as filled");
});

test("W_RESTART the keeper is restarted while winners are marked and the pool is well again: they are filled all the same", T, async (c) => {
  const s = await past(3), { w, k, all, lose, marked } = s; /* (none of its closes leaves: all are left to the next one) */ w.fault = (m: string, a: any[]) => { if (m === "sendTransaction" && Transaction.from(a[0]).instructions.some((i) => i.programId.equals(w.ids.risk_controller) && i.data[0] === 16)) throw new Error("fetch failed"); return undefined; }; lose(15_000n * U); await w.run(k, 60_000, () => all.every(marked)); w.pass(2_000); w.fault = () => undefined; assert.ok(all.every(marked)); assert.equal(ops(w, "risk_controller:16"), 0);
  lose(0n); const next = w.launchKeeper({ told: true, env: PER_MIN }), at = w.slot; await w.run(next, 45_000, () => !all.some((x) => open(w, x))); c.diagnostic(`closed ${w.slot - at} slots after the restart`); assert.equal(all.filter((x) => open(w, x)).length, 0, `${all.filter(marked).length} are still marked`);
});

// ---- answers that are slow or missing
/** every answer of accounts by their addresses says that there is none at this one */
const nobody = (w: SeatWorld, key: PublicKey) => { w.fault = (m, a) => (m === "getMultipleAccounts" && (a[0] as PublicKey[]).some((x) => x.equals(key)) ? { context: { slot: w.slot }, value: (a[0] as PublicKey[]).map((x) => (x.equals(key) ? null : w.get(x))) } : undefined); };
test("W_NULL_SEAT the node says for minutes that there is no such account, for one trader; his market still counts his contracts: he is closed at his line like the others, and health tells it until then", T, async (c) => {
  const { w, k, f, l, all: [him, other], paid } = await stage(2, 1_000n); nobody(w, him.pfl); for (let i = 1; i <= 6; i++) w.later.push({ ms: w.ms + 60_000 + i * 5_000, f: () => { w.post(f, U - (U * BigInt(i) * 3n) / 100n); void w.tell(f.key); } }); let code = 0, at = 0, his = 0; const t = w.slot;
  await w.run(k, 55_000); assert.equal(k.health().code, 2); assert.match(k.health().reasons.join(), /1 accounts that no answer has in it/);
  const its = k as any, row = k.book.rows.get(him.pfl.toBase58())!, asked = () => its.wants([row]).must.includes(him.pfl.toBase58()); assert.equal(row.none, false); assert.equal(asked(), true, "read in every round"); row.none = true; row.sure = false; assert.equal(asked(), true, "one answer only: asked again at once"); row.sure = true; assert.equal(asked(), false, "two answers, and his market does not count him"); row.none = row.sure = false; for (let i = 1; i <= 3; i++) await w.run(k, 60_000, () => { code = Math.max(code, k.health().code); if (!at && !open(w, other)) at = w.slot; if (!his && !open(w, him)) his = w.slot; return at > 0 && his > 0; });
  c.diagnostic(`closed after ${his - t} slots, the other after ${at - t}; code ${code}; paid ${paid()}`); assert.ok(at > 0 && his > 0 && his <= at + 15, `${his} ${at}`); assert.equal(paid(), 0n); await w.run(k, 40_000); assert.equal(k.health().code, 0, k.health().reasons.join()); assert.ok(l);
});
test("W_NULL_MARKET the node says for minutes that a market with positions does not exist: that is code 2 within 20 s and stays, and the market is served on as soon as it is there again", T, async () => {
  const { w, k, l, f, all, paid } = await stage(2, 1_000n), key = l.market.toBase58(); assert.equal(k.health().code, 0); nobody(w, l.market); await w.run(k, 20_000); assert.equal(k.health().code, 2); assert.match(k.health().reasons.join(), /no answer has in it/); await w.run(k, 200_000); assert.equal(k.health().code, 2); assert.ok(k.served.has(key), "given up"); w.fault = () => undefined; await w.run(k, 10_000); w.post(f, (U * 70n) / 100n); void w.tell(f.key); await w.run(k, 120_000, () => !all.some((x) => open(w, x))); assert.ok(!all.some((x) => open(w, x))); assert.equal(paid(), 0n);
});
test("W_HANGING one batch of price updates gets no answer and another fails: the failed one is sent again while the first still hangs", T, async () => {
  const { w, k, feeds } = await pyth(12, false); for (const f of feeds) w.post(f, (U * 97n) / 100n); let sends = 0, release = () => {};
  w.fault = (m, a) => { if (m !== "sendTransaction" || !Transaction.from(a[0]).instructions.some((x) => x.programId.equals(w.ids.feed_relay))) return undefined; sends++; if (sends === 1) return new Promise((_, no) => { release = () => no(new Error("503 Service Unavailable")); }); if (sends <= 3) throw new Error("503 Service Unavailable"); return undefined; };
  await k.round(); const first = sends; assert.ok(first >= 3, `${first}`); for (let i = 0; i < 2; i++) { w.pass(2_000); await k.round(); } const then = sends; release(); w.fault = () => undefined; await k.quiet(); assert.ok(then > first, `${first} sends, and ${then} two rounds later`);
});

test("W_SLOW_ANSWER an op 22 gets its failure only when the next one is on its way: what is known about the next one stays", T, async () => {
  const s = await stage(2, 1_000n), { w, k, l, all } = s, under = (k as any).under; (k as any).under = () => []; move(w, 85n); await w.run(k, 120_000, () => w.M(l.market).markPrice <= (U * 89n) / 100n); (k as any).under = under;
  let n = 0, release = () => {}; w.fault = (m, a) => { if (m !== "sendTransaction" || !Transaction.from(a[0]).instructions.some((x) => x.programId.equals(w.ids.risk_controller) && x.data[0] === 22)) return undefined; if (!n++) return new Promise((_, no) => { release = () => no(new Error("503 Service Unavailable")); }); w.lag = 20; return undefined; };
  await k.round(); w.pass(4_800); await k.round(); assert.ok(n >= 2, `${n} op 22`); const sig = () => (k as any).asked.get(all[0].pfl.toBase58())?.sig, live = sig(); assert.ok(live); release(); await k.quiet(); assert.equal(sig(), live);
});

test("W_LATE transactions that land 12 slots after they were sent were not lost: no higher fee stays for them", T, async () => {
  const s = await stage(3, 1_000n), { w, k, l, all } = s; w.lag = 12; move(w, 70n); await w.run(k, 90_000, () => !all.some((x) => open(w, x))); await w.run(k, 30_000); assert.ok(!all.some((x) => open(w, x)));
  assert.equal(k.chain.fees.tip([l.market.toBase58()]), k.chain.fees.first); assert.deepEqual(k.health().fees.raised, []);
});

// ---- what has to be done
test("W_POOR a key short of SOL still clears the units that keep a market from taking any order", T, async () => {
  const s = await stage(1, 500n), { w, k, p, all: [him] } = s, units = () => w.P(p.lp).legs.reduce((n, l) => n + l.rawBasis, 0n); (k as any).under = () => []; (k as any).stop = async () => {}; /* (only the Core closes him) */
  w.set(w.keeperKey.publicKey, Buffer.alloc(0), SystemProgram.programId, 50_000_000); move(w, 78n); await w.run(k, 400_000, () => !open(w, him)); assert.ok(!open(w, him)); await w.run(k, 20_000, () => units() === 0n); assert.equal(units(), 0n);
});

test("W_MIN_MARGIN a seat under the least margin of its market, though above the line, is closed", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("MIN", 100n * U, 1_000_000n * U), l = w.launch(f, { terms: { ...USER_TERMS, minMm: 5n * U }, guardian: w.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); w.buffer(l.market, 10_000n * U);
  const p = w.pool(l, 50_000n * U), k = w.launchKeeper({ env: PER_MIN }); await w.run(k, 4_000, () => w.M(l.market).markPrice === 100n * U); const s = w.sit(p, 6n * U); assert.ok(w.fill(s, true, 250_000n).ok); await w.run(k, 25_000);
  w.post(f, 90n * U); await w.run(k, 60_000, () => !open(w, s)); assert.ok(!open(w, s), `${k.stats.under} op 22, health ${k.health().code}`);
});

test("W_ENDED_FEES a market that is resolved and empty is served until its fees are paid out", T, async () => {
  const s = await stage(0, 0n), { w, l, p } = s, him = w.sit(p, 5_000n * U), k = w.launchKeeper({ env: PER_MIN }); assert.ok(w.fill(him, true, 6_000n * U).ok); assert.ok(w.fill(him, false, 6_000n * U, true).ok); assert.ok(w.M(l.market).rewardAccrued >= 10n * U);
  w.pass(1_900_000); w.must([core.startWindDown(w.ids.percolator, { market: l.market })]); w.must([core.resolveMarket(w.ids.percolator, { market: l.market })]); await w.run(k, 30_000, () => w.M(l.market).rewardAccrued === 0n); assert.equal(w.M(l.market).rewardAccrued, 0n);
});

test("W_STILL a price that does not move and price updates that are not taken: health says 2 when anybody may end the market", T, async () => {
  const s = await stage(1, 500n), { w, k, l } = s; w.later.length = 0; w.fault = (m) => (m === "sendTransaction" ? Promise.reject(new Error("503 Service Unavailable")) : undefined); w.pass(1_900_000); move(w, 100n); await w.run(k, 20_000);
  assert.ok(w.send([core.startWindDown(w.ids.percolator, { market: l.market })]).ok, "anybody may end it"); const h = k.health(); assert.ok(h.undone.work.some((x) => x.what === `mark/${l.market.toBase58()}`), h.reasons.join()); assert.equal(h.code, 2);
});

test("W_UNPAID a market that winds down with gains that wait is not the one left out when there are too many markets", T, async () => {
  const w = new SeatWorld(), made = ["WD", "O0", "O1", "O2"].map((name) => { const f = w.pushFeed(name, 100n * U, 1_000_000n * U), l = w.launchUser(f); w.buffer(l.market, 1_000n * U); return { f, l, p: w.pool(l, name === "WD" ? 50_000n * U : 5_000n * U) }; }), [end, ...others] = made;
  const first = w.launchKeeper({ env: PER_MIN }), M = () => w.M(end.l.market); await w.run(first, 30_000, () => made.every((x) => w.M(x.l.market).markPrice === 100n * U)); for (const o of others) assert.ok(w.fill(w.sit(o.p, 10n * U), true, 50_000n).ok);
  const win = w.sit(end.p, 2_000n * U); assert.ok(w.fill(win, true, 50n * U).ok); w.post(end.f, 108n * U); await w.run(first, 60_000, () => M().markPrice >= 105n * U); w.pass(1_900_000); w.must([core.startWindDown(w.ids.percolator, { market: end.l.market })]);
  for (const pfl of [win.pfl, end.p.lp.pfl]) w.must([core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: pfl, markets: [end.l.market] }), core.clearDeadLeg(w.ids.percolator, { market: end.l.market, portfolio: pfl })]); assert.ok(M().totalPosPnl > 0n); assert.equal(M().oiLong, 0n);
  const k = w.launchKeeper({ env: { ...PER_MIN, LEAN_MAX_MARKETS: "3" } }); await w.run(k, 20_000, () => M().totalPosPnl === 0n); assert.equal(M().status, core.STATUS.RESOLVED); assert.equal(M().totalPosPnl, 0n);
});

test("W_FLAT_POOL a list of accounts leaves out a pool that holds nothing: the pool is read all the same and its traders are closed", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("FLAT", 100n * U, 1_000_000n * U), l = w.launchUser(f); w.buffer(l.market, 10_000n * U); const p = w.pool(l, 50_000n * U), longs = Array.from({ length: 3 }, () => w.sit(p, 212n * U)), shorts = Array.from({ length: 3 }, () => w.sit(p, 2_000n * U));
  await w.run(w.launchKeeper({ env: PER_MIN }), 4_000, () => w.M(l.market).markPrice === 100n * U); for (const s of longs) assert.ok(w.fill(s, true, 10n * U).ok); for (const s of shorts) assert.ok(w.fill(s, false, 10n * U).ok); assert.equal(w.P(p.lp).legs.length, 0);
  const k = w.launchKeeper({ env: PER_MIN }), lp = p.lp.pfl.toBase58(); w.list = (rows) => rows.filter((r) => r.pubkey.toBase58() !== lp); await w.run(k, 4_000, () => k.book.rows.has(longs[0].pfl.toBase58())); w.list = (rows) => rows;
  await w.run(k, 6_000); assert.ok(k.book.rows.has(lp), "its own read did not bring the pool back"); w.post(f, 65n * U); posts(w); await w.run(k, 150_000, () => !longs.some((s) => open(w, s))); assert.equal(longs.filter((s) => open(w, s)).length, 0);
});

test("W_LOST_SEAT a list of accounts leaves out a seat of a pool with a side that is too large: the seat is read again, for op 23", T, async () => {
  const w = new SeatWorld(), f = w.pushFeed("L23", 100n * U, 1_000_000n * U), l = w.launchUser(f); w.buffer(l.market, 10_000n * U); const p = w.pool(l, 50_000n * U), k = w.launchKeeper({ env: PER_MIN }); await w.run(k, 4_000, () => w.M(l.market).markPrice === 100n * U);
  const long = w.sit(p, 15_000n * U), short = w.sit(p, 40_000n * U); assert.ok(w.fill(long, true, 80n * U).ok); assert.ok(w.fill(short, false, 80n * U).ok); await w.run(k, 25_000);
  const crank = FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: f.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator }); for (let i = 0; i < 40 && w.M(l.market).markPrice < 380n * U; i++) { w.pass(30_000); w.post(f, 400n * U); for (let j = 0; j < 15; j++) { w.pass(400); w.send([crank]); } }
  const key = long.pfl.toBase58(); k.book.rows.get(key)!.lost = true; /* (what a list without him does) */ const markets = new Map(k.markets).set(l.market.toBase58(), w.M(l.market)), pools = [{ market: l.market.toBase58(), name: "L23", cfg: p.cfg, lp: p.lp.pfl, relayCfg: l.relay, source: f.key, priced: BigInt(w.slot) }];
  assert.ok(k.winners.wants(pools, markets, k.book.rows, w.slot).must.some((x) => x.toBase58() === key));
});

test("W_HUNDRED a round that must read exactly 100 accounts still has a place for the others", T, async () => {
  const s = await stage(1, 500n), { w, k } = s, mine = k as any, spare = Keypair.generate().publicKey, wants = mine.wants.bind(mine), stop = k.winners.wants.bind(k.winners); let pad: PublicKey[] = [], size = 0, seen = 0;
  mine.wants = (x: unknown) => ({ ...wants(x), rest: [] }); (k.winners as any).wants = (...a: Parameters<typeof stop>) => ({ must: [...stop(...a).must, ...pad], may: [spare] }); w.fault = (m, a) => { if (m === "getMultipleAccounts") { size += a[0].length; if ((a[0] as PublicKey[]).some((x) => x.equals(spare))) seen++; } return undefined; };
  await k.round(); await k.quiet(); assert.equal(seen, 1); assert.ok(size <= 100, `${size}`); 
  // (what else is in a round changes: only those count that had exactly 100 besides the spare one)
  let full = 0, had = 0; for (let i = 0; i < 80 && full < 12; i++) { pad = Array.from({ length: Math.max(0, pad.length + 100 - (size - seen)) }, () => Keypair.generate().publicKey); size = seen = 0; w.pass(1_000); await k.round(); await k.quiet(); if (size - seen === 100) { full++; had += seen; } }
  assert.equal(full, 12); assert.ok(had >= 1 && had <= 6, `the spare account was read in ${had} of 12`);
});

// ---- what needs no alarm
test("W_QUIET_PRICE a feed that the program does not take, its range too wide or its time ahead of the chain's: no code 2, and nothing is sent for it", T, async () => {
  const w = new SeatWorld(), feeds = ["WIDE", "AHEAD"].map((n) => w.feed(n, 100n * U)), l = feeds.map((f) => w.launch(f)); for (const x of l) w.buffer(x.market, 10_000n * U); const pools = l.map((x) => w.pool(x, 50_000n * U)), k = w.launchKeeper({ env: PER_MIN });
  await w.run(k, 4_000, () => l.every((x) => w.M(x.market).markPrice === 100n * U)); for (const p of pools) assert.ok(w.fill(w.sit(p, 500n * U), true, 10n * U).ok);
  const spoil = () => { feeds.forEach((f, i) => { f.live = false; w.post(f, 93n * U); const a = w.get(f.key)!, d = Buffer.from(a.data); if (i) d.writeBigInt64LE(w.unix + 120n, 93); else d.writeBigUInt64LE(5n * U, 81); w.set(f.key, d, a.owner, a.lamports); }); }; spoil(); const refused = k.cranks.stats.refused;
  for (let i = 0; i < 6; i++) { await w.run(k, 5_000); spoil(); } const h = k.health(); assert.deepEqual(h.undone.work.filter((x) => x.what.startsWith("mark/")), []); assert.notEqual(h.code, 2, h.reasons.join()); assert.equal(k.cranks.stats.refused, refused);
});

test("W_QUIET_POOL a Pyth pool that holds nothing can not take a seat over: a seat that is not broke is no code 2", T, async () => {
  const w = new SeatWorld(), f = w.feed("ZERO", 100n * U), l = w.launch(f, { terms: { maxMoveBps: 50n } }); w.buffer(l.market, 10_000n * U); const p = w.pool(l, 50_000n * U), k = w.launchKeeper({ env: PER_MIN }); await w.run(k, 4_000, () => w.M(l.market).markPrice === 100n * U);
  const long = w.sit(p, 215n * U), short = w.sit(p, 500n * U); assert.ok(w.fill(long, true, 10n * U).ok); assert.ok(w.fill(short, false, 10n * U).ok); assert.equal(w.P(p.lp).legs.length, 0);
  w.post(f, 82n * U); await w.run(k, 60_000, () => w.M(l.market).markPrice <= 82n * U); await w.run(k, 20_000); assert.ok(open(w, long)); const h = k.health(); assert.deepEqual(h.undone.work.filter((x) => x.what.startsWith("under/")), []); assert.notEqual(h.code, 2, h.reasons.join());
});
