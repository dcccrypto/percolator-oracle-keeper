/** The feed log: paging, verification against the chain, wake signatures, sleeping, and what survives failures and restarts. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { MAGIC, MARKET_SIZE, MktOff, ADAPTER_CFG_SIZE, AdapterOff } from "../vendor/percolator-cli/lean/constants.js";
import { deriveOracleAuth } from "../vendor/percolator-cli/lean/instructions.js";
import { deriveRoot, ROOT_SIZE } from "./client.ts";
import { policyHashOf } from "./policy.ts";
import { PROG, SET, feedAccount } from "./testkit.ts";
import { expandUserPolicy, memoText, SOL_MINT, type FeedEvent } from "./user-policy.ts";
import { AWAKE_SEC, MARKET_CHECK_MS, MARKETS_PER_CHECK, MISSES_ALLOWED, PENDING_MAX, REFUSED_PER_LOOK, REWALK_SEC, USER_FEEDS_MAX, UserFeeds, feedLogAddress, namedOnce, type FeedConn, type UserFeedsOpts } from "./user-feeds.ts";

const ADMIN = Keypair.generate().publicKey, ADAPTER = Keypair.generate().publicKey, CORE = Keypair.generate().publicKey;
const T0 = 1_800_000_000;
const key = () => Keypair.generate().publicKey.toBase58();
const ev = (over: Partial<FeedEvent> = {}): FeedEvent => ({ pf: 1, op: "feed", f: key(), m: key(), s: "TKN", d: 6, u: -9, p: [["ps", key(), "SOL"]], t: "thin", g: [], ...over });
const feedFor = (e: FeedEvent, over: { hash?: Buffer; unitExp?: number; set?: PublicKey; owner?: PublicKey } = {}) => {
  const a = feedAccount({ policyHash: over.hash ?? policyHashOf(expandUserPolicy(e)), unitExp: over.unitExp ?? e.u, ...(over.set ? { set: over.set } : {}) });
  return over.owner ? { ...a, owner: over.owner } : a;
};
interface Entry { signature: string; err: unknown; memo: string | null; blockTime: number }

class Chain implements FeedConn {
  log: Entry[] = []; // newest first
  accounts = new Map<string, AccountInfo<Buffer>>();
  signers = new Map<string, PublicKey[]>();
  adapters: { pubkey: PublicKey; account: { data: Buffer } }[] = [];
  down = new Set<string>(); calls: { method: string; o?: any; n?: number }[] = []; private n = 0;
  private hit(method: string, o?: any, n?: number) { this.calls.push({ method, o, n }); if (this.down.has(method)) throw new Error(`${method}: 429`); }
  send(memo: string | null, blockTime = T0, signer: PublicKey = ADMIN, err: unknown = null) {
    const signature = `sig${++this.n}`;
    this.log.unshift({ signature, err, memo: memo === null ? null : `[${memo.length}] ${memo}`, blockTime }); this.signers.set(signature, [signer]);
    return signature;
  }
  /** the normal creation: account and memo in one transaction */
  create(e = ev(), at = T0) { this.accounts.set(e.f, feedFor(e)); this.send(memoText(e), at); return e; }
  async getSignaturesForAddress(a: PublicKey, o: { limit?: number; before?: string; until?: string }) {
    assert.equal(a.toBase58(), feedLogAddress(PROG, SET).toBase58());
    this.hit("sigs", o);
    let from = o.before ? this.log.findIndex((x) => x.signature === o.before) + 1 : 0, to = o.until ? this.log.findIndex((x) => x.signature === o.until) : -1;
    return this.log.slice(from, to < 0 ? this.log.length : to).slice(0, o.limit ?? 1000);
  }
  async getTransaction(sig: string) {
    this.hit("tx");
    const s = this.signers.get(sig);
    return s ? { meta: { err: null }, transaction: { message: { staticAccountKeys: [...s, Keypair.generate().publicKey], header: { numRequiredSignatures: s.length } } } } : null;
  }
  async getMultipleAccountsInfo(keys: PublicKey[]) { this.hit("accounts", undefined, keys.length); assert.ok(keys.length <= 100); return keys.map((k) => this.accounts.get(k.toBase58()) ?? null); }
  async getProgramAccounts(p: PublicKey, o: any) { this.hit("gpa", o); assert.equal(p.toBase58(), ADAPTER.toBase58()); return this.adapters.filter((a) => a.account.data.length === o.filters[0].dataSize); }
  /** an adapter for `feed` and its Core market */
  market(feed: string, over: { status?: number; oracleAuth?: PublicKey; owner?: PublicKey; core?: PublicKey; at?: PublicKey; hybrid?: boolean; quote?: boolean; /** open positions */ oi?: bigint } = {}) {
    const adapter = Keypair.generate().publicKey, market = over.at ?? Keypair.generate().publicKey, a = Buffer.alloc(ADAPTER_CFG_SIZE + (over.hybrid ? 16 : 0)), m = Buffer.alloc(MARKET_SIZE);
    a.writeUInt32LE(MAGIC.ADAPTER, 0); (over.core ?? CORE).toBuffer().copy(a, AdapterOff.percProg); market.toBuffer().copy(a, AdapterOff.market); Keypair.generate().publicKey.toBuffer().copy(a, AdapterOff.feedAccount); new PublicKey(feed).toBuffer().copy(a, over.quote ? AdapterOff.quoteFeed : AdapterOff.feedAccount);
    m.writeUInt32LE(MAGIC.MARKET, 0); m[MktOff.status] = over.status ?? 0; m.writeBigUInt64LE(over.oi ?? 0n, MktOff.oiLong); (over.oracleAuth ?? deriveOracleAuth(ADAPTER, adapter)[0]).toBuffer().copy(m, MktOff.oracleAuth);
    this.adapters.push({ pubkey: adapter, account: { data: a } });
    this.accounts.set(market.toBase58(), { data: m, owner: over.owner ?? CORE, lamports: 1, executable: false });
    return { market: market.toBase58(), /** positions in it are opened or closed */ oi: (n: bigint) => { m.writeBigUInt64LE(n, MktOff.oiLong); } };
  }
}
function setup(stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-uf-")), "state.json"), chain = new Chain()) {
  const root = Buffer.alloc(ROOT_SIZE); ADMIN.toBuffer().copy(root, 8);
  chain.accounts.set(deriveRoot(PROG)[0].toBase58(), { data: root, owner: PROG, lamports: 1, executable: false });
  const clock = { sec: T0 }, logs: string[] = [];
  const make = (marketsPerCheck?: number, places: Pick<UserFeedsOpts, "most" | "first" | "fine"> = {}) => new UserFeeds({ ...places, marketsPerCheck, conn: chain, programId: PROG, set: SET, adapterProgram: ADAPTER, coreProgram: CORE, stateFile, log: (l) => logs.push(l), now: () => clock.sec * 1000 });
  return { chain, clock, logs, make, uf: make(), stateFile };
}
const feeds = (u: UserFeeds) => u.active().map((l) => l.policy.feed).sort();

test("first run pages back to the start; later polls stop at the cursor; the memo field is enough (no getTransaction)", async () => {
  const { chain, uf } = setup();
  const old = chain.create();
  for (let i = 0; i < 2_300; i++) chain.send("hello");
  const recent = chain.create();
  await uf.poll();
  assert.deepEqual(feeds(uf), [old.f, recent.f].sort());
  const sigCalls = () => chain.calls.filter((c) => c.method === "sigs");
  assert.deepEqual(sigCalls().map((c) => [c.o.until, c.o.before !== undefined]), [[undefined, false], [undefined, true], [undefined, true]]);
  const newest = chain.log[0]!.signature;
  chain.calls.length = 0;
  const third = chain.create();
  await uf.poll();
  assert.deepEqual(sigCalls().map((c) => c.o.until), [newest]);
  assert.equal(feeds(uf).length, 3); assert.ok(feeds(uf).includes(third.f));
  assert.equal(chain.calls.filter((c) => c.method === "tx").length, 0);
  assert.equal(chain.calls.filter((c) => c.method === "accounts").length, 1, "one batched feed read; no market read without adapters");
});

test("a page that fails does not move the cursor: the walk resumes and nothing is lost", async () => {
  const { chain, uf } = setup();
  const old = chain.create();
  for (let i = 0; i < 1_200; i++) chain.send("x");
  const recent = chain.create();
  const real = chain.getSignaturesForAddress.bind(chain);
  let n = 0;
  chain.getSignaturesForAddress = async (a, o) => { if (++n === 2) throw new Error("429"); return real(a, o); };
  await uf.poll();
  assert.deepEqual(feeds(uf), [recent.f]);
  await uf.poll();
  assert.deepEqual(feeds(uf), [old.f, recent.f].sort());
});

