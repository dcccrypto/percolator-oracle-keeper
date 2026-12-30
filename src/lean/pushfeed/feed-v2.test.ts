/** Feeds of the second layout (rewritten Core): the pusher posts what it sees, the program limits it; user feeds are found through FeedRelay. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import type { PusherConn } from "./endpoints.ts";
import { parseConfig } from "./config.ts";
import { deriveRoot, ROOT_SIZE } from "./client.ts";
import { parseAnyFeed, PFR2, V1_SIZE, V2_SIZE } from "./feed.ts";
import { loadPolicy, policyHashOf } from "./policy.ts";
import { PushFeedPusher } from "./pusher.ts";
import { PROG, SET, feedAccount, setAccount, type FeedOpts } from "./testkit.ts";
import { expandUserPolicy, memoText, type FeedEvent } from "./user-policy.ts";
import { Ours, type Stack } from "./ours.ts";
import { AWAKE_SEC, MARKET_CHECK_MS, MISSES_ALLOWED, UserFeeds, feedLogAddress, type FeedConn } from "./user-feeds.ts";
import { RELAY_CFG_SIZE, RELAY_VERSION, SOURCE_PUSH, SOURCE_PYTH_V2, deriveRelayPda } from "../rewrite/vendor/companions/feedrelay.js";
import { parseMarket } from "../rewrite/vendor/core2/index.js";
import { account, keyOfAccount } from "../rewrite/fixtures/fixture.js";

const v2 = (o: FeedOpts, lim = 0n, cap = 0n): AccountInfo<Buffer> => {
  const a = feedAccount(o), b = Buffer.alloc(V2_SIZE); a.data.copy(b); b.writeUInt32LE(PFR2, 0); b.writeUInt32LE(0x41444650, 32); b.writeBigUInt64LE(lim, 512); b.writeBigUInt64LE(cap, 528); return { ...a, data: b };
};

test("both layouts are read; what is neither is refused", () => {
  const h = Buffer.alloc(32, 7), one = parseAnyFeed(feedAccount({ v1: true, policyHash: h, price: 5n }).data)!, two = parseAnyFeed(v2({ policyHash: h, price: 5n }, 4n, 9n).data)!;
  assert.equal(one.price, 5n); assert.equal(one.limited, undefined); assert.equal(two.price, 5n); assert.deepEqual(two.limited, { price: 4n, slot: 0n, capUsd: 9n }); assert.ok(two.policyHash.equals(h));
  assert.equal(parseAnyFeed(Buffer.alloc(V2_SIZE)), null, "576 bytes without the magic"); const half = Buffer.from(v2({ policyHash: h }).data); half.writeUInt32LE(0, 32); assert.equal(parseAnyFeed(half), null, "only one of its two marks"); assert.equal(parseAnyFeed(v2({ policyHash: h }).data.subarray(0, V1_SIZE)), null, "a cut v2"); assert.equal(parseAnyFeed(Buffer.alloc(100)), null);
});

// ---- user feeds through FeedRelay: the relay and the market of the captured launch, with the source changed to a PushFeed
const RELAY = new PublicKey(account("relay").owner), CORE = new PublicKey(account("market").owner), LAUNCHER = new PublicKey(account("record").owner), DEX = parseMarket(Buffer.from(account("market").data)).dex, ADMIN = Keypair.generate().publicKey, /** our other exchange, and its launcher config */ DEX2 = Keypair.generate().publicKey, CFG2 = Keypair.generate().publicKey, T0 = 1_800_000_000;
function world(edit?: (relay: Buffer) => void, record: Buffer | null = Buffer.from(account("record").data)) {
  const k = () => Keypair.generate().publicKey.toBase58(), e: FeedEvent = { pf: 1, op: "feed", f: k(), m: k(), s: "TKN", d: 6, u: -9, p: [["ps", k(), "SOL"]], t: "thin", g: [] };
  const relay = Buffer.from(account("relay").data); relay[5] = SOURCE_PUSH; assert.equal(relay.length, RELAY_CFG_SIZE); assert.equal(relay[4], RELAY_VERSION);
  // sourceAccount and sourceOwner are found by their present values, so this does not repeat the offsets of the client
  const at = (k2: PublicKey) => { const i = relay.indexOf(k2.toBuffer()); assert.ok(i > 0); return i; }, src = at(keyOfAccount("feed")), own = at(new PublicKey(account("feed").owner));
  new PublicKey(e.f).toBuffer().copy(relay, src); PROG.toBuffer().copy(relay, own); edit?.(relay);
  const root = Buffer.alloc(ROOT_SIZE); ADMIN.toBuffer().copy(root, 8); const A = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({ data, owner, lamports: 1, executable: false }), accounts = new Map([[deriveRoot(PROG)[0].toBase58(), A(root, PROG)], [e.f, v2({ policyHash: policyHashOf(expandUserPolicy(e)), unitExp: e.u })], [keyOfAccount("market").toBase58(), A(Buffer.from(account("market").data), CORE)]]);
  const memo = memoText(e), clock = { sec: T0 }, asked: string[] = [], read = new Set<string>(), logs: string[] = [], records = { list: record ? [record] : [], refused: false, /** our market's relay; the others in `more` */ relay: true }, more: { pubkey: PublicKey; account: { data: Buffer } }[] = [];
  const conn: FeedConn = {
    async getSignaturesForAddress(a, o) { assert.ok(a.equals(feedLogAddress(PROG, SET))); return o.until ? [] : [{ signature: "s1", err: null, memo: `[${memo.length}] ${memo}`, blockTime: T0 }]; }, async getTransaction() { return null; },
    async getMultipleAccountsInfo(keys) { return keys.map((x) => { read.add(x.toBase58()); return accounts.get(x.toBase58()) ?? null; }); },
    async getProgramAccounts(p, o) { asked.push(p.toBase58()); if (p.equals(LAUNCHER)) { if (records.refused) throw new Error("no"); assert.deepEqual(o.filters, [{ dataSize: 272 }]); return records.list.map((data) => ({ pubkey: keyOfAccount("record"), account: { data } })); } assert.deepEqual(o.filters, [{ dataSize: RELAY_CFG_SIZE }]); return [...(records.relay ? [{ pubkey: keyOfAccount("relay"), account: { data: relay } }] : []), ...more]; },
  };
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-v2-")), "s.json"), make = () => new UserFeeds({ conn, programId: PROG, set: SET, adapterProgram: RELAY, coreProgram: CORE, relayProgram: RELAY, ours: new Ours({ core: CORE.toBase58(), launcher: LAUNCHER, controller: PROG, relay: RELAY, relayRoot: "", pushSet: SET.toBase58(), exchanges: new Map([[DEX.toBase58(), new Set([keyOfAccount("launcherCfg").toBase58()])], [DEX2.toBase58(), new Set([CFG2.toBase58()])]]) } satisfies Stack, (p, o) => conn.getProgramAccounts(p, o), (l) => logs.push(l), `${stateFile}.ours`), stateFile, log: (l) => logs.push(l), now: () => clock.sec * 1000 }), uf = make();
  /** polls long after the feed was made: only a market keeps it awake */
  const later = async () => { await uf.poll(); clock.sec += AWAKE_SEC + 1; for (let i = 0; i <= MISSES_ALLOWED + 1; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; } return uf.active().map((l) => l.policy.feed); };
  return { e, uf, make, relay, more, stateFile, later, asked, read, logs, accounts, records, clock };
}
test("a feed that a market reads through a FeedRelay stays awake; the adapter program is not asked", async () => {
  const w = world(); assert.ok(deriveRelayPda(RELAY, keyOfAccount("relay"))[0]); assert.deepEqual(await w.later(), [w.e.f], w.logs.join("\n")); assert.deepEqual([...new Set(w.asked)], [RELAY.toBase58(), LAUNCHER.toBase58()]); assert.equal(w.asked.filter((x) => x === LAUNCHER.toBase58()).length, 1, "a record never changes: it is read once");
});
test("a market that our launcher did not make keeps no feed awake, so it holds no place, and is not read: no record, one of another launcher config, of another relay, of another number; nor one that is on another exchange or has another number by now", async () => {
  const swap = (b: Buffer, from: PublicKey) => { const i = b.indexOf(from.toBuffer()); assert.ok(i > 0); Keypair.generate().publicKey.toBuffer().copy(b, i); return b; }, mine = () => Buffer.from(account("record").data), market = keyOfAccount("market").toBase58(), other = mine(); other.writeBigUInt64LE(other.readBigUInt64LE(104) + 1n, 104); const theirs = swap(mine(), keyOfAccount("market"));
  for (const [what, list] of [["no record", [theirs]], ["config", [theirs, swap(mine(), keyOfAccount("launcherCfg"))]], ["relay", [swap(mine(), keyOfAccount("relay"))]], ["number", [other]]] as [string, Buffer[]][]) { const w = world(); w.records.list = list; assert.deepEqual(await w.later(), [], what); assert.ok(!w.read.has(market), `${what}: it was read`); assert.equal(w.uf.places().doc.taken, 0, what); }
  for (const [what, edit] of [["exchange", (b: Buffer) => swap(b, DEX)], ["number", (b: Buffer) => { b.writeBigUInt64LE(b.readBigUInt64LE(8) + 1n, 8); return b; }]] as [string, (b: Buffer) => Buffer][]) { const w = world(); edit(w.accounts.get(market)!.data); assert.deepEqual(await w.later(), [], `${what} of the market itself`); }
});
/** a poll every 3 s for the first minute, as in the robot, and then every 30 s: a check is made once a minute, and after a quarter of one when it failed */
const ticks = (sec: number) => [...Array.from({ length: 21 }, (_, i) => i * 3), ...Array.from({ length: Math.max(0, sec / 30 - 2) }, (_, i) => 90 + i * 30)];
/** a robot that starts anew on the file of one that had its place, long after its feed was made: it knows no record yet. When its feed had no price, and how often the records were listed */
async function restarted(sec: number, at: (t: number, w: ReturnType<typeof world>) => void, w = world()) {
  await w.uf.poll(); w.clock.sec += AWAKE_SEC + 1; await w.uf.poll(); assert.deepEqual(w.uf.places().doc.served, [w.e.f]); const uf = w.make(), gone: number[] = []; await uf.start(); w.asked.length = 0; const from = w.clock.sec;
  for (const t of ticks(sec)) { w.clock.sec = from + t; at(t, w); await uf.poll(); if (!uf.places().doc.served.includes(w.e.f)) gone.push(t); } return { gone, listed: w.asked.filter((x) => x === LAUNCHER.toBase58()).length, w };
}
/** the captured record, with another market, config or relay in it */
const record = (o: { market?: PublicKey; cfg?: PublicKey; relay?: PublicKey } = {}) => { const b = Buffer.from(account("record").data); for (const [k, from] of [["market", "market"], ["cfg", "launcherCfg"], ["relay", "relay"]] as const) if (o[k]) { const i = b.indexOf(keyOfAccount(from).toBuffer()); assert.ok(i > 0); o[k].toBuffer().copy(b, i); } return b; }, any = () => Keypair.generate().publicKey;
/** a relay on this feed for a market without a record */
const stranger = (w: ReturnType<typeof world>) => { const b = Buffer.from(w.relay); any().toBuffer().copy(b, b.indexOf(keyOfAccount("market").toBuffer())); w.more.push({ pubkey: any(), account: { data: b } }); };
test("whatever is not shown, no feed of a market that is known loses its place, also after a start and for as long as it lasts (council rw-ownrobots-1230-r1, F1 to F3): the records refused, none, others only, none and then refused; no relays, all but this one; and all of it with a stranger asking", async () => {
  const bad: [string, (t: number, w: ReturnType<typeof world>) => void][] = [
    ["refused", (_, w) => { w.records.refused = true; }], ["none", (_, w) => { w.records.list = []; }], ["others only", (_, w) => { w.records.list = [record({ market: any() })]; }], ["none for 33 s, then all, then refused", (t, w) => { w.records.list = t < 33 ? [] : [record()]; w.records.refused = t >= 540; }],
    ["no relays", (_, w) => { w.records.relay = false; }], ["all relays but this one, and no records", (t, w) => { w.records.relay = false; w.records.list = []; if (!t) stranger(w); }] ];
  await Promise.all(bad.flatMap(([what, at]) => [false, true].map(async (asks) => { const r = await restarted(2_400, (t, w) => { if (asks && !t) stranger(w); at(t, w); }); assert.deepEqual(r.gone, [], `${what}${asks ? ", with a stranger" : ""}`); })));
});
test("a market that is launched while the records are refused keeps its feed for as long as that lasts; while the node shows a list without it, it is not known yet: its feed is awake for its first hour, and has its place again with the next check after the record is shown", async () => {
  const w = world(); w.records.list = [record({ market: any() })]; w.records.refused = true; let from = w.clock.sec; for (const t of ticks(9_000)) { w.clock.sec = from + t; await w.uf.poll(); assert.deepEqual(w.uf.places().doc.served, [w.e.f], `refused, ${t} s`); }
  for (const shown of [3_300, 7_200]) { const v = world(), gone: number[] = []; v.records.list = [record({ market: any() })]; from = v.clock.sec; for (const t of ticks(9_000)) { v.clock.sec = from + t; if (t === shown) v.records.list.push(record()); await v.uf.poll(); if (!v.uf.places().doc.served.length) gone.push(t); } if (shown < 3_600) assert.deepEqual(gone, []); else assert.ok(gone[0]! >= AWAKE_SEC && gone.at(-1)! <= shown + 60, `${gone[0]} to ${gone.at(-1)}`); }
});
test("drawn: two hours from the launch on, of a robot that is started again now and then, while records and relays are shown, refused, not shown or shown in part, with strangers, a launch from a dropped fork on the same key, and one of the same key and number on our other exchange: the feed never loses its place", async () => {
  for (let seed = 1; seed <= 12; seed++) {
    let s = seed; const rnd = () => { s = (s * 1_103_515_245 + 12_345) % 2_147_483_648; return s / 2_147_483_648; }, w = world(), twin = record({ cfg: CFG2, relay: any() }), others = [record({ market: any() }), ...(rnd() < 0.5 ? [twin] : [])], real = 600 + rnd() * 1_200, shownBy = real + 600; w.records.list = [...others, ...(rnd() < 0.5 ? [record({ relay: any() })] : [])]; // the fork, until the real launch is there
    let uf = w.uf, until = real, starts = 0, bad = 0; const from = w.clock.sec, kinds = new Set<number>(); for (let t = 0; t <= 9_000; t += 15) {
      w.clock.sec = from + t; if (t >= until) { const how = t < shownBy ? 0 : Math.floor(rnd() * 6); until = t + (t < shownBy ? 600 : 3 + rnd() * 1_500); kinds.add(how); w.records.refused = how === 1; w.records.list = how === 2 ? [] : how === 3 ? others : rnd() < 0.5 ? [...others, record()] : [record(), ...others]; w.records.relay = how !== 4 && how !== 5; if (how === 5) w.records.list = []; if (how) bad++; }
      if (rnd() < 0.02) stranger(w); if (rnd() < 0.02) { uf = w.make(); await uf.start(); starts++; } await uf.poll(); assert.deepEqual(uf.places().doc.served, [w.e.f], `seed ${seed}, ${t} s`);
    } assert.ok(starts && bad && kinds.size > 2, `seed ${seed}`);
  }
});
test("a market of ours that is closed and made again with the same key, number and relay on our other exchange keeps its feed, also when its first launch was only read and never had a relay (council rw-ownrobots2-1230-r1, F2)", async () => {
  const on2 = (w: ReturnType<typeof world>) => { DEX2.toBuffer().copy(w.accounts.get(keyOfAccount("market").toBase58())!.data, 16); w.records.list.push(record({ cfg: CFG2 })); }, minutes = async (w: ReturnType<typeof world>, uf: UserFeeds, n: number) => { for (let i = 0; i < n; i++) { await uf.poll(); w.clock.sec += 60; assert.equal(uf.places().doc.taken, 1, `minute ${i}`); } };
  const w = world(); assert.deepEqual(await w.later(), [w.e.f]); on2(w); await minutes(w, w.uf, 30);
  const v = world(); v.records.relay = false; await v.uf.poll(); stranger(v); v.clock.sec += 61; await v.uf.poll(); v.more.length = 0; on2(v); v.records.relay = true; await minutes(v, v.uf, 150); const uf = v.make(); await uf.start(); await minutes(v, uf, 30);
});
test("how many checks were good since the start, when the last one was, and when the last one failed: what swap.sh waits for; eight minutes in which none is good, as on 28 December, count nothing", async () => {
  const w = world(), T = () => w.clock.sec, go = async (sec: number) => { for (let t = 0; t < sec; t += 3) { await w.uf.poll(); w.clock.sec += 3; } }; assert.deepEqual(w.uf.checks, { good: 0, at: 0, failed: 0 }); await go(300); const five = { ...w.uf.checks }; assert.deepEqual([five.good, five.failed], [5, 0]); assert.ok(T() - five.at <= 63);
  stranger(w); w.records.refused = true; await go(480); assert.deepEqual([w.uf.checks.good, w.uf.checks.at], [five.good, five.at]); assert.ok(T() - w.uf.checks.failed <= 18); w.records.refused = false; await go(60); assert.equal(w.uf.checks.good, 6); assert.ok(w.uf.checks.at > w.uf.checks.failed); assert.deepEqual(w.make().checks, { good: 0, at: 0, failed: 0 });
});
test("a check that failed is made again after a quarter of a minute, not at every poll: a stranger's relay and a node that refuses the records make no storm", async () => {
  const w = world(); assert.deepEqual(await w.later(), [w.e.f]); stranger(w); w.records.refused = true; w.asked.length = 0; for (let t = 0; t < 600; t += 3) { await w.uf.poll(); w.clock.sec += 3; }
  assert.ok(w.asked.length >= 60 && w.asked.length <= 2 * 41, `${w.asked.length} lists in ten minutes`); assert.deepEqual(w.uf.places().doc.served, [w.e.f]); w.records.refused = false; w.asked.length = 0; for (let t = 0; t < 21; t += 3) { await w.uf.poll(); w.clock.sec += 3; } assert.equal(w.asked.length, 2, "and once when it answers");
});
test("a stack that never had a market: a feed that nobody uses gives its place back; so does one whose market is closed, though its record stays", async () => {
  const w = world(); w.records.relay = false; w.records.list = []; assert.deepEqual(await w.later(), []); assert.equal(w.uf.places().doc.taken, 0); assert.doesNotMatch(w.logs.join("\n"), /feedmarkets/);
  const v = world(); assert.deepEqual(await v.later(), [v.e.f]); v.accounts.delete(keyOfAccount("market").toBase58()); for (let i = 0; i <= MISSES_ALLOWED + 1; i++) { await v.uf.poll(); v.clock.sec += MARKET_CHECK_MS / 1000; } assert.equal(v.uf.places().doc.taken, 0);
});
test("what the relay of a market says when it is shown is followed: on another feed it keeps this one no longer; what a stranger's relay for the same market says is not", async () => {
  const at = (w: ReturnType<typeof world>, b: Buffer) => { any().toBuffer().copy(b, b.indexOf(new PublicKey(w.e.f).toBuffer())); return b; }, v = world(); v.more.push({ pubkey: any(), account: { data: at(v, Buffer.from(v.relay)) } }); assert.deepEqual(await v.later(), [v.e.f]);
  const w = world(); assert.deepEqual(await w.later(), [w.e.f]); at(w, w.relay); for (let i = 0; i <= MISSES_ALLOWED + 1; i++) { await w.uf.poll(); w.clock.sec += MARKET_CHECK_MS / 1000; } assert.equal(w.uf.places().doc.taken, 0);
});
test("strangers cost one read of the records a check, all together: with 1,000 relays of theirs on a feed of ours none of their markets is read", async () => {
  const w = world(); for (let i = 0; i < 1_000; i++) stranger(w);
  const r = await restarted(600, () => {}, w); assert.deepEqual(r.gone, []); assert.ok(r.listed && r.listed <= 11, `${r.listed}`); assert.ok(w.read.size <= 4, `${w.read.size} accounts were read`);
});
test("a relay of another source type, version, Core or feed program, and a market with another oracle, keep nothing awake", async () => {
  const swap = (from: PublicKey) => (b: Buffer) => { Keypair.generate().publicKey.toBuffer().copy(b, b.indexOf(from.toBuffer())); };
  for (const [what, edit] of [["type", (b: Buffer) => { b[5] = SOURCE_PYTH_V2; }], ["version", (b: Buffer) => { b[4] = 2; }], ["Core", swap(CORE)], ["feed program", swap(PROG)], ["market", swap(keyOfAccount("market"))]] as [string, (b: Buffer) => void][]) assert.deepEqual(await world(edit).later(), [], what);
  const w = world(), m = w.accounts.get(keyOfAccount("market").toBase58())!, pda = deriveRelayPda(RELAY, keyOfAccount("relay"))[0]; Keypair.generate().publicKey.toBuffer().copy(m.data, m.data.indexOf(pda.toBuffer())); assert.deepEqual(await w.later(), [], "oracle");
});
test("settings: PFP_RELAY_PROGRAM replaces the adapter", () => {
  const env = { PFP_RPC_URL: "http://127.0.0.1:1", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_PROVIDERS: "f", PFP_CORE_PROGRAM: "c" };
  assert.throws(() => parseConfig(env, []), /PFP_ADAPTER_PROGRAM/); assert.equal(parseConfig({ ...env, PFP_RELAY_PROGRAM: "r", PFP_MANIFEST: "m" }, []).relayProgram, "r"); assert.throws(() => parseConfig({ ...env, PFP_RELAY_PROGRAM: "r" }, []), /PFP_MANIFEST is required/); assert.equal(parseConfig({ ...env, PFP_ADAPTER_PROGRAM: "a" }, []).relayProgram, undefined);
});
