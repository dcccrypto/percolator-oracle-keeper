/** What user feeds ask of the pusher: changing its markets while running, 200 of them in 8 concurrent Posts, and a lookup table that grows without stopping anyone. */
import { limitMove, remember, type Seen } from "./value.ts";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AddressLookupTableAccount, AddressLookupTableProgram, Keypair, PublicKey, VersionedTransaction, type AccountInfo, type TransactionInstruction } from "@solana/web3.js";
import type { PusherConn } from "./endpoints.ts";
import { parseConfig } from "./config.ts";
import { parseSet } from "./client.ts";
import { LUT_MAX, lutKeeper, type LutConn } from "./lut.ts";
import { loadPolicy, loadPolicyDir, type LoadedPolicy } from "./policy.ts";
import { PushFeedPusher, SEND_CONCURRENCY, type Hub } from "./pusher.ts";
import { SourceHub, DEFAULT_MIN_INTERVAL_MS } from "./sources/index.ts";
import { PROG, SET, feedAccount, setAccount } from "./testkit.ts";

const T0 = 1_800_000_000_000;
const mk = (market: string): LoadedPolicy => loadPolicy({ market, feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 0, heartbeatSec: 1,
  sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }] });
const table = (addresses: PublicKey[], authority = Keypair.generate().publicKey, keyAt = Keypair.generate().publicKey) =>
  new AddressLookupTableAccount({ key: keyAt, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority, addresses } });

function rig(policies: LoadedPolicy[], all = policies, noMarket?: (feed: string) => boolean) {
  const kp = Keypair.generate(), accounts = new Map<string, AccountInfo<Buffer>>(), reads: number[] = [], sent: Buffer[] = [], logs: string[] = [], now = { ms: T0 };
  accounts.set(SET.toBase58(), setAccount({ keys: [{ key: kp.publicKey }] }));
  for (const p of all) accounts.set(p.policy.feed, feedAccount({ policyHash: p.hash }));
  const state = { inFlight: 0, peak: 0, gate: null as Promise<void> | null, slot: 1000 };
  const conn: PusherConn = {
    async getMultipleAccountsInfoAndContext(keys) { reads.push(keys.length); assert.ok(keys.length <= 100); await state.gate; return { context: { slot: state.slot }, value: keys.map((k) => accounts.get(k.toBase58()) ?? null) }; },
    async getBalance() { return 2e9; },
    async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9 }; },
    async sendRawTransaction(raw) { state.peak = Math.max(state.peak, ++state.inFlight); await new Promise((r) => setTimeout(r, 5)); state.inFlight--; sent.push(Buffer.from(raw)); return `sig${sent.length}`.padEnd(88, "x"); },
    async getSignatureStatuses(s) { return { value: s.map(() => null) }; },
  };
  const hub: Hub = { async fetch(ps) { return { obs: new Map(ps.map((p) => [p.market, [100, 100.2].map((price, i) => ({ kind: "fixed", id: `f${i}`, maxAgeSec: 10, price, time: Math.floor(now.ms / 1000) - 1 }))])), kinds: new Map() }; } };
  const pusher = new PushFeedPusher({ conn, programId: PROG, set: SET, payer: kp, policies, hub, live: true, log: (l) => logs.push(l), now: () => now.ms, ...(noMarket ? { noMarket } : {}) });
  return { pusher, conn, kp, accounts, reads, sent, logs, now, state };
}
/** feeds named by one sent Post */
const feedsOf = (raw: Buffer, luts: AddressLookupTableAccount[] = []) => {
  const m = VersionedTransaction.deserialize(raw).message, keys = m.getAccountKeys({ addressLookupTableAccounts: luts });
  return m.compiledInstructions[0]!.accountKeyIndexes.slice(2).map((i) => keys.get(i)!.toBase58());
};