test("a feed account not visible yet is retried (also across a restart), not lost", async () => {
  const { chain, uf, make, clock } = setup();
  const e = ev(); chain.send(memoText(e));
  await uf.poll(); assert.deepEqual(feeds(uf), []);
  chain.down.add("accounts"); clock.sec += 3_000; await uf.poll(); // a failed read is not an absence: nothing expires
  chain.down.clear(); clock.sec -= 2_900;
  const again = make(); chain.accounts.set(e.f, feedFor(e)); await again.poll();
  assert.deepEqual(feeds(again), [e.f]);
});

test("forged memos (hash mismatch, wrong owner, wrong set, wrong unit) are refused and cannot displace the real feed", async () => {
  const { chain, uf, logs } = setup();
  const real = chain.create();
  const lie = { ...real, p: [["ps", key(), "SOL"]] as FeedEvent["p"] };
  chain.send(memoText(lie)); // a stranger naming the real feed with another pool
  const owner = ev(), set = ev(), unit = ev();
  chain.accounts.set(owner.f, feedFor(owner, { owner: Keypair.generate().publicKey }));
  chain.accounts.set(set.f, feedFor(set, { set: Keypair.generate().publicKey }));
  chain.accounts.set(unit.f, feedFor(unit, { unitExp: -6 }));
  for (const e of [owner, set, unit]) chain.send(memoText(e));
  await uf.poll();
  assert.deepEqual(feeds(uf), [real.f]);
  assert.equal((uf.active()[0]!.policy.sources[0] as any).pool, real.p[0]![1]);
  assert.ok(logs.some((l) => l.startsWith("PFP REFUSE memos=4")));
  chain.send(memoText(lie)); await uf.poll();
  assert.equal((uf.active()[0]!.policy.sources[0] as any).pool, real.p[0]![1]);
});

test("junk is ignored with bounded memory: unparseable and failed memos cost nothing, unknown feeds are capped and expire", async () => {
  const { chain, uf, clock, stateFile } = setup();
  chain.send("junk"); chain.send(null); chain.send('{"pf":1,"op":"feed"}'); chain.send(memoText(ev()), T0, ADMIN, { InstructionError: [] });
  for (let i = 0; i < PENDING_MAX + 300; i++) chain.send(memoText(ev()));
  const e = chain.create();
  await uf.poll();
  assert.deepEqual(feeds(uf), [e.f]);
  const pending = () => JSON.parse(fs.readFileSync(stateFile, "utf8")).pending.length;
  assert.equal(pending(), PENDING_MAX);
  clock.sec += 2_000;
  for (let i = 0; i < 6; i++) await uf.poll();
  assert.equal(pending(), 0);
});

test("sleep and wake: asleep after 60 min; a wake the root admin signed revives it, a stranger's does not; unknown feeds cost no getTransaction", async () => {
  const { chain, uf, clock } = setup();
  const e = chain.create();
  await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  clock.sec = T0 + AWAKE_SEC; await uf.poll(); assert.deepEqual(feeds(uf), []);
  chain.send(memoText({ pf: 1, op: "wake", f: e.f }), clock.sec, Keypair.generate().publicKey);
  chain.send(memoText({ pf: 1, op: "wake", f: key() }), clock.sec);
  await uf.poll(); assert.deepEqual(feeds(uf), []);
  assert.equal(chain.calls.filter((c) => c.method === "tx").length, 1);
  chain.send(memoText({ pf: 1, op: "wake", f: e.f }), clock.sec);
  chain.down.add("tx"); await uf.poll(); assert.deepEqual(feeds(uf), []);
  chain.down.clear(); await uf.poll(); assert.deepEqual(feeds(uf), [e.f], "the failed check was retried");
  clock.sec += AWAKE_SEC - 1; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  clock.sec += 1; await uf.poll(); assert.deepEqual(feeds(uf), []);
});

test("first run: a wake is read before (newer than) the feed it wakes, and a copied creation memo never makes a feed younger", async () => {
  const { chain, uf, clock } = setup();
  const woken = chain.create(ev(), T0 - 2 * AWAKE_SEC), replayed = chain.create(ev(), T0 - 2 * AWAKE_SEC);
  chain.send(memoText({ pf: 1, op: "wake", f: woken.f }), T0 - 10);
  chain.send(memoText(replayed), T0 - 5, Keypair.generate().publicKey);
  await uf.poll();
  assert.deepEqual(feeds(uf), [woken.f]);
  chain.send(memoText(replayed), clock.sec, Keypair.generate().publicKey); await uf.poll();
  assert.deepEqual(feeds(uf), [woken.f]);
});

test("a market keeps a feed awake: Active, owned by Core, naming the adapter; a failed read keeps the last answer, also across a restart", async () => {
  const { chain, uf, clock, make } = setup();
  const old = T0 - 2 * AWAKE_SEC;
  const used = chain.create(ev(), old), wound = chain.create(ev(), old), fake = chain.create(ev(), old), foreign = chain.create(ev(), old), otherCore = chain.create(ev(), old), idle = chain.create(ev(), old);
  chain.market(used.f); chain.market(wound.f, { status: 1 }); chain.market(fake.f, { oracleAuth: Keypair.generate().publicKey }); chain.market(foreign.f, { owner: Keypair.generate().publicKey }); chain.market(otherCore.f, { core: Keypair.generate().publicKey });
  await uf.poll();
  assert.deepEqual(feeds(uf), [used.f]); assert.ok(!feeds(uf).includes(idle.f));
  const gpa = chain.calls.filter((c) => c.method === "gpa");
  assert.deepEqual(gpa.map((c) => c.o.filters), [[{ dataSize: 312 }], [{ dataSize: 328 }]]);
  await uf.poll(); assert.equal(chain.calls.filter((c) => c.method === "gpa").length, 2, "once a minute");
  chain.down.add("gpa"); chain.down.add("sigs"); chain.down.add("accounts"); clock.sec += MARKET_CHECK_MS / 1000;
  await uf.poll(); assert.deepEqual(feeds(uf), [used.f]);
  const restarted = make(); await restarted.poll();
  assert.deepEqual(feeds(restarted), [used.f], "from the state file, with the RPC down");
});

test("state file: written atomically, a torn or foreign one means walking again", async () => {
  const { chain, uf, make, stateFile } = setup();
  const e = chain.create(); await uf.poll();
  assert.deepEqual(fs.readdirSync(path.dirname(stateFile)), ["state.json"]);
  for (const bad of ["{ torn", JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), set: key() })]) {
    fs.writeFileSync(stateFile, bad);
    const u = make(); assert.deepEqual(feeds(u), []); await u.poll(); assert.deepEqual(feeds(u), [e.f]);
  }
});

test("two feeds with one market name both stay, under different names and the announced hashes", async () => {
  const { chain, uf } = setup();
  const m = key(), a = chain.create(ev({ m })), b = chain.create(ev({ m }));
  await uf.poll();
  const merged = namedOnce(uf.active());
  assert.equal(new Set(merged.map((l) => l.policy.market)).size, 2);
  assert.ok(merged.every((l) => l.hashHex === policyHashOf(expandUserPolicy(l.policy.feed === a.f ? a : b)).toString("hex")));
  assert.ok(a.m !== SOL_MINT);
});

test("capacity: at most USER_FEEDS_MAX feeds are pushed; one a market uses stays ahead of newer ones", async () => {
  const { chain, uf, clock } = setup();
  const used = chain.create(ev(), T0 - 100); chain.market(used.f);
  for (let i = 0; i < USER_FEEDS_MAX + 5; i++) chain.create(ev(), clock.sec);
  await uf.poll();
  assert.equal(uf.active().length, USER_FEEDS_MAX);
  assert.equal(uf.active()[0]!.policy.feed, used.f);
});

test("one market is read once however many adapters name it, a check reads a bounded number, and every market gets its turn", async () => {
  const { chain, uf, clock } = setup(), old = T0 - 2 * AWAKE_SEC, used = chain.create(ev(), old), idle = chain.create(ev(), old);
  chain.market(used.f); await uf.poll(); assert.deepEqual(feeds(uf), [used.f]);
  // 3,000 stranger adapters on the used feed, all naming one genuine market
  const other = chain.adapters[0]!; for (let i = 0; i < 3_000; i++) chain.adapters.push({ pubkey: Keypair.generate().publicKey, account: other.account });
  chain.calls.length = 0; clock.sec += MARKET_CHECK_MS / 1000; await uf.poll();
  assert.deepEqual(chain.calls.filter((c) => c.method === "accounts").map((c) => c.n), [1]);
  // more distinct markets than one check reads: the known live one is always read
  for (let i = 0; i < MARKETS_PER_CHECK + 500; i++) chain.market(idle.f, { status: 1 });
  chain.calls.length = 0; clock.sec += MARKET_CHECK_MS / 1000; await uf.poll();
  assert.equal(chain.calls.filter((c) => c.method === "accounts").reduce((n, c) => n + c.n!, 0), MARKETS_PER_CHECK);
  assert.deepEqual(feeds(uf), [used.f]);
  const read = new Set<string>(), base = chain.getMultipleAccountsInfo.bind(chain);
  chain.getMultipleAccountsInfo = async (keys) => { keys.forEach((k) => read.add(k.toBase58())); return base(keys); };
  for (let i = 0; i < 2; i++) { clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); }
  assert.equal(read.size, MARKETS_PER_CHECK + 501, "two checks later every market had its turn");
});

