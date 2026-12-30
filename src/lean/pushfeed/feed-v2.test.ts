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
const RELAY = new PublicKey(account("relay").owner), CORE = new PublicKey(account("market").owner), LAUNCHER = new PublicKey(account("record").owner), DEX = parseMarket(Buffer.from(account("market").data)).dex, ADMIN = Keypair.generate().publicKey, T0 = 1_800_000_000;
function world(edit?: (relay: Buffer) => void, record: Buffer | null = Buffer.from(account("record").data)) {
  const k = () => Keypair.generate().publicKey.toBase58(), e: FeedEvent = { pf: 1, op: "feed", f: k(), m: k(), s: "TKN", d: 6, u: -9, p: [["ps", k(), "SOL"]], t: "thin", g: [] };
  const relay = Buffer.from(account("relay").data); relay[5] = SOURCE_PUSH; assert.equal(relay.length, RELAY_CFG_SIZE); assert.equal(relay[4], RELAY_VERSION);
  // sourceAccount and sourceOwner are found by their present values, so this does not repeat the offsets of the client
  const at = (k2: PublicKey) => { const i = relay.indexOf(k2.toBuffer()); assert.ok(i > 0); return i; }, src = at(keyOfAccount("feed")), own = at(new PublicKey(account("feed").owner));
  new PublicKey(e.f).toBuffer().copy(relay, src); PROG.toBuffer().copy(relay, own); edit?.(relay);
  const root = Buffer.alloc(ROOT_SIZE); ADMIN.toBuffer().copy(root, 8); const A = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({ data, owner, lamports: 1, executable: false }), accounts = new Map([[deriveRoot(PROG)[0].toBase58(), A(root, PROG)], [e.f, v2({ policyHash: policyHashOf(expandUserPolicy(e)), unitExp: e.u })], [keyOfAccount("market").toBase58(), A(Buffer.from(account("market").data), CORE)]]);
  const memo = memoText(e), clock = { sec: T0 }, asked: string[] = [], read = new Set<string>(), logs: string[] = [], records = { list: record ? [record] : [], refused: false, /** what the config says that there are */ count: 1, /** the program that has it */ config: LAUNCHER as PublicKey | null }, more: { pubkey: PublicKey; account: { data: Buffer } }[] = [], config = keyOfAccount("launcherCfg").toBase58();
  const conn: FeedConn = {
    async getSignaturesForAddress(a, o) { assert.ok(a.equals(feedLogAddress(PROG, SET))); return o.until ? [] : [{ signature: "s1", err: null, memo: `[${memo.length}] ${memo}`, blockTime: T0 }]; }, async getTransaction() { return null; },
    async getMultipleAccountsInfo(keys) { return keys.map((x) => { read.add(x.toBase58()); if (x.toBase58() === config) { const d = Buffer.from(account("launcherCfg").data); assert.equal(d.readBigUInt64LE(240), 1n); d.writeBigUInt64LE(BigInt(records.count), 240); return records.config && A(d, records.config); } return accounts.get(x.toBase58()) ?? null; }); },
    async getProgramAccounts(p, o) { asked.push(p.toBase58()); if (p.equals(LAUNCHER)) { if (records.refused) throw new Error("no"); assert.deepEqual(o.filters, [{ dataSize: 272 }]); return records.list.map((data) => ({ pubkey: keyOfAccount("record"), account: { data } })); } assert.deepEqual(o.filters, [{ dataSize: RELAY_CFG_SIZE }]); return [{ pubkey: keyOfAccount("relay"), account: { data: relay } }, ...more]; },
  };
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-v2-")), "s.json"), make = () => new UserFeeds({ conn, programId: PROG, set: SET, adapterProgram: RELAY, coreProgram: CORE, relayProgram: RELAY, ours: new Ours({ core: CORE.toBase58(), launcher: LAUNCHER, controller: PROG, relay: RELAY, relayRoot: "", pushSet: SET.toBase58(), exchanges: new Map([[DEX.toBase58(), new Set([keyOfAccount("launcherCfg").toBase58()])]]) } satisfies Stack, { list: (p, o) => conn.getProgramAccounts(p, o), accounts: (k) => conn.getMultipleAccountsInfo(k) }), stateFile, log: (l) => logs.push(l), now: () => clock.sec * 1000 }), uf = make();
  /** polls long after the feed was made: only a market keeps it awake */
  const later = async () => { await uf.poll(); clock.sec += AWAKE_SEC + 1; for (let i = 0; i <= MISSES_ALLOWED + 1; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; } return uf.active().map((l) => l.policy.feed); };
  return { e, uf, make, relay, more, later, asked, read, logs, accounts, records, clock };
}
test("a feed that a market reads through a FeedRelay stays awake; the adapter program is not asked", async () => {
  const w = world(); assert.ok(deriveRelayPda(RELAY, keyOfAccount("relay"))[0]); assert.deepEqual(await w.later(), [w.e.f], w.logs.join("\n")); assert.deepEqual([...new Set(w.asked)], [RELAY.toBase58(), LAUNCHER.toBase58()]); assert.equal(w.asked.filter((x) => x === LAUNCHER.toBase58()).length, 1, "a record never changes: it is read once");
});
test("a market that our launcher did not make keeps no feed awake, so it holds no place, and is not read: no record, one of another launcher config, of another relay, of another number; nor one that is on another exchange or has another number by now", async () => {
  const swap = (b: Buffer, from: PublicKey) => { const i = b.indexOf(from.toBuffer()); assert.ok(i > 0); Keypair.generate().publicKey.toBuffer().copy(b, i); return b; }, mine = () => Buffer.from(account("record").data), market = keyOfAccount("market").toBase58(), other = mine(); other.writeBigUInt64LE(other.readBigUInt64LE(104) + 1n, 104); const theirs = swap(mine(), keyOfAccount("market"));
  for (const [what, list] of [["no record", [theirs]], ["config", [theirs, swap(mine(), keyOfAccount("launcherCfg"))]], ["relay", [swap(mine(), keyOfAccount("relay"))]], ["number", [other]]] as [string, Buffer[]][]) { const w = world(); w.records.list = list; assert.deepEqual(await w.later(), [], what); assert.ok(!w.read.has(market), `${what}: it was read`); assert.equal(w.uf.places().doc.taken, 0, what); }
  for (const [what, edit] of [["exchange", (b: Buffer) => swap(b, DEX)], ["number", (b: Buffer) => { b.writeBigUInt64LE(b.readBigUInt64LE(8) + 1n, 8); return b; }]] as [string, (b: Buffer) => Buffer][]) { const w = world(); edit(w.accounts.get(market)!.data); assert.deepEqual(await w.later(), [], `${what} of the market itself`); }
});
/** a poll every 3 s for the first minute, as in the robot, and then every 30 s: a check is made once a minute, and again at the next poll when it failed */
const ticks = (sec: number) => [...Array.from({ length: 21 }, (_, i) => i * 3), ...Array.from({ length: Math.max(0, sec / 30 - 2) }, (_, i) => 90 + i * 30)];
/** a robot that starts anew on the file of one that had its place, long after its feed was made: it knows no record yet. When its feed had no price, and how often the records were listed */
async function restarted(sec: number, at: (t: number, w: ReturnType<typeof world>) => void, w = world()) {
  await w.uf.poll(); w.clock.sec += AWAKE_SEC + 1; await w.uf.poll(); assert.deepEqual(w.uf.places().doc.served, [w.e.f]); const uf = w.make(), gone: number[] = []; await uf.start(); w.asked.length = 0; const from = w.clock.sec;
  for (const t of ticks(sec)) { w.clock.sec = from + t; at(t, w); await uf.poll(); if (!uf.places().doc.served.includes(w.e.f)) gone.push(t); } return { gone, listed: w.asked.filter((x) => x === LAUNCHER.toBase58()).length, w };
}
const another = () => { const b = Buffer.from(account("record").data); Keypair.generate().publicKey.toBuffer().copy(b, b.indexOf(keyOfAccount("market").toBuffer())); return b; };
test("while it can not be said whose a market is no check counts, and nobody loses a place (council rw-ownrobots-1230-r1, F1 to F3): the records refused, none shown, only some, none for 33 s and then one read refused; and the config that counts them not shown, or of another program", async () => {
  const all = [Buffer.from(account("record").data)], one = another(), bad: [string, (t: number, w: ReturnType<typeof world>) => void][] = [
    ["refused", (_, w) => { w.records.refused = true; }], ["none", (_, w) => { w.records.list = []; }], ["none for 11 minutes", (t, w) => { w.records.list = t < 660 ? [] : all; }], ["some for 11 minutes", (t, w) => { w.records.count = 2; w.records.list = t < 660 ? [one] : [one, ...all]; }],
    ["one of two, then refused", (t, w) => { w.records.count = 2; w.records.list = [one]; w.records.refused = t > 0; }], ["none, whole, refused", (t, w) => { w.records.list = t < 33 ? [] : all; w.records.refused = t >= 540 && t < 600; }], ["no config", (_, w) => { w.records.config = null; }], ["a config of another program", (_, w) => { w.records.config = PROG; }] ];
  await Promise.all(bad.map(async ([what, at]) => { const r = await restarted(what.includes("11 minutes") || what.includes("whole") ? 3_600 : 2_400, at); assert.deepEqual(r.gone, [], what); if (!/11|whole/.test(what)) assert.match(r.w.logs.join("\n"), /feedmarkets/, what); }));
});
test("a market that is launched while the records are refused, or while the node that lists them is behind, keeps its feed", async () => {
  for (const how of ["refused", "behind"] as const) { const w = world(), mine = w.records.list; w.records.list = [another()]; await w.uf.poll(); w.records.count = 2; if (how === "refused") w.records.refused = true; const from = w.clock.sec; for (const t of ticks(3_900)) { w.clock.sec = from + t; if (how === "behind" && t === 3_690) w.records.list = [...w.records.list, ...mine]; await w.uf.poll(); assert.deepEqual(w.uf.places().doc.served, [w.e.f], `${how}, ${t} s`); } }
});
test("each config of the launcher counts its own markets, also two configs of one exchange and that of a closed one: one that shows more than it counted does not stand for one that shows less, and all configs are asked", async () => {
  const k = () => Keypair.generate().publicKey, [a, b, c, dex, closed] = [k(), k(), k(), k(), k()], count = new Map([[a, 1], [b, 1], [c, 1]]), list: Buffer[] = []; let lists = 0;
  const made = (under: PublicKey) => { const d = Buffer.from(account("record").data), m = k(), r = k(); for (const [was, is] of [["launcherCfg", under], ["market", m], ["relay", r]] as const) { const i = d.indexOf(keyOfAccount(was).toBuffer()); assert.ok(i > 0); is.toBuffer().copy(d, i); } list.push(d); return { market: m.toBase58(), marketId: d.readBigUInt64LE(104), relay: r.toBase58() }; };
  const ours = new Ours({ core: "", launcher: LAUNCHER, controller: PROG, relay: RELAY, relayRoot: "", pushSet: "", exchanges: new Map([[dex.toBase58(), new Set([a.toBase58(), b.toBase58()])], [closed.toBase58(), new Set([c.toBase58()])]]) }, { list: async () => { lists++; return list.map((data) => ({ account: { data } })); }, accounts: async (keys) => keys.map((x) => { const n = [...count].find(([y]) => y.equals(x))?.[1]; if (n === undefined) return null; const data = Buffer.from(account("launcherCfg").data); data.writeBigUInt64LE(BigInt(n), 240); return { owner: LAUNCHER, data }; }) });
  const [m1, , m3] = [made(a), made(a), made(c)], late = { market: k().toBase58(), marketId: 1n }; await assert.rejects(ours.know([m1]), /1 records of the launcher were not shown/); assert.equal(ours.ready, false); assert.equal(ours.relayOf(m1, dex.toBase58()), m1.relay, "what was shown is known");
  const m2 = made(b); await ours.know([m2]); assert.equal(ours.ready, true); assert.equal(ours.relayOf(m2, dex.toBase58()), m2.relay); assert.equal(ours.relayOf(m3, closed.toBase58()), m3.relay); assert.equal(ours.relayOf(m3, dex.toBase58()), undefined); assert.equal(ours.launched(m3), m3.relay);
  const n = lists; await ours.know([late]); assert.equal(lists, n, "all are known"); count.set(b, 2); await assert.rejects(ours.know([late]), /not shown/); count.delete(b); await assert.rejects(ours.know([late]), /a config of the launcher was not shown/); await ours.know([m1, m2, m3]);
});
test("strangers cost one small read a check: with 5,000 relays of theirs on a feed of ours the records are listed once, and none of their markets is read", async () => {
  const w = world(); for (let i = 0; i < 5_000; i++) { const b = Buffer.from(w.relay); Keypair.generate().publicKey.toBuffer().copy(b, b.indexOf(keyOfAccount("market").toBuffer())); w.more.push({ pubkey: Keypair.generate().publicKey, account: { data: b } }); }
  const r = await restarted(600, () => {}, w); assert.deepEqual(r.gone, []); assert.equal(r.listed, 1); assert.ok(w.read.size <= 4, `${w.read.size} accounts were read`);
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