test("setPolicies during a tick takes effect after it; markets that stay keep their state, removed ones go, new ones post next tick", async () => {
  const [a, b, c] = [mk("A"), mk("B"), mk("C")];
  const r = rig([a!, b!], [a!, b!, c!]);
  await r.pusher.init(); await r.pusher.tick();
  const kept = r.pusher.health.markets.A!;
  let open!: () => void; r.state.gate = new Promise<void>((res) => { open = res; });
  r.now.ms += 2_000;
  const running = r.pusher.tick();
  r.pusher.setPolicies([a!, c!]);
  assert.ok(r.pusher.health.markets.B, "not while the tick runs");
  open(); r.state.gate = null;
  const t2 = await running;
  assert.equal(t2.error, undefined);
  r.now.ms += 2_000;
  const t3 = await r.pusher.tick();
  assert.equal(t3.error, undefined);
  assert.equal(r.pusher.health.markets.B, undefined);
  assert.equal(r.pusher.health.markets.A, kept);
  assert.ok(t3.notDue.includes("A"), "A's Post is still in flight: not re-sent");
  assert.deepEqual(t3.batches.flatMap((x) => x.markets), ["C"]);
  assert.ok(r.logs.some((l) => l.startsWith("PFP POLICIES markets=2 added=C removed=B")));
});

test("a name that moves to another feed starts fresh", async () => {
  const a = mk("A"), a2 = mk("A");
  const r = rig([a], [a, a2]); await r.pusher.init(); await r.pusher.tick();
  r.pusher.setPolicies([a2]);
  const t = await r.pusher.tick();
  assert.deepEqual(t.batches.flatMap((x) => x.markets), ["A"], "the old feed's Post in flight does not hold the new one");
});

test("no feeds at all: a tick reads the set and sends nothing", async () => {
  const r = rig([]); await r.pusher.init();
  const t = await r.pusher.tick();
  assert.equal(t.error, undefined); assert.equal(r.sent.length, 0);
});

test("200 feeds: reads of at most 100 keys, 8 batches of up to 28 through the lookup table, sent a few at a time", async () => {
  const ps = Array.from({ length: 200 }, (_, i) => mk(`M${i}`)), r = rig(ps);
  const lut = table([SET, ...ps.map((p) => new PublicKey(p.policy.feed))]);
  r.pusher.setLut(lut);
  await r.pusher.init(); r.reads.length = 0;
  const t = await r.pusher.tick();
  assert.equal(t.error, undefined);
  assert.deepEqual(r.reads, [100, 100, 1]);
  assert.equal(t.batches.length, 8); assert.ok(t.batches.every((b) => b.entries <= 28));
  assert.equal(t.sent, 8); assert.equal(r.state.peak, SEND_CONCURRENCY);
  assert.equal(new Set(r.sent.flatMap((s) => feedsOf(s, [lut]))).size, 200);
});

test("a feed not yet in the table is posted anyway, beside the ones that are", async () => {
  const ps = Array.from({ length: 40 }, (_, i) => mk(`M${i}`)), r = rig(ps.slice(0, 30), ps);
  const lut = table([SET, ...ps.slice(0, 30).map((p) => new PublicKey(p.policy.feed))]);
  r.pusher.setLut(lut); await r.pusher.init();
  r.pusher.setPolicies(ps);
  const t = await r.pusher.tick();
  assert.equal(t.error, undefined);
  assert.equal(new Set(r.sent.flatMap((s) => feedsOf(s, [lut]))).size, 40);
  assert.ok(r.sent.every((s) => s.length <= 1232));
});

/** a chain with one lookup table program: sends apply, the slot can be held at the extension slot */
function lutChain(authority: PublicKey) {
  const tables = new Map<string, AddressLookupTableAccount>(), st = { slot: 10, advance: true, sends: 0, readFails: false };
  const conn: LutConn = {
    async getSlot() { return st.advance ? ++st.slot : st.slot; },
    async getAddressLookupTable(a) { if (st.readFails) throw new Error("429"); return { value: tables.get(a.toBase58()) ?? null }; },
  };
  const send = async (ixs: TransactionInstruction[]) => {
    st.sends++;
    for (const ix of ixs) {
      const addr = ix.keys[0]!.pubkey, type = ix.data.readUInt32LE(0);
      if (type === 0) tables.set(addr.toBase58(), table([], authority, addr));
      else { const t = tables.get(addr.toBase58())!, n = Number(ix.data.readBigUInt64LE(4)), more = Array.from({ length: n }, (_, i) => new PublicKey(ix.data.subarray(12 + 32 * i, 44 + 32 * i)));
        const next = table([...t.state.addresses, ...more], authority, addr); next.state.lastExtendedSlot = st.slot; tables.set(addr.toBase58(), next); }
    }
  };
  assert.ok(AddressLookupTableProgram.programId);
  return { conn, send, tables, st };
}