test("a live market keeps its feed awake in every shape the adapter allows: hybrid layout, quote leg, both", async () => {
  const { chain, uf } = setup(), old = T0 - 2 * AWAKE_SEC;
  const es = [{ hybrid: true }, { quote: true }, { hybrid: true, quote: true }].map((over) => { const e = chain.create(ev(), old); chain.market(e.f, over); return e.f; });
  await uf.poll(); assert.deepEqual(feeds(uf), es.sort());
});

test("an answer that leaves the market out (no adapters, or no market account) does not put a feed to sleep; ten in a row do; one good answer starts the count again", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC); chain.market(e.f);
  const check = async (u = uf) => { clock.sec += MARKET_CHECK_MS / 1000; await u.poll(); return feeds(u); };
  await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  const all = chain.adapters, market = [...chain.accounts].at(-1)!;
  chain.adapters = []; for (let i = 0; i < MISSES_ALLOWED; i++) assert.deepEqual(await check(), [e.f]);
  chain.adapters = all; assert.deepEqual(await check(), [e.f]);
  chain.accounts.delete(market[0]); for (let i = 0; i < MISSES_ALLOWED; i++) assert.deepEqual(await check(), [e.f]);
  assert.deepEqual(await check(make()), [e.f], "a restart does not cut it short");
  assert.deepEqual(await check(), []);
});

test("a wake counts only when the admin SIGNED it: named as a plain account in a stranger's transaction it does nothing", async () => {
  const { chain, uf, clock } = setup(), e = chain.create(); await uf.poll();
  clock.sec = T0 + AWAKE_SEC; await uf.poll();
  const sig = chain.send(memoText({ pf: 1, op: "wake", f: e.f }), clock.sec, Keypair.generate().publicKey), base = chain.getTransaction.bind(chain);
  chain.getTransaction = async (s: string) => { const t = await base(s); if (t && s === sig) t.transaction.message.staticAccountKeys.push(ADMIN); return t; };
  await uf.poll(); assert.deepEqual(feeds(uf), []);
});

test("junk that pushes a real feed out of the waiting list does not lose it: the log is read again", async () => {
  const { chain, uf, clock } = setup(), e = ev();
  chain.send(memoText(e)); await uf.poll(); // announced, but this node does not show the account yet
  for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev()));
  await uf.poll(); chain.accounts.set(e.f, feedFor(e));
  await uf.poll(); await uf.poll();
  assert.deepEqual(feeds(uf), [e.f]);
  // and not on every poll while the junk goes on
  chain.calls.length = 0;
  for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev()));
  for (let i = 0; i < 10; i++) { clock.sec += 5; await uf.poll(); }
  assert.ok(chain.calls.filter((c) => c.method === "sigs" && !c.o.until).length === 0, "at most one walk from the start per REWALK_SEC");
});

test("after a restart a used feed stays awake while its live market waits behind more strangers' markets than one check reads", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC);
  // markets are read in key order: the live one sorts last
  const ks = Array.from({ length: MARKETS_PER_CHECK + 1 }, () => Keypair.generate().publicKey).sort((a, b) => (a.toBase58() < b.toBase58() ? -1 : 1));
  chain.market(e.f, { at: ks.at(-1)! }); await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  for (const at of ks.slice(0, -1)) chain.market(e.f, { at, status: 1 });
  const again = make(); clock.sec += MARKET_CHECK_MS / 1000; await again.poll();
  assert.deepEqual(feeds(again), [e.f], "not read is not the same as not used");
  clock.sec += MARKET_CHECK_MS / 1000; await again.poll(); assert.deepEqual(feeds(again), [e.f]);
});

test("a market whose turn has not come for more checks than a missing one is allowed still keeps its feed awake", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC);
  const ks = Array.from({ length: 10 * (MISSES_ALLOWED + 4) }, () => Keypair.generate().publicKey).sort((a, b) => (a.toBase58() < b.toBase58() ? -1 : 1));
  chain.market(e.f, { at: ks.at(-1)! }); await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  for (const at of ks.slice(0, -1)) chain.market(e.f, { at, status: 1 });
  const again = make(10); for (let i = 0; i < MISSES_ALLOWED + 6; i++) { clock.sec += MARKET_CHECK_MS / 1000; await again.poll(); assert.deepEqual(feeds(again), [e.f], `check ${i}`); }
});

test("a feed that may have been missed is looked for again: after a restart in between, and after an empty page in the middle of the log", async () => {
  { const { chain, uf, clock, make } = setup(), e = ev();
    chain.send(memoText(e)); await uf.poll();
    for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev()));
    await uf.poll(); chain.accounts.set(e.f, feedFor(e)); // pushed out, and the process stops before the log is read again
    const again = make(); clock.sec += REWALK_SEC; await again.poll(); await again.poll(); assert.deepEqual(feeds(again), [e.f]); }
  { const { chain, uf, clock } = setup(), e = chain.create(); for (let i = 0; i < 1_500; i++) chain.send("x");
    const real = chain.getSignaturesForAddress.bind(chain); let lost = true;
    chain.getSignaturesForAddress = async (a, o) => { if (o.before && lost) { lost = false; return []; } return real(a, o); };
    await uf.poll(); assert.deepEqual(feeds(uf), []);
    clock.sec += REWALK_SEC; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]); }
});

test("a feed that junk pushed out of the waiting list is looked for ten minutes later, not at the next hourly reading, restart or not", async () => {
  for (const restart of [false, true]) {
    const { chain, uf, clock, make } = setup(); chain.create(); await uf.poll(); clock.sec += REWALK_SEC; await uf.poll(); // the next reading of the whole log is an hour away now
    const e = ev(); chain.send(memoText(e)); await uf.poll(); for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev())); await uf.poll(); chain.accounts.set(e.f, feedFor(e));
    const u = restart ? make() : uf; clock.sec += REWALK_SEC; await u.poll(); await u.poll(); assert.ok(feeds(u).includes(e.f), restart ? "with a restart in between" : "no restart");
  }
});

test("a restart does not put off the next reading of the whole log: not the one after ten minutes, not the hourly one, not one asked for by junk", async () => {
  // the first answer is cut short and looks like the whole log; the process restarts every five minutes
  const { chain, clock, uf, make } = setup(); const missed = chain.create(); for (let i = 0; i < 20; i++) chain.send("x"); const seen = chain.create();
  const real = chain.getSignaturesForAddress.bind(chain); let cut = 1; chain.getSignaturesForAddress = async (a, o) => { const l = await real(a, o); return cut-- > 0 ? l.slice(0, 1) : l; };
  let u = uf; await u.poll(); assert.deepEqual(feeds(u), [seen.f]);
  clock.sec += 300; u = make(); await u.poll(); assert.deepEqual(feeds(u), [seen.f]); clock.sec += REWALK_SEC - 301; u = make(); await u.poll(); assert.deepEqual(feeds(u), [seen.f]);
  clock.sec += 1; u = make(); await u.poll(); assert.deepEqual(feeds(u), [seen.f, missed.f].sort(), "ten minutes after the first reading");
  // the hourly one, with a restart just before it is due
  const walks = () => chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length;
  clock.sec += 3_599; u = make(); let n = walks(); await u.poll(); assert.equal(walks(), n); clock.sec += 1; u = make(); await u.poll(); assert.equal(walks(), n + 1);
  // a state file from before this was kept: ten minutes, as after a first reading; one that names a time far off: an hour at most
  for (const [nextWalkAt, wait] of [[undefined, REWALK_SEC], [clock.sec + 1e9, 3_600]] as const) {
    const d = JSON.parse(fs.readFileSync(uf["o"].stateFile, "utf8")); if (nextWalkAt === undefined) delete d.nextWalkAt; else d.nextWalkAt = nextWalkAt; fs.writeFileSync(uf["o"].stateFile, JSON.stringify(d));
    u = make(); n = walks(); clock.sec += wait - 1; await u.poll(); assert.equal(walks(), n); clock.sec += 1; await u.poll(); assert.equal(walks(), n + 1); }
});

test("one feed with more live markets than a check reads does not keep the others' markets from being read", async () => {
  const { chain, uf, clock } = setup(), crowd = chain.create(), late = chain.create();
  for (let i = 0; i < MARKETS_PER_CHECK + 200; i++) chain.market(crowd.f);
  await uf.poll(); assert.deepEqual(feeds(uf), [crowd.f, late.f].sort());
  clock.sec += AWAKE_SEC - 2 * (MARKET_CHECK_MS / 1000); await uf.poll();
  chain.market(late.f); clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); // its first check
  clock.sec += AWAKE_SEC; await uf.poll();
  assert.deepEqual(feeds(uf), [crowd.f, late.f].sort());
  // dead markets on the new feed's own account are gone through in turn, before the feed would sleep
  const third = chain.create(ev(), clock.sec); for (let i = 0; i < 3 * MARKETS_PER_CHECK; i++) chain.market(third.f, { status: 1 });
  chain.market(third.f); for (let i = 0; i < 12; i++) { clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); }
  clock.sec += AWAKE_SEC; await uf.poll(); assert.ok(feeds(uf).includes(third.f));
});

test("more feeds with live markets than half a check: each is looked at in turn, and one that closed is found", async () => {
  const { chain, clock, make } = setup(), es = Array.from({ length: 12 }, () => { const e = chain.create(ev(), T0 - 2 * AWAKE_SEC); chain.market(e.f); return e.f; }).sort();
  const uf = make(10); for (let i = 0; i < 4; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; }
  assert.deepEqual(feeds(uf), es);
  // the market of the feed that sorts last closes: found although the other feeds' markets fill a check
  const last = chain.adapters.find((a) => new PublicKey(a.account.data.subarray(AdapterOff.feedAccount, AdapterOff.feedAccount + 32)).toBase58() === es.at(-1))!;
  chain.accounts.get(new PublicKey(last.account.data.subarray(AdapterOff.market, AdapterOff.market + 32)).toBase58())!.data[MktOff.status] = 1;
  for (let i = 0; i < 3 * MISSES_ALLOWED; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; }
  assert.deepEqual(feeds(uf), es.slice(0, -1));
  // many feeds with only dead markets do not hide a live one that sorts after them
  const at = clock.sec - 2 * AWAKE_SEC, dead = Array.from({ length: 40 }, () => { const e = chain.create(ev(), at); chain.market(e.f, { status: 1 }); return e; }), more = Array.from({ length: 5 }, () => { const e = chain.create(ev(), at); chain.market(e.f); return e.f; });
  for (let i = 0; i < 15; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; }
  assert.equal(dead.length, 40); assert.deepEqual(feeds(uf), [...es.slice(0, -1), ...more].sort());
});

test("feeds with only dead markets, more than a check reads, do not keep a live market from being read: it is read in every check, and its feed sleeps when that market closes", async () => {
  const { chain, clock, make } = setup(), at = T0 - 2 * AWAKE_SEC, live = chain.create(ev(), at); chain.market(live.f);
  const uf = make(10); await uf.poll(); assert.deepEqual(feeds(uf), [live.f]);
  for (let i = 0; i < 40; i++) chain.market(chain.create(ev(), at).f, { status: 1 });
  const check = async (n: number) => { for (let i = 0; i < n; i++) { clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); } };
  const a = chain.adapters.find((x) => new PublicKey(x.account.data.subarray(AdapterOff.feedAccount, AdapterOff.feedAccount + 32)).toBase58() === live.f)!, market = new PublicKey(a.account.data.subarray(AdapterOff.market, AdapterOff.market + 32)).toBase58();
  let reads = 0; const base = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (keys) => { if (keys.some((k) => k.toBase58() === market)) reads++; return base(keys); };
  await check(8); assert.equal(reads, 8); assert.deepEqual(feeds(uf), [live.f]);
  chain.accounts.get(market)!.data[MktOff.status] = 1;
  await check(8 * MISSES_ALLOWED); assert.deepEqual(feeds(uf), []);
});

test("an answer cut short that looks like the whole log: the first reading is checked once after ten minutes, later ones within the hour; nothing else reads it from the start", async () => {
  for (const cut of [1, 500]) {
    const { chain, uf, clock, make } = setup(), e = chain.create(); let pusher = uf;
    for (let i = 0; i < 1_500; i++) chain.send("x");
    const real = chain.getSignaturesForAddress.bind(chain); let short = true;
    chain.getSignaturesForAddress = async (a, o) => { const l = await real(a, o); if (!short) return l; short = false; return l.slice(0, cut); };
    await pusher.poll(); assert.deepEqual(feeds(pusher), []);
    clock.sec += REWALK_SEC - 1; await pusher.poll(); assert.deepEqual(feeds(pusher), []);
    clock.sec += 1; await pusher.poll(); assert.deepEqual(feeds(pusher), [e.f]);
    // from here on: once an hour, however many empty polls there are, and a restart does not add one
    chain.calls.length = 0; for (let i = 0; i < 300; i++) { clock.sec += 10; await pusher.poll(); }
    pusher = make(); await pusher.poll();
    assert.equal(chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length, 0);
    for (let i = 0; i < 59; i++) { clock.sec += 10; await pusher.poll(); }
    assert.equal(chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length, 0, "a restart with a state file does not");
    for (let i = 0; i < 261; i++) { clock.sec += 10; await pusher.poll(); }
    assert.equal(chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length, 1);
  }
});

test("which feeds markets use is kept over a restart even when nothing else changed", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(); await uf.poll(); await uf.poll();
  chain.market(e.f); clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); // only the used set changes here
  chain.adapters = []; clock.sec += AWAKE_SEC; const again = make(); await again.poll();
  assert.deepEqual(feeds(again), [e.f]);
});