test("lutKeeper: returns at once, hands the table over only once its new addresses are active; full table = a new one; unreadable table = no second one", async () => {
  const payer = Keypair.generate(), c = lutChain(payer.publicKey), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), got: AddressLookupTableAccount[] = [], logs: string[] = [];
  const keys = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey);
  let wake!: () => void; const held = new Promise<void>((r) => { wake = r; });
  const k = lutKeeper({ conn: c.conn, payer, file: path.join(dir, "lut.json"), live: true, log: (l) => logs.push(l), send: c.send, sleep: async () => { await held; } }, null, (l) => got.push(l));
  const first = keys(3);
  await k.want(first); assert.equal(got.length, 1);
  c.st.advance = false;
  const more = [...first, ...keys(25)], done = k.want(more);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got.length, 1, "extended but not yet usable: the old table stays in use");
  c.st.advance = true; wake(); await done;
  assert.equal(got.length, 2); assert.equal(got[1]!.state.addresses.length, 28);
  const sends = c.st.sends; await k.want(more.slice(0, 5)); assert.equal(c.st.sends, sends, "nothing missing, nothing done");

  const big = keys(LUT_MAX - 10);
  await k.want(big);
  assert.equal(got.length, 3); assert.equal(c.tables.size, 2); assert.equal(got[2]!.state.addresses.length, big.length);
  assert.ok(!got[2]!.key.equals(got[1]!.key));
  c.st.readFails = true; await k.want(keys(3));
  assert.equal(c.tables.size, 2); assert.ok(logs.some((l) => l.startsWith("PFP LUT update failed")));
});

test("Jupiter rate limit right after a feed is added: the known feeds keep their quotes", async () => {
  let now = T0, limited = false;
  const hub = new SourceHub({ fetchFn: (async () => (limited ? new Response("{}", { status: 429 }) : new Response(JSON.stringify({ m1: { usdPrice: 2 }, m2: { usdPrice: 3 } })))) as typeof fetch, nowMs: () => now, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: true });
  const pol = (m: string) => ({ ...mk(m).policy, sources: [{ kind: "jupiter-v3" as const, mint: m, maxAgeSec: 30 }] });
  await hub.fetch([pol("m1")]);
  limited = true; now += DEFAULT_MIN_INTERVAL_MS["jupiter-v3"] + 1;
  let r = await hub.fetch([pol("m1"), pol("m2")]);
  assert.equal(r.obs.get("m1")![0]!.price, 2); assert.match(r.obs.get("m2")![0]!.err!, /429/);
  now += 1_000; r = await hub.fetch([pol("m1"), pol("m2")]);
  assert.equal(r.obs.get("m1")![0]!.price, 2, "still served while backing off");
});

test("off by default; PFP_USER_FEEDS=1 needs the two program ids and allows an empty policy dir", () => {
  const env = { PFP_RPC_URL: "https://x", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "d" };
  assert.equal(parseConfig(env, []).userFeeds, undefined);
  assert.throws(() => parseConfig({ ...env, PFP_USER_FEEDS: "1" }, []), /PFP_ADAPTER_PROGRAM/);
  const on = { ...env, PFP_USER_FEEDS: "1", PFP_ADAPTER_PROGRAM: "a", PFP_CORE_PROGRAM: "c" };
  assert.deepEqual(parseConfig(on, []).userFeeds, { everyMs: 10_000, adapterProgram: "a", coreProgram: "c" });
  assert.equal(parseConfig({ ...on, PFP_USER_FEEDS_MS: "2000" }, []).userFeeds!.everyMs, 2_000);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-empty-"));
  assert.throws(() => loadPolicyDir(empty), /no policy files/);
  assert.deepEqual(loadPolicyDir(empty, { allowEmpty: true }), []);
});