// ---- places: how many tokens are served, and who
const pool = (n: number, kind: "ps" | "wp" = "ps") => Array.from({ length: n }, () => [kind, key(), "SOL"]) as FeedEvent["p"], free = { tokens: 60, accounts: 98 };
test("places: the launch markets on the list first and always, then tokens with open positions, then the others, in each the one that was there first; who has none is named, and there is no room for a new token", async () => {
  const { chain, clock, make } = setup(), at = (n: number) => T0 - 100 + n, launch = chain.create(ev(), T0 - 9 * AWAKE_SEC), old = chain.create(ev(), at(1)), later = chain.create(ev(), at(2)), held = chain.create(ev(), at(3)), newest = chain.create(ev(), at(4)); chain.market(held.f, { oi: 1n }); chain.market(newest.f);
  const uf = make(undefined, { most: { tokens: 3, accounts: 98 }, first: [launch.f] }); await uf.poll(); let p = uf.places();
  assert.deepEqual(p.served.map((l) => l.policy.feed), [launch.f, held.f, old.f], "the launch market sleeps and is served"); assert.deepEqual(p.waiting, [later.f, newest.f].sort());
  assert.deepEqual(p.doc, { room: false, max: 3, taken: 3, accounts: { max: 98, taken: 9 }, served: [launch.f, held.f, old.f].sort(), waiting: [later.f, newest.f].sort() });
  clock.sec = at(1) + AWAKE_SEC; await uf.poll(); p = uf.places(); assert.deepEqual(p.served.map((l) => l.policy.feed), [launch.f, held.f, later.f], "a place that is free goes to who has waited longest");
});
test("places: what a token costs counts, not only how many there are: three pools of the dearest kind take nine accounts; one that does not fit waits, a cheaper one after it does not; a launch market that is not there yet keeps its place", async () => {
  const { chain, make } = setup(), first = key(), uf = make(undefined, { most: { tokens: 60, accounts: 24 }, first: [first] }), a = chain.create(ev({ p: pool(3) }), T0 - 5), b = chain.create(ev({ p: pool(3) }), T0 - 4), c = chain.create(ev({ p: pool(3, "wp") }), T0 - 3), d = chain.create(ev({ p: pool(2, "wp") }), T0 - 2);
  await uf.poll(); const p = uf.places(); assert.deepEqual(p.served.map((l) => l.policy.feed), [a.f, c.f, d.f]); assert.deepEqual(p.waiting, [b.f]); assert.deepEqual([p.doc.taken, p.doc.accounts.taken, p.doc.room], [4, 23, false], "9 kept for the one on the list, 9, 3 and 2");
  const roomy = make(undefined, { most: { tokens: 60, accounts: 41 }, first: [first] }); await roomy.poll(); assert.deepEqual([roomy.places().doc.accounts.taken, roomy.places().doc.room], [32, true]); const tight = make(undefined, { most: { tokens: 60, accounts: 40 }, first: [first] }); await tight.poll(); assert.equal(tight.places().doc.room, false, "eight accounts are left: not every token fits");
});
test("places: a stranger who starts 25 dear feeds an hour for a day, with markets and positions of his own, pushes out nobody with a position and no launch market, in none of three robots, one of which starts again every hour and one from nothing", async () => {
  const { chain, clock, make, stateFile } = setup(), launch = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f), people = Array.from({ length: 12 }, (_, i) => { const e = chain.create(ev(), T0 - 500 + i); chain.market(e.f, { oi: 5n }); return e.f; }), places = { most: free, first: launch }, dir = path.dirname(stateFile);
  const robot = (n: number) => { const u = make(undefined, places); (u as unknown as { o: UserFeedsOpts }).o.stateFile = path.join(dir, `r${n}.json`); (u as unknown as { load(): void }).load(); return u; }, robots = [robot(0), robot(1), robot(2)]; for (const u of robots) await u.poll();
  let seen = 0; for (let hour = 0; hour < 24; hour++) {
    for (let i = 0; i < 25; i++) { const e = chain.create(ev({ p: pool(3) }), clock.sec + i); if (i % 2) chain.market(e.f, { oi: BigInt(i % 4) }); }
    if (hour === 12) { const e = chain.create(ev({ p: pool(1, "wp") }), clock.sec + 30); void e; }
    for (let k = 0; k < 6; k++) { clock.sec += 600; for (const u of robots) await u.poll(); for (const u of robots) { const p = u.places(), s = new Set(p.doc.served); seen++; for (const f of [...launch, ...people]) assert.ok(s.has(f), `hour ${hour}`); assert.ok(p.doc.taken <= free.tokens && p.doc.accounts.taken <= free.accounts); assert.equal(p.doc.room, false); } }
    robots[1] = robot(1); await robots[1].poll(); if (hour === 6) { fs.rmSync(path.join(dir, "r2.json"), { force: true }); robots[2] = robot(2); await robots[2].poll(); }
  }
  assert.equal(seen, 24 * 6 * 3); assert.deepEqual(robots[0]!.places().doc.served, robots[1]!.places().doc.served, "after a restart the same are served");
});
test("places: a feed that slept starts at the back, woken or with a new market; who has a place keeps it, with positions or without, also over a restart; what is free goes to who waits with positions, then to who has waited longest", async () => {
  const { chain, uf, clock, make } = setup(), most = { tokens: 2, accounts: 98 }, places = { most }, old = chain.create(ev(), T0 - 3 * AWAKE_SEC), older = chain.create(ev(), T0 - 4 * AWAKE_SEC), a = chain.create(ev(), T0), b = chain.create(ev(), T0 + 1); void uf;
  let u = make(undefined, places); await u.poll(); const served = () => u.places().served.map((l) => l.policy.feed); assert.deepEqual(served(), [a.f, b.f]); clock.sec += 60; await u.poll();
  chain.send(memoText({ pf: 1, op: "wake", f: old.f }), clock.sec); chain.market(older.f); clock.sec += 60; await u.poll(); assert.deepEqual(served(), [a.f, b.f]); assert.deepEqual(u.places().waiting, [old.f, older.f].sort());
  const mine = chain.market(b.f, { oi: 7n }); clock.sec += 60; await u.poll(); assert.deepEqual(served(), [a.f, b.f]); chain.market(older.f, { oi: 9n }); clock.sec += 60; await u.poll(); assert.deepEqual(served(), [a.f, b.f], "who waits with positions takes no place from who has one");
  u = make(undefined, places); assert.deepEqual(served(), [a.f, b.f], "from the state file"); await u.poll(); assert.deepEqual(served(), [a.f, b.f]);
  // the first one sleeps: its place is free, for who waits with positions and not for the one that has waited longer
  clock.sec = T0 + AWAKE_SEC; await u.poll(); assert.deepEqual(served(), [b.f, older.f]); assert.deepEqual(u.places().waiting, [old.f]);
  // the positions are closed and the market is ended: for ten checks nothing changes (one answer that leaves something out proves nothing), then the place is free
  mine.oi(0n); chain.accounts.delete(mine.market); for (let i = 0; i < MISSES_ALLOWED; i++) { clock.sec += 60; await u.poll(); assert.equal(served()[0], b.f, `check ${i}`); } clock.sec += 60; await u.poll(); assert.deepEqual(served(), [older.f], "the other one sleeps again by now");
  // of two that wait without positions the one that was awake first, not the one that is older and slept
  const s = setup(), had = s.chain.create(ev(), T0 - 3_000), slept = s.chain.create(ev(), T0 - 2 * AWAKE_SEC), young = s.chain.create(ev(), T0 - 100), v = s.make(undefined, { most: { tokens: 1, accounts: 98 } }); await v.poll(); s.clock.sec += 60; await v.poll();
  s.chain.send(memoText({ pf: 1, op: "wake", f: slept.f }), s.clock.sec); s.clock.sec += 60; await v.poll(); assert.deepEqual(feeds(v), [had.f]); assert.deepEqual(v.places().waiting, [slept.f, young.f].sort()); s.clock.sec = T0 + 600; await v.poll(); assert.deepEqual(feeds(v), [young.f]);
});
for (const dead of [0, 60]) for (const mine of ["before", "after"]) test(`places: a token whose market has positions keeps its place in three robots, whatever other markets a stranger makes on it and opens and closes positions in, read ${mine} its own, and with ${dead} closed ones on another feed`, async () => {
  const { chain, clock, make, stateFile } = setup(), most = { tokens: 100, accounts: 11 }, dir = path.dirname(stateFile), [a, b] = [Keypair.generate().publicKey, Keypair.generate().publicKey].sort((x, y) => (x.toBase58() < y.toBase58() ? -1 : 1)) as [PublicKey, PublicKey];
  const older = chain.create(ev({ p: pool(3) }), T0 - 300), held = chain.create(ev(), T0 - 200), theirs = chain.create(ev(), T0 - 100); chain.market(older.f); chain.market(held.f, { at: mine === "before" ? b : a, oi: 1_000n });
  const robot = (n: number) => { const u = make(20, { most }); (u as unknown as { o: UserFeedsOpts }).o.stateFile = path.join(dir, `r${n}.json`); (u as unknown as { load(): void }).load(); return u; }, robots = [robot(0), robot(1), robot(2)];
  const checks = async (n: number) => { for (let i = 0; i < n; i++) { clock.sec += 60; for (const u of robots) await u.poll(); for (const u of robots) assert.ok(u.places().doc.served.includes(held.f), `lost after ${i + 1} checks`); } };
  await checks(2); const other = chain.market(held.f, { at: mine === "before" ? a : b, oi: 1n }); await checks(2); for (let i = 0; i < dead; i++) chain.accounts.delete(chain.market(theirs.f, { status: 2 }).market); await checks(2);
  other.oi(0n); await checks(30); for (let i = 0; i < dead; i++) chain.accounts.delete(chain.market(held.f, { status: 2 }).market); robots[1] = robot(1); await checks(30); assert.deepEqual(robots[0]!.places().waiting, [older.f], "who has none waits");
});
test("places: when the reading of closed markets fails, those of the feeds that are awake have been read; when theirs fails nothing changes", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC), idle = chain.create(ev(), T0 - 2 * AWAKE_SEC), m = chain.market(e.f); for (let i = 0; i < 300; i++) chain.market(idle.f, { status: 1 }); const uf = make(); await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  let left = 1; const base = chain.getMultipleAccountsInfo.bind(chain), pos = () => (uf as unknown as { used: Map<string, { pos: number }> }).used.get(e.f)!.pos; chain.getMultipleAccountsInfo = async (keys) => { if (left-- <= 0) throw new Error("429"); return base(keys); }; m.oi(5n); clock.sec += 60; await uf.poll(); assert.ok(pos() > 0);
  const was = pos(); left = 0; clock.sec += 60; await uf.poll(); assert.equal(pos(), was); for (let i = 0; i < 3 * MISSES_ALLOWED; i++) { left = 0; clock.sec += 60; await uf.poll(); } assert.equal(pos(), was, "a node that does not answer proves nothing"); assert.deepEqual(feeds(uf), [e.f]);
});
test("places: a robot that holds its list sees new positions also while the node refuses the reading of the closed markets", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC), idle = chain.create(ev(), T0 - 2 * AWAKE_SEC), m = chain.market(e.f), uf = make(undefined, { most: { tokens: 1, accounts: 300 } }), inside = uf as unknown as { used: Map<string, { pos: number }>; seats: { fresh: boolean } }; for (let i = 0; i < 300; i++) chain.market(idle.f, { status: 1 });
  for (let i = 0; i < 3; i++) { await uf.poll(); clock.sec += 60; } assert.equal(inside.seats.fresh, false); assert.deepEqual(feeds(uf), [e.f]); const read = chain.getMultipleAccountsInfo.bind(chain); let left = 1; chain.getMultipleAccountsInfo = async (k) => { if (left-- <= 0) throw new Error("429"); return read(k); }; m.oi(5n); await uf.poll(); assert.ok(inside.used.get(e.f)!.pos > 0);
});
test("places: the markets of sleeping feeds are read in turn, and nobody is passed over when others leave the turn", async () => {
  for (let k = 0; k < 40; k++) {
    const { chain, clock, make } = setup(), at = T0 - 2 * AWAKE_SEC, es = Array.from({ length: 30 }, () => chain.create(ev(), at).f), live = es.filter((_, i) => i % 5 === 0).sort(), uf = make(10); for (const f of es) chain.market(f, { status: live.includes(f) ? 0 : 1 });
    for (let i = 0; i < 6; i++) { await uf.poll(); clock.sec += 60; } assert.deepEqual(feeds(uf), live, "one lap: 30 feeds, five or more a check");
  }
});
test("places: closed markets on a token that is served are read ten times, then in turn; one that an answer left out once is still read in every check", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0), m = chain.market(e.f, { oi: 1n }), uf = make(20), reads: string[][] = []; for (let i = 0; i < 300; i++) chain.market(e.f, { status: 1 });
  let out = false; const base = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (keys) => { const l = keys.map((k) => k.toBase58()); reads.at(-1)?.push(...l); return (await base(keys)).map((x, i) => (out && l[i] === m.market ? null : x)); };
  const check = async (n: number) => { for (let i = 0; i < n; i++) { clock.sec += 60; reads.push([]); await uf.poll(); assert.ok(reads.at(-1)!.includes(m.market), "the market with the positions"); } }; await check(MISSES_ALLOWED); assert.ok(reads.at(-1)!.length >= 301); await check(1); assert.ok(reads.at(-1)!.length <= 21, `${reads.at(-1)!.length}`); out = true; await check(1); out = false; await check(9);
});
test("places: a pool with fine steps counts as three accounts, and who does not fit then waits, not those before; the state file says who is served, also when only that has changed", async () => {
  const { chain, clock, make, stateFile } = setup(), fine = new Set<string>(), a = chain.create(ev(), T0 - 3), b = chain.create(ev({ p: pool(3, "wp") }), T0 - 2), uf = make(undefined, { most: { tokens: 9, accounts: 8 }, fine: (p) => fine.has(p) }), file = () => JSON.parse(fs.readFileSync(stateFile, "utf8")).served; await uf.poll(); assert.deepEqual(file(), [a.f, b.f].sort());
  fine.add(b.p[0]![1]); clock.sec += 3; await uf.poll(); assert.deepEqual(file(), [a.f, b.f].sort()); assert.equal(uf.places().doc.accounts.taken, 8); fine.add(b.p[1]![1]); clock.sec += 3; await uf.poll(); assert.deepEqual(file(), [a.f]); assert.deepEqual(uf.places().waiting, [b.f]);
});
test("places: the market with the positions is read in every check, however many empty ones strangers make for the same feed", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0), ks = Array.from({ length: 41 }, () => Keypair.generate().publicKey).sort((a, b) => (a.toBase58() < b.toBase58() ? -1 : 1)); chain.market(e.f, { at: ks.at(-1)!, oi: 1n }); const uf = make(4); await uf.poll(); for (const at of ks.slice(0, -1)) chain.market(e.f, { at });
  let reads = 0; const base = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (keys) => { if (keys.some((k) => k.equals(ks.at(-1)!))) reads++; return base(keys); }; for (let i = 0; i < 9; i++) { clock.sec += 60; await uf.poll(); } assert.equal(reads, 9);
});
/** three robots on one chain, each with its own state file; `min`: so many minutes, a look of each in every one */
const three = (s: ReturnType<typeof setup>, places: Pick<UserFeedsOpts, "most" | "first" | "fine">) => {
  const file = (n: number) => path.join(path.dirname(s.stateFile), `r${n}.json`), robot = (n: number) => { const u = s.make(undefined, places); (u as unknown as { o: UserFeedsOpts }).o.stateFile = file(n); (u as unknown as { load(): void }).load(); return u; }, robots = [robot(0), robot(1), robot(2)];
  const min = async (n: number, each?: () => void) => { for (let i = 0; i < n; i++) { s.clock.sec += 60; for (const u of robots) await u.poll(); each?.(); } }, has = (f: string) => robots.map((u) => u.places().doc.served.includes(f)), feed = (f: string) => robots.filter((_, n) => JSON.parse(fs.readFileSync(file(n), "utf8")).served.includes(f)).length >= 2;
  return { robots, robot, file, min, has, feed };
}, full = { tokens: 100, accounts: 300 };
test("places: a dear token that waits, with older positions, does not take the places of others when a stranger ends one of his small ones (ATK-1 of round 4)", async () => {
  const s = setup(), { chain, clock } = s, first = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f), { robots, min, has, feed } = three(s, { most: full, first });
  for (let i = 0; i < 29; i++) chain.market(chain.create(ev({ p: pool(3) }), T0 - 900 + i).f, { oi: 1n }); const small = chain.market(chain.create(ev(), T0 - 800).f, { oi: 1n }); await min(2);
  const dear = chain.create(ev({ p: pool(3) }), T0 - 700), theirs = chain.market(dear.f); await min(2); theirs.oi(1n); await min(2); assert.deepEqual(robots[0]!.places().waiting, [dear.f]);
  const mine = [0, 1].map((i) => { const e = chain.create(ev(), clock.sec + i); return { f: e.f, m: chain.market(e.f) }; }); await min(1); for (const h of mine) { assert.deepEqual(has(h.f), [true, true, true]); h.m.oi(1_000_000n); } await min(20);
  small.oi(0n); chain.accounts.delete(small.market); const kept = () => { for (const h of mine) assert.ok(has(h.f).every(Boolean) && feed(h.f), "a token with open positions lost its place"); for (const u of robots) assert.ok(u.places().doc.accounts.taken <= 300); }; await min(600, kept);
});
test("places: the whole chain, positions only at a mark not older than 18 minutes, 25 new feeds an hour: others' fillers that come and end take nobody's place away (ATK-2 of round 4)", async () => {
  const s = setup(), { chain, clock } = s, first = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f), { robots, min: raw, has, feed } = three(s, { most: full, first }), marked = new Map<string, number>(); let made = 0, opened = 0;
  const min = async (n: number, each?: () => void) => { for (let i = 0; i < n; i++) { const was = robots.map((u) => new Set(u.places().doc.served)); await raw(1); for (const f of robots[0]!.places().doc.served) if (was.every((b) => b.has(f))) marked.set(f, clock.sec); each?.(); } };
  const token = (p: FeedEvent["p"]) => { made++; const e = chain.create(ev({ p }), clock.sec); return { f: e.f, m: chain.market(e.f) }; }, open = (t: ReturnType<typeof token>) => { if (clock.sec - (marked.get(t.f) ?? -Infinity) < 18 * 60) { t.m.oi(1n); opened++; } }, end = (t: ReturnType<typeof token>) => { t.m.oi(0n); chain.accounts.get(t.m.market)!.data[MktOff.status] = 1; };
  const until = async (ok: () => boolean) => { for (let n = 0; !ok() && n < 90; n++) await min(1); };
  const a = token(pool(1, "wp")), b = token(pool(2)), c = token(pool(1)), fill: ReturnType<typeof token>[] = []; for (let k = 0; k < 2; k++) { while (made < 25 * (k + 1) && fill.length < 28) fill.push(token(pool(3))); await min(3); for (const t of k ? fill : [a, b, c, ...fill]) open(t); await min(58); }
  const d = token(pool(3)); await min(1); const w = token([...pool(2), ...pool(1, "wp")]); await min(3); const mine = [token(pool(1)), token(pool(1))]; await min(1);
  end(a); await until(() => has(d.f).every(Boolean)); await min(2); open(d); await min(2); open(w); await min(2); end(b); await until(() => mine.every((x) => has(x.f).every(Boolean))); assert.ok(mine.every((x) => has(x.f).every(Boolean))); await min(2); for (const x of mine) { open(x); x.m.oi(1_000_000n); }
  const kept = () => { for (const x of mine) assert.ok(has(x.f).every(Boolean) && feed(x.f), "a token with open positions lost its place"); }; await min(180, kept); end(c); await min(24 * 60, kept); assert.ok(opened >= 32, `${opened}`);
});
test("places: before a place is taken back its markets are looked at once more, however many closed ones there are and whatever the node refuses: one that was made in the last minute counts", async () => {
  const s = setup(), { chain, clock } = s, places = { most: full }, e = chain.create(ev(), T0), idle = chain.create(ev(), T0 - 2 * AWAKE_SEC); for (let i = 0; i < 3_000; i++) chain.market(idle.f, { status: 1 }); const uf = s.make(20, places); await uf.poll();
  clock.sec = T0 + AWAKE_SEC - 30; await uf.poll(); const m = chain.market(e.f, { oi: 1n }); chain.down.add("accounts"); for (let i = 0; i < 40; i++) { clock.sec += 3; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]); } chain.down.clear(); clock.sec += 3; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  clock.sec += 9 * AWAKE_SEC; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]); chain.accounts.delete(m.market); for (let i = 0; i <= MISSES_ALLOWED; i++) { clock.sec += 60; await uf.poll(); } assert.deepEqual(feeds(uf), []);
});
test("places: while a market cannot be read nobody loses a place, and a new token gets one (N1 of round 4)", async () => {
  const s = setup(), { chain, clock } = s, t = three(s, { most: full }), old = chain.create(ev(), T0); chain.market(old.f, { oi: 5n }); await t.min(2);
  const bad = chain.market(chain.create(ev(), clock.sec).f).market, real = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (k) => { if (k.some((x) => x.toBase58() === bad)) throw new Error("413"); return real(k); };
  const e = chain.create(ev(), clock.sec + 1), m = chain.market(e.f); await t.min(2); assert.deepEqual(t.has(e.f), [true, true, true]); m.oi(1_000n); await t.min(180, () => { for (const f of [old.f, e.f]) assert.ok(t.has(f).every(Boolean)); });
});
test("places: a robot without a store gives them first to those with positions, once it has read the whole log, the same as another one that starts so; with its store nobody leaves, though nothing is known of the pools", async () => {
  const s = setup(), { chain, clock } = s, known = new Set<string>(), old = Array.from({ length: 3 }, (_, i) => chain.create(ev({ p: pool(3, "wp") }), T0 - 500 + i)), places = { most: { tokens: 9, accounts: 27 }, fine: (p: string) => (known.has(p) ? false : undefined) }, tell = () => { for (const e of old) for (const [, p] of e.p) known.add(p); }, t = three(s, places);
  await t.min(1); assert.equal(t.robots[0]!.places().doc.accounts.taken, 27, "nine each, until two providers have told"); const late = chain.create(ev({ p: pool(3) }), clock.sec); await t.min(1); assert.deepEqual(t.robots[0]!.places().waiting, [late.f]); tell(); await t.min(2); assert.ok(t.has(late.f).every(Boolean)); assert.equal(t.robots[0]!.places().doc.accounts.taken, 18);
  chain.market(late.f, { oi: 1n }); for (const e of old) chain.market(e.f, { oi: 1n }); await t.min(1); const all = [...old.map((e) => e.f), late.f].sort(), more = chain.create(ev({ p: pool(3) }), clock.sec), extra = chain.create(ev({ p: pool(1) }), clock.sec + 1); await t.min(1); assert.deepEqual(t.robots[0]!.places().doc.served, [...all, more.f].sort()); assert.deepEqual(t.robots[0]!.places().waiting, [extra.f]);
  known.clear(); t.robots[0] = t.robot(0); await t.robots[0].poll(); assert.deepEqual(t.robots[0].places().doc.served, [...all, more.f].sort()); assert.equal(t.robots[0].places().doc.accounts.taken, 27);
  // without it: thousands of memos lie in the log and its second page fails at first, so the newest are found alone; then those with positions come first, though it is not known that they fit
  for (let i = 0; i < 2_500; i++) chain.send("x"); for (let i = 0; i < 3; i++) chain.create(ev({ p: pool(3) }), clock.sec + i); for (const n of [1, 2]) fs.rmSync(t.file(n), { force: true }); t.robots[1] = t.robot(1); t.robots[2] = t.robot(2); let failed = 0; const real = chain.getSignaturesForAddress.bind(chain); chain.getSignaturesForAddress = async (a, o) => { if (o.before && failed++ < 2) throw new Error("429"); return real(a, o); };
  await t.min(1); chain.down.add("gpa"); await t.min(1); chain.down.clear(); await t.min(2); for (const n of [1, 2]) for (const f of all) assert.ok(t.robots[n]!.places().doc.served.includes(f), `robot ${n}`); assert.deepEqual(t.robots[1]!.places().doc.served, t.robots[2]!.places().doc.served); tell(); await t.min(2); for (const u of t.robots) assert.deepEqual(u.places().doc.served, [...all, more.f].sort());
});
/** ten launch markets and `people` with positions, who have a place in all three robots; their feeds are old, so only their markets keep them awake, and the market of the last one is the last by name */
const house = async (people: number) => {
  const s = setup(), { chain } = s, first = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f); for (const f of first) chain.market(f);
  const ids = Array.from({ length: people }, (_, i) => chain.create(ev(), T0 - 9_000 + i).f), keys = Array.from({ length: 1_200 }, () => Keypair.generate().publicKey).sort((a, b) => (a.toBase58() < b.toBase58() ? -1 : 1)), own = new Map(ids.map((f, i) => [f, chain.market(f, { oi: 1_000n, ...(i === people - 1 ? { at: keys.at(-1)! } : {}) }).market])), t = three(s, { most: full, first }); await t.min(3);
  /** robot n starts without its store */ const lose = (n: number) => { fs.rmSync(t.file(n)); t.robots[n] = t.robot(n); }, more = (n: number) => { for (let i = 0; i < n; i++) chain.market(chain.create(ev(), s.clock.sec + i).f); };
  return { ...s, ...t, first, ids, own, keys, lose, more };
};
for (const how of ["one refused read", "one answer without a market", "one answer without a relay", "one answer without a feed account", "a log that is cut short once", "1,100 closed markets of a stranger", "a market that no node reads"]) test(`places: two robots start without their store in a full house, one after the other, and nobody with positions loses its place: ${how} (J1 of round 5)`, async () => {
  const h = await house(90), { chain, clock, robots, ids } = h, victim = ids.at(-1)!, at = h.own.get(victim)!, read = chain.getMultipleAccountsInfo.bind(chain), log = chain.getSignaturesForAddress.bind(chain), list = chain.getProgramAccounts.bind(chain);
  const bad = how.startsWith("a market") ? chain.market(ids[3]!).market : ""; if (how.startsWith("1,100")) { for (const at of h.keys.slice(0, 1_100)) chain.market(victim, { at, status: 1 }); const of = (x: Chain["adapters"][number]) => new PublicKey(x.account.data.subarray(AdapterOff.market, AdapterOff.market + 32)).toBase58() === at; chain.adapters.sort((x, y) => Number(of(x)) - Number(of(y))); /* its own is the last in every order */ }
  for (const n of [0, 1]) {
    h.more(12); await h.min(1); assert.ok(robots[2]!.places().waiting.length >= 12); h.lose(n); let left = 1; const once = (ok: boolean) => ok && left-- > 0;
    chain.getMultipleAccountsInfo = async (k) => { const b = k.map((x) => x.toBase58()); if (b.includes(bad) || (how.startsWith("one refused") && once(b.includes(at)))) throw new Error("429"); const r = await read(k), i = b.indexOf(how.endsWith("feed account") ? victim : at); if (/without a (market|feed)/.test(how) && once(i >= 0)) r[i] = null; return r; };
    chain.getProgramAccounts = async (p, o) => { const r = await list(p, o); return how.endsWith("relay") && once(r.length > 0) ? r.filter((a) => !new PublicKey(a.account.data.subarray(AdapterOff.market, AdapterOff.market + 32)).equals(new PublicKey(at))) : r; };
    chain.getSignaturesForAddress = async (a, o) => { const r = await log(a, o); return how.startsWith("a log") && once(true) ? r.slice(0, 40) : r; };
    // the robot that starts looks first, every ten seconds: before it has read all of them nobody without positions gets anything from it
    const others = () => robots[n]!.places().doc.served.filter((f) => !h.first.includes(f) && !ids.includes(f)); for (let i = 0; i < 5; i++) { clock.sec += 10; await robots[n]!.poll(); /* what an answer left out shows at the second reading, a minute later */ if (!/without a|a log/.test(how) || how.endsWith("feed account")) assert.deepEqual(others(), []); if (i === 0 && how.startsWith("one refused")) assert.ok(!robots[n]!.places().doc.served.includes(victim), "it has not been read yet"); }
    await h.min(12); assert.ok(ids.every((f) => h.has(f)[n]), `robot ${n}`); assert.ok(JSON.parse(fs.readFileSync(h.file(n), "utf8")).places, "from now on it holds them");
  }
  assert.ok(ids.every(h.feed)); if (bad) assert.ok(h.logs.some((l) => l.includes("SKIP") && l.includes(bad)), "it is named");
});
test("places: a robot without a store whose node refuses everything after a few reads goes on where it was, skips nobody, and holds nothing before; one whose node never reads sixty markets does so too, in short looks; one with a file of before, without the list, holds nothing at once either", async () => {
  const h = await house(80), { chain, clock, robots, ids } = h; for (let i = 0; i < 700; i++) chain.market(ids[i % 80]!, { status: 1 }); h.more(30); await h.min(1); h.lose(0); const read = chain.getMultipleAccountsInfo.bind(chain), fresh = (n: number) => !fs.existsSync(h.file(n)) || !JSON.parse(fs.readFileSync(h.file(n), "utf8")).places;
  let left = 0; chain.getMultipleAccountsInfo = async (k) => { if (left-- <= 0) throw new Error("429"); return read(k); };
  let n = 0; for (; n < 60 && fresh(0); n++) { left = 3; clock.sec += 10; await robots[0]!.poll(); } assert.ok(n > 4 && n < 60, `${n} looks`); assert.ok(ids.every((f) => h.has(f)[0])); assert.ok(!h.logs.some((l) => l.includes("unreadable"))); chain.getMultipleAccountsInfo = read;
  // sixty markets that no node reads: a look stays short, and they do not keep the robot from holding its list
  const bad = new Set(Array.from({ length: 60 }, (_, i) => chain.market(ids[i]!).market)); let calls = 0; chain.getMultipleAccountsInfo = async (k) => { calls++; if (k.some((x) => bad.has(x.toBase58()))) throw new Error("413"); return read(k); }; h.lose(2);
  for (n = 0; n < 60 && fresh(2); n++) { calls = 0; clock.sec += 10; await robots[2]!.poll(); assert.ok(calls <= 2 * REFUSED_PER_LOOK + 40, `${calls} calls`); } assert.ok(n < 60); assert.ok(ids.every((f) => h.has(f)[2])); chain.getMultipleAccountsInfo = read;
  // the switch: the file of a robot from before the list was kept
  const d = JSON.parse(fs.readFileSync(h.file(1), "utf8")); d.places = undefined; d.start = undefined; fs.writeFileSync(h.file(1), JSON.stringify(d)); robots[1] = h.robot(1); chain.down.add("gpa"); clock.sec += 10; await robots[1]!.poll(); assert.ok(fresh(1)); chain.down.clear(); await h.min(2); assert.ok(!fresh(1)); assert.ok(ids.every((f) => h.has(f)[1]));
});
test("places: a robot without a store gives nobody a free place because all that it knows fit, while a part of the log or an account that was announced is not known; and that it began without one is kept over a restart", async () => {
  const world = (age = 9_000) => { const s = setup(), { chain } = s, old = chain.create(ev(), T0 - age), m = chain.market(old.f, { oi: 1n }); for (let i = 0; i < 1_000; i++) chain.send("x"); const young = [1, 2, 3].map((i) => chain.create(ev(), T0 - i).f).sort(); chain.down.add("gpa"); return { ...s, old, m, young, places: { most: { tokens: 3, accounts: 300 } } }; };
  { const { chain, clock, make, old, places } = world(), log = chain.getSignaturesForAddress.bind(chain); let off = true; chain.getSignaturesForAddress = async (a, o) => { if (off && o.before) throw new Error("429"); return log(a, o); };
    const u = make(undefined, places); await u.poll(); assert.deepEqual(feeds(u), [], "three fit, but there may be more"); assert.equal(u.places().waiting.length, 3); off = false; clock.sec += 10; await u.poll(); assert.deepEqual(feeds(u), [], "four do not"); chain.down.clear(); clock.sec += 10; await u.poll(); assert.equal(feeds(u).length, 3); assert.ok(feeds(u).includes(old.f)); }
  { const { chain, clock, make, old, places } = world(800), read = chain.getMultipleAccountsInfo.bind(chain); let off = true; chain.getMultipleAccountsInfo = async (k) => (await read(k)).map((x, i) => (off && k[i]!.toBase58() === old.f ? null : x)); const u = make(undefined, places); await u.poll(); assert.deepEqual(feeds(u), [], "one was announced and is not there yet"); off = false; clock.sec += 10; chain.down.clear(); await u.poll(); assert.ok(feeds(u).includes(old.f)); }
  { const { chain, clock, make, old, young, places } = world(), log = chain.getSignaturesForAddress.bind(chain); let cut = true; chain.down.clear(); chain.getSignaturesForAddress = async (a, o) => { const l = await log(a, o); if (!cut) return l; cut = false; return l.slice(0, 900); };
    let u = make(undefined, places); for (let i = 0; i < 5; i++) { await u.poll(); clock.sec += 60; } assert.deepEqual(feeds(u), young); u = make(undefined, places); for (let i = 0; i < 6; i++) { await u.poll(); clock.sec += 60; } assert.ok(feeds(u).includes(old.f), "the second reading of the log shows it, and it had a place"); }
});
/**
 * The other half of the search in places.test.ts: how a robot comes to know that it has read everything. Random houses of up to 14 places in which all with positions fit; two of three robots start without their store, one after the other, some again in the middle of it;
 * strangers' closed markets and waiting tokens in any number; up to 40 markets read in one look or 1,000. What the robot that starts is told: any reads refused, a node that refuses everything from some read on, one market that nobody ever reads, and one answer, of any kind, that leaves a part out.
 * Then: never more than the limits, on no list and one and a half times in what the feed serves; a quarter of an hour later, or when all are read (20 markets a look, with one that is refused, take longer), the robot holds its list with all of them on it. PLACES_ALL=i/n runs part i of n of 2,000 worlds.
 */
test("places: whatever one start without a store is told, nobody with positions loses its place: random worlds, robots and nodes", async () => {
  const [part, parts] = (process.env.PLACES_ALL ?? "0/0").split("/").map(Number) as [number, number], from = parts ? Math.floor((2_000 * part) / parts) : 0, to = parts ? Math.floor((2_000 * (part + 1)) / parts) : 10, n = { refused: 0, omitted: 0, starts: 0, over: 0, min: 0 };
  for (let seed = from; seed < to; seed++) {
    let x = seed * 7_919 + 1; const r = () => { x = (x + 0x6d2b79f5) | 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }, pick = (k: number) => Math.floor(r() * k);
    const s = setup(), { chain, clock } = s, launch = pick(3), people = 2 + pick(10), kinds = Array.from({ length: people }, () => pool(1 + (r() < 0.3 ? pick(3) : 0))), cost = kinds.reduce((a, p) => a + 3 * p.length, 3 * launch), most = { tokens: launch + people + pick(3), accounts: cost + pick(8) };
    const first = Array.from({ length: launch }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f), ids = kinds.map((p, i) => chain.create(ev({ p }), T0 - (r() < 0.5 ? 9_000 : 900) + i).f); for (const f of ids) chain.market(f, { oi: 5n }); for (const f of first) chain.market(f);
    const perCheck = r() < 0.5 ? 40 : undefined, t = three(s, { most, first }); for (const u of t.robots) (u as unknown as { o: UserFeedsOpts }).o.marketsPerCheck = perCheck; await t.min(3); const say = (k: string) => `${k}: ${JSON.stringify({ seed, most, launch, people })}`; assert.ok(ids.every((f) => t.has(f).every(Boolean)), say("the world before"));
    for (let i = pick(150); i; i--) chain.market(ids[pick(people)]!, { status: 1 }); const bad = r() < 0.3 ? chain.market(ids[pick(people)]!).market : "";
    let me = false, call = 0, cut = -1, from = Infinity, odds = 0; const read = chain.getMultipleAccountsInfo.bind(chain), log = chain.getSignaturesForAddress.bind(chain), list = chain.getProgramAccounts.bind(chain);
    const told = async <T,>(get: () => Promise<readonly T[]>, less: (l: readonly T[]) => T[]): Promise<T[]> => { if (!me) return [...(await get())]; const k = call++; if (k >= from || r() < odds) { n.refused++; throw new Error("429"); } const l = await get(); if (k !== cut) return [...l]; n.omitted++; return less(l); };
    chain.getMultipleAccountsInfo = async (k) => { if (k.some((y) => y.toBase58() === bad)) throw new Error("413"); return told(() => read(k), (l) => l.map((y) => (r() < 0.5 ? null : y))); }; chain.getProgramAccounts = (p, o) => told(() => list(p, o), (l) => l.filter(() => r() < 0.5)); chain.getSignaturesForAddress = (a, o) => told(() => log(a, o), (l) => l.slice(0, pick(l.length)));
    const limits = () => { const all = new Map<string, number>(); for (const u of t.robots) { const { doc } = u.places(); assert.ok(doc.taken <= most.tokens && doc.accounts.taken <= most.accounts, say("too many")); for (const f of doc.served) all.set(f, (all.get(f) ?? 0) + 1); } const sum = [...all].filter(([, k]) => k > 1).length / most.tokens; n.over = Math.max(n.over, sum); assert.ok(sum <= 1.5, say("the feed")); };
    for (const at of [0, 1]) {
      const waiting = pick(8); for (let i = 0; i < waiting; i++) chain.market(chain.create(ev(), clock.sec + i).f); await t.min(1); n.starts++; fs.rmSync(t.file(at)); const start = () => { t.robots[at] = t.robot(at); (t.robots[at] as unknown as { o: UserFeedsOpts }).o.marketsPerCheck = perCheck; }; start();
      call = 0; cut = r() < 0.6 ? pick(10) : -1; odds = r() < 0.5 ? r() * 0.5 : 0; for (let look = 0; look < 12; look++) { from = r() < 0.3 ? call + pick(8) : Infinity; if (look && r() < 0.1) start(); clock.sec += 10; me = true; await t.robots[at]!.poll(); me = false; limits(); if (r() < 0.2) chain.market(chain.create(ev(), clock.sec).f); }
      odds = 0; from = Infinity; const holds = () => !!JSON.parse(fs.readFileSync(t.file(at), "utf8")).places; let min = 15; await t.min(15, limits); for (; min < 45 && !holds(); min++) await t.min(1, limits); n.min = Math.max(n.min, min); assert.ok(ids.every((f) => t.has(f)[at]), say(`not on the list of robot ${at}`)); assert.ok(holds(), say("it holds nothing")); assert.ok(ids.every((f) => t.feed(f)), say("not served"));
    }
  }
  console.log(`worlds ${from} to ${to}: ${n.starts} starts without a store, ${n.refused} reads refused, ${n.omitted} answers that left something out; the feed at most at ${Math.round(100 * n.over)} % of one robot's tokens; at the latest it held its list after ${n.min} looks, one a minute`); assert.ok(n.refused > to - from && n.omitted > (to - from) / 4);
});