test("move limit: a Post is held within maxMovePerMinBps per minute of the on-chain price; no limit on a first or long-stale price; file policies are untouched", async () => {
  const limited = (): LoadedPolicy => loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 });
  /** what is posted when the sources say ~100.1 and the feed holds `price`, published `age` slots ago */
  const posted = async (lp: LoadedPolicy, price: bigint, age: bigint, slot = 5_000, noMarket?: (f: string) => boolean) => {
    const r = rig([lp], [lp], noMarket); r.state.slot = slot;
    r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price, publishSlot: BigInt(slot) - age }));
    await r.pusher.init(); const t = await r.pusher.tick();
    assert.equal(t.sent, 1);
    const d = VersionedTransaction.deserialize(r.sent[0]!).message.compiledInstructions[0]!.data, b = Buffer.from(d);
    return { price: b.readBigUInt64LE(40), conf: b.readBigUInt64LE(48), logs: r.logs };
  };
  const up = await posted(limited(), 50_000_000n, 150n);
  assert.equal(up.price, 55_000_000n); assert.ok(up.conf <= (up.price * 50n) / 10_000n);
  assert.ok(up.logs.some((l) => l.startsWith("PFP ALERT kind=move_limited market=A")));
  assert.equal((await posted(limited(), 200_000_000n, 150n)).price, 180_000_000n);
  assert.equal((await posted(limited(), 50_000_000n, 15n)).price, 50_500_000n, "pro rata");
  assert.equal((await posted(limited(), 50_000_000n, 0n)).price, 50_000_000n);
  assert.equal((await posted(limited(), 50_000_000n, 1_500n)).price, 55_000_000n, "1,500 slots are still limited, and the time without a price is not saved up: 10 % in the first minute");
  assert.equal((await posted(limited(), 10_000_000n, 1_501n)).price, 11_000_000n, "a long gap alone lifts nothing: a market may still be live on this feed");
  assert.equal((await posted(limited(), 10_000_000n, 4_999n, 5_000, () => false)).price, 11_000_000n);
  const free = limited(), asked: string[] = [], known = (f: string) => { asked.push(f); return true; };
  assert.equal((await posted(free, 10_000_000n, 1_501n, 5_000, known)).price, 100_100_000n, "no market reads it: starts over");
  assert.deepEqual([...new Set(asked)], [free.policy.feed]);
  assert.equal((await posted(limited(), 10_000_000n, 1_500n, 5_000, known)).price, 11_000_000n, "not before the reset age");
  assert.equal((await posted(limited(), 0n, 5_000n)).price, 100_100_000n, "never published");
  assert.equal((await posted(mk("A"), 50_000_000n, 0n)).price, 100_100_000n);
});

test("move limit: a held price's conf is cut to the set's confCapBps of the posted price, or the program would skip the entry", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]); r.state.slot = 5_000;
  r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 1_000_000n, publishSlot: 4_850n }));
  await r.pusher.init(); assert.equal((await r.pusher.tick()).sent, 1);
  const b = Buffer.from(VersionedTransaction.deserialize(r.sent[0]!).message.compiledInstructions[0]!.data);
  const capBps = parseSet(Buffer.from(r.accounts.get(SET.toBase58())!.data)).params.confCapBps;
  assert.equal(b.readBigUInt64LE(40), 1_100_000n);
  assert.equal(b.readBigUInt64LE(48), (1_100_000n * capBps) / 10_000n, "the sources' half spread (100,000 units) is far wider than the cap");
});

test("move limit: never more than the limit from any price of the last minute, however old the oldest post in the aggregate is", () => {
  const feed = (price: bigint, publishSlot: bigint) => ({ price, publishSlot });
  let seen: Seen[] = [];
  seen = remember(seen, feed(100_000n, 1_000n), 1_010n);
  seen = remember(seen, feed(108_000n, 1_010n), 1_100n); // up 8 % already; its oldest post is 90 slots old
  assert.equal(limitMove(300_000n, feed(108_000n, 1_010n), 1_100n, 1_000), 114_480n); // pro rata alone: 14.5 % within the minute
  assert.equal(limitMove(300_000n, feed(108_000n, 1_010n), 1_100n, 1_000, seen), 110_000n);
  assert.equal(limitMove(1n, feed(108_000n, 1_010n), 1_100n, 1_000, seen), 101_520n); // down: pro rata is the tighter one here
  assert.equal(limitMove(1n, feed(100_000n, 1_000n), 1_149n, 1_000, [{ price: 108_000n, slot: 1_100n }, { price: 100_000n, slot: 1_149n }]), 97_200n); // 10 % under the 108,000 seen in this minute
  assert.equal(limitMove(109_000n, feed(108_000n, 1_010n), 1_100n, 1_000, seen), 109_000n); // inside both: untouched
  assert.equal(limitMove(300_000n, feed(100_000n, 1_000n), 2_500n, 1_000), 110_000n); // ten minutes without a price are worth one minute, also with no reading remembered
});
test("move limit: the minute covers one reading from before it, and starts over only after a price past the reset age on a feed no market reads", () => {
  const at = (seen: Seen[], price: bigint, slot: bigint, publishSlot = slot - 5n, noMarket = false) => remember(seen, { price, publishSlot }, slot, noMarket);
  let seen = at(at(at([], 1n, 1_000n), 2n, 1_100n), 3n, 1_200n);
  assert.deepEqual(seen.map((x) => x.price), [1n, 2n, 3n]); // 1_100 is only 100 slots old: 1_000 still covers the start of the minute
  seen = at(seen, 4n, 1_250n);
  assert.deepEqual(seen.map((x) => x.price), [2n, 3n, 4n]);
  assert.deepEqual(at(seen, 4n, 1_250n), seen); // the same slot twice: one reading
  assert.deepEqual(at(seen, 4n, 3_000n, 1_499n, true), []); // 1,501 slots old, no market: the next price is a new start, not held to the old one
  assert.equal(at(seen, 4n, 3_000n, 1_500n, true).length, 2);
  assert.equal(at(seen, 4n, 3_000n, 1_499n).length, 2); // a market may read it: still held
  assert.deepEqual(at([], 0n, 1_000n), []); // no price yet
});

test("move limit: a price of a few units still moves, one unit at a time, both ways; the minute still bounds it", () => {
  const last = (price: bigint) => ({ price, publishSlot: 1_000n });
  assert.equal(limitMove(10_000n, last(50n), 1_015n, 1_000), 51n);
  assert.equal(limitMove(1n, last(50n), 1_015n, 1_000), 49n);
  assert.equal(limitMove(10_000n, last(50n), 1_000n, 1_000), 50n); // no time passed
  assert.equal(limitMove(10_000n, last(5n), 1_150n, 1_000, [{ price: 5n, slot: 1_100n }]), 6n);
  assert.equal(limitMove(10_000n, last(55n), 1_015n, 1_000, [{ price: 50n, slot: 1_000n }]), 55n); // 10 % of 50 used up in this minute
  // from 5 units back to 10,000: no freeze
  let price = 5n, slot = 1_000n, seen: Seen[] = [];
  for (let i = 0; i < 2_000 && price < 10_000n; i++) { const from = slot; slot += 20n; seen = remember(seen, { price, publishSlot: from }, slot); price = limitMove(10_000n, { price, publishSlot: from }, slot, 1_000, seen); }
  assert.equal(price, 10_000n);
});

test("one source held off for longer than the reset age, then a pump: the feed still moves 10 % in the first minute", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]); r.state.slot = 5_000;
  r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 33_000_000n, publishSlot: 4_999n }));
  await r.pusher.init(); await r.pusher.tick(); const before = r.sent.length;
  r.state.slot = 7_000; r.now.ms += 800_000; // 2,000 slots with no aggregation; the sources now say ~100
  await r.pusher.tick();
  assert.equal(r.sent.length, before + 1);
  assert.equal(Buffer.from(VersionedTransaction.deserialize(r.sent.at(-1)!).message.compiledInstructions[0]!.data).readBigUInt64LE(40), 36_300_000n);
});

test("move limit: the minute belongs to the feed, so a changed market name does not lose it", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]);
  const set = (price: bigint, publishSlot: bigint) => r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price, publishSlot }));
  await r.pusher.init(); r.state.slot = 5_000; set(50_000_000n, 4_990n); await r.pusher.tick();
  r.pusher.setPolicies([{ ...lp, policy: { ...lp.policy, market: "A.renamed" } }]);
  r.state.slot = 5_050; r.now.ms += 20_000; set(54_000_000n, 4_950n); await r.pusher.tick();
  assert.equal(Buffer.from(VersionedTransaction.deserialize(r.sent.at(-1)!).message.compiledInstructions[0]!.data).readBigUInt64LE(40), 55_000_000n, "10 % over the 50 seen 50 slots ago; pro rata alone gives 57.6");
});

test("after a failed send no further batch of the tick starts", async () => {
  const ps = Array.from({ length: 200 }, (_, i) => mk(`M${i}`)), r = rig(ps); let tries = 0;
  r.pusher.setLut(table([SET, ...ps.map((p) => new PublicKey(p.policy.feed))])); await r.pusher.init();
  (r.conn as { sendRawTransaction: unknown }).sendRawTransaction = async () => { tries++; throw new Error("blockhash not found"); };
  const t = await r.pusher.tick();
  assert.equal(t.batches.length, SEND_CONCURRENCY); assert.equal(tries, SEND_CONCURRENCY); assert.equal(t.sent, 0);
});
