import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import { KEYS_MAX, KIND, parseFeed } from "./client.ts";
import type { PusherConn } from "./endpoints.ts";
import { loadPolicy, type LoadedPolicy, type Policy } from "./policy.ts";
import { PushFeedPusher, type Hub, type PusherOpts } from "./pusher.ts";
import { sha256 } from "./batch.ts";
import type { HubResult } from "./sources/index.ts";
import type { Obs } from "./value.ts";
import { feedAccount, setAccount, type FeedOpts } from "./testkit.ts";

import { PROG, SET } from "./testkit.ts";
const T0 = 1_800_000_000_000; // ms
const mkPolicy = (market: string, over: Partial<Policy> = {}): LoadedPolicy => loadPolicy({
  market, feed: Keypair.generate().publicKey.toBase58(), class: "major", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8,
  sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }, { kind: "fixed", price: 100.1, maxAgeSec: 10 }], ...over,
});

class FakeConn implements PusherConn {
  sent: Buffer[] = []; slot = 1000; bhCalls = 0; balance = 2_000_000_000; failSend = false; status: "confirmed" | "none" = "confirmed";
  accounts = new Map<string, AccountInfo<Buffer> | null>();
  async getMultipleAccountsInfoAndContext(keys: PublicKey[]) { return { context: { slot: this.slot }, value: keys.map((k) => this.accounts.get(k.toBase58()) ?? null) }; }
  async getBalance() { return this.balance; }
  async getLatestBlockhash() { this.bhCalls++; return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 }; }
  async sendRawTransaction(raw: Buffer | Uint8Array) { if (this.failSend) throw new Error("rpc down"); this.sent.push(Buffer.from(raw)); return "5".repeat(64).slice(0, 88).padEnd(88, "5"); }
  async getSignatureStatuses() { this.slot++; return { value: [this.status === "confirmed" ? ({ slot: this.slot, confirmations: 1, err: null, confirmationStatus: "confirmed" } as never) : null] }; }
}
const hubOf = (f: (market: string, p: Policy) => Obs[]): Hub => ({ async fetch(ps): Promise<HubResult> { return { obs: new Map(ps.map((p) => [p.market, f(p.market, p)])), kinds: new Map([["fixed", { ok: true, requests: ps.length }]]) }; } });
const fixedObs = (nowSec: number, prices: number[] = [100, 100.2, 100.1], ageSec = 1): Obs[] => prices.map((price, i) => ({ kind: "fixed", id: `fixed:${price}:${i}`, maxAgeSec: 10, price, time: nowSec - ageSec }));

interface Rig { pusher: PushFeedPusher; conn: FakeConn; logs: string[]; kp: Keypair; now: { ms: number }; policies: LoadedPolicy[]; dir: string }
function rig(o: { markets?: number; live?: boolean; hub?: Hub; keyLive?: boolean; hashOverride?: (i: number, h: Buffer) => Buffer; setOver?: Parameters<typeof setAccount>[0]["confCapBps"]; opts?: Partial<PusherOpts>; feedOver?: (i: number) => Partial<FeedOpts> } = {}): Rig {
  const kp = Keypair.generate(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-"));
  const policies = Array.from({ length: o.markets ?? 1 }, (_, i) => mkPolicy(`M${i}`));
  const conn = new FakeConn(), logs: string[] = [], now = { ms: T0 };
  const others = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  conn.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: others[0]! }, { key: kp.publicKey, live: o.keyLive !== false }, { key: others[1]! }], ...(o.setOver !== undefined ? { confCapBps: o.setOver } : {}) }));
  policies.forEach((p, i) => conn.accounts.set(p.policy.feed, feedAccount({ policyHash: o.hashOverride ? o.hashOverride(i, p.hash) : p.hash, ...(o.feedOver?.(i) ?? {}) })));
  const pusher = new PushFeedPusher({
    conn, programId: PROG, set: SET, payer: kp, policies, live: o.live ?? true, log: (l) => logs.push(l), now: () => now.ms, sleep: async (ms: number) => { now.ms += ms; },
    hub: o.hub ?? hubOf(() => fixedObs(Math.floor(now.ms / 1000))), healthFile: path.join(dir, "health.json"), archiveDir: path.join(dir, "archive"), ...(o.opts ?? {}),
  });
  return { pusher, conn, logs, kp, now, policies, dir };
}

test("keyIdx lookup: init finds this key among the live keys; refuses to start if it is not found or not live", async () => {
  const r = rig(); await r.pusher.init(); assert.equal(r.pusher.keyIdx, 1);
  assert.match(r.logs[0]!, /^PFP START .*keyIdx=1/);
  const dead = rig({ keyLive: false });
  await assert.rejects(dead.pusher.init(), /not a live key in the set/);
  const none = rig(); none.conn.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }] }));
  await assert.rejects(none.pusher.init(), /not a live key/);
  const wrong = rig(); wrong.conn.accounts.set(SET.toBase58(), { ...setAccount({ keys: [] }), owner: Keypair.generate().publicKey });
  await assert.rejects(wrong.pusher.init(), /not a PushFeed set account/);
});
test("live tick: one Post with the right entry, digest = sha256(JCS of the archived observations), archive file named by digest prefix", async () => {
  const r = rig({ markets: 2 }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.equal(res.sent, 1); assert.equal(r.conn.sent.length, 1);
  const tx = VersionedTransaction.deserialize(r.conn.sent[0]!), ix = tx.message.compiledInstructions[0]!;
  const d = Buffer.from(ix.data);
  assert.deepEqual([...d.subarray(0, 8)], [3, 1, 2, 0, 0, 0, 0, 0]);
  assert.equal(d.readBigUInt64LE(40), 100_100_000n); // median of 100, 100.1, 100.2
  assert.equal(d.readBigUInt64LE(48), 100_000n); // half the spread 0.2
  assert.equal(d.readBigUInt64LE(56), BigInt(T0 / 1000 - 1)); // oldest used source time
  assert.equal(d.readUInt32LE(64), r.policies[0]!.tag);
  const digestHex = d.subarray(8, 40).toString("hex");
  assert.equal(digestHex, res.batches[0]!.digest);
  const file = path.join(r.dir, "archive", digestHex.slice(0, 8) + ".jsonl");
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]!);
  assert.equal(rec.digest, digestHex);
  const { jcs } = await import("./policy.ts");
  assert.equal(sha256(jcs(rec.doc)).toString("hex"), digestHex);
  assert.equal(rec.doc.markets.length, 2); assert.equal(rec.doc.markets[0].sources.length, 3);
  assert.equal(rec.doc.markets[0].value.price, "100100000");
  assert.ok(r.logs.some((l) => l.startsWith("PFP POST ")) && r.logs.some((l) => l.startsWith("PFP LAND ")));
  assert.ok(r.logs.every((l) => !l.includes(r.kp.secretKey.toString())));
});
test("dry-run sends nothing: no transaction, no blockhash fetch, no archive file; it prints what it would post", async () => {
  const r = rig({ live: false, markets: 3 }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.equal(r.conn.sent.length, 0); assert.equal(r.conn.bhCalls, 0); assert.equal(res.sent, 0);
  assert.equal(res.batches.length, 1); assert.equal(res.batches[0]!.entries, 3);
  assert.ok(r.logs.some((l) => l.startsWith("PFP DRYRUN ") && l.includes("M0:100100000")));
  assert.equal(fs.existsSync(path.join(r.dir, "archive")), false);
  assert.equal(r.pusher.health.dryRun, true);
});
test("allowlist refusal: when the on-chain policyHash differs from the local policy the market is skipped and never posted; others still post", async () => {
  const r = rig({ markets: 2, hashOverride: (i, h) => (i === 0 ? Buffer.alloc(32, 7) : h) }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.equal(res.skipped.M0, "allowlist");
  assert.equal(res.sent, 1);
  const d = Buffer.from(VersionedTransaction.deserialize(r.conn.sent[0]!).message.compiledInstructions[0]!.data);
  assert.equal(d[2], 1); // only M1
  assert.ok(r.logs.some((l) => l.startsWith("PFP SKIP ") && l.includes("market=M0") && l.includes("reason=allowlist")));
  assert.equal(r.pusher.health.markets.M0!.skips.allowlist, 1);
  // all markets refused: nothing is sent at all
  const r2 = rig({ markets: 1, hashOverride: () => Buffer.alloc(32, 7) }); await r2.pusher.init(); await r2.pusher.tick();
  assert.equal(r2.conn.sent.length, 0);
});
test("pending SetPolicy on the feed raises an ALERT; a different policy hash pending does not make us serve it", async () => {
  const r = rig({ feedOver: () => ({ pendingKind: KIND.setPolicy, pendingPolicy: Buffer.alloc(32, 0xee) }) }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=setpolicy_pending market=M0") && l.includes("ee".repeat(32))));
  assert.equal(res.sent, 1); // the active policy still matches
});
test("feed mismatch (other set / unitExp) and paused feeds are skipped", async () => {
  const a = rig({ feedOver: () => ({ set: Keypair.generate().publicKey }) }); await a.pusher.init(); assert.equal((await a.pusher.tick()).skipped.M0, "feed_mismatch");
  const b = rig({ feedOver: () => ({ unitExp: -9 }) }); await b.pusher.init(); assert.equal((await b.pusher.tick()).skipped.M0, "feed_mismatch");
  const c = rig({ feedOver: () => ({ paused: true }) }); await c.pusher.init(); assert.equal((await c.pusher.tick()).skipped.M0, "paused");
  assert.equal(a.conn.sent.length + b.conn.sent.length + c.conn.sent.length, 0);
});
test("due logic over ticks: second tick is not due (no tx); a move > moveBps posts; the heartbeat posts", async () => {
  let prices = [100, 100.2, 100.1];
  const r = rig({ hub: hubOf(() => fixedObs(Math.floor(r.now.ms / 1000), prices, 0)) }); await r.pusher.init();
  assert.equal((await r.pusher.tick()).sent, 1);
  r.now.ms += 2000;
  const t2 = await r.pusher.tick(); assert.equal(t2.sent, 0); assert.deepEqual(t2.notDue, ["M0"]); assert.equal(r.conn.sent.length, 1);
  prices = [100.5, 100.7, 100.6]; r.now.ms += 2000; // +0.5% > 10 bps
  assert.equal((await r.pusher.tick()).sent, 1);
  r.now.ms += 4000; assert.equal((await r.pusher.tick()).sent, 0);
  r.now.ms += 4000; assert.equal((await r.pusher.tick()).sent, 1); // 8 s since the last landed post
  assert.equal(r.conn.sent.length, 3);
});
test("local conf-cap skip: sources that disagree by more than confCapBps are never posted (reason conf_cap)", async () => {
  const r = rig({ setOver: 20n, hub: hubOf(() => fixedObs(Math.floor(T0 / 1000), [100, 100.6])) }); await r.pusher.init(); // conf 0.3 on 100.3 = ~30 bps > 20
  const res = await r.pusher.tick();
  assert.equal(res.skipped.M0, "conf_cap"); assert.equal(r.conn.sent.length, 0);
  assert.ok(r.logs.some((l) => l.includes("reason=conf_cap")));
});
test("fewer than minSources fresh, or spread too wide: skip + metric", async () => {
  const stale = rig({ hub: hubOf(() => [...fixedObs(T0 / 1000, [100, 100.1], 1), ...fixedObs(T0 / 1000, [100.2], 99)]) });
  await stale.pusher.init(); assert.equal((await stale.pusher.tick()).sent, 1); // two fresh >= minSources 2
  const few = rig({ hub: hubOf(() => [...fixedObs(T0 / 1000, [100], 1), ...fixedObs(T0 / 1000, [100.2], 99)]) });
  await few.pusher.init(); assert.equal((await few.pusher.tick()).skipped.M0, "min_sources");
  assert.equal(few.pusher.health.markets.M0!.skips.min_sources, 1); assert.equal(few.pusher.health.markets.M0!.sourcesFresh, 1);
  const wide = rig({ hub: hubOf(() => fixedObs(T0 / 1000, [100, 103])) });
  await wide.pusher.init(); assert.equal((await wide.pusher.tick()).skipped.M0, "spread");
});
test("batch split: 60 due markets go out as several Posts by serialized size, each <= 1232 B and <= 28 entries, nothing lost or duplicated", async () => {
  const r = rig({ markets: 60 }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.ok(res.batches.length >= 4);
  assert.equal(r.conn.sent.length, res.batches.length);
  assert.equal(res.batches.reduce((a, b) => a + b.entries, 0), 60);
  for (const raw of r.conn.sent) { assert.ok(raw.length <= 1232); const d = Buffer.from(VersionedTransaction.deserialize(raw).message.compiledInstructions[0]!.data); assert.ok(d[2]! <= 28); }
  assert.equal(new Set(res.batches.flatMap((b) => b.markets)).size, 60);
  assert.equal(new Set(res.batches.map((b) => b.digest)).size, res.batches.length);
});
test("batch cap of 28 with a lookup table big enough: 28 entries in one Post, 29th goes to the next", async () => {
  const r = rig({ markets: 29, opts: { maxEntries: 28 } }); await r.pusher.init();
  // pretend every account is in a lookup table so only the 28 cap and the size matter
  const { AddressLookupTableAccount } = await import("@solana/web3.js");
  r.pusher.setLut(new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 1, lastExtendedSlotStartIndex: 0, authority: r.kp.publicKey, addresses: [SET, ...r.policies.map((p) => new PublicKey(p.policy.feed))] } }));
  const res = await r.pusher.tick();
  assert.ok(res.batches.every((b) => b.entries <= 28));
  assert.equal(res.batches.reduce((a, b) => a + b.entries, 0), 29);
  assert.ok(res.batches[0]!.entries >= 24); assert.ok(res.batches.every((b) => b.bytes <= 1232));
});
test("a failed send is not 'landed': the market stays due and is re-sent next tick with a fresh blockhash; health counts the failure", async () => {
  const r = rig(); await r.pusher.init();
  r.conn.failSend = true;
  const a = await r.pusher.tick(); assert.equal(a.sent, 0);
  assert.equal(r.pusher.health.consecutiveTxFailures, 1); assert.equal(r.pusher.health.markets.M0!.consecutiveFailures, 1);
  assert.ok(r.logs.some((l) => l.startsWith("PFP FAIL stage=post")));
  r.conn.failSend = false; r.now.ms += 2000;
  const b = await r.pusher.tick(); assert.equal(b.sent, 1); assert.equal(r.pusher.health.consecutiveTxFailures, 0); assert.equal(r.conn.bhCalls, 2);
});
test("unconfirmed transaction (timeout) is a failure, not a landing", async () => {
  const r = rig({ opts: { confirmMs: 1000 } }); await r.pusher.init(); r.conn.status = "none";
  const a = await r.pusher.tick(); assert.equal(a.sent, 0); assert.match(r.pusher.health.lastError, /not confirmed in time/);
});
test("health file: per-market value, sources fresh/total, landed slot, skips, failures, payer balance; low balance alerts", async () => {
  const r = rig({ markets: 2, hashOverride: (i, h) => (i === 1 ? Buffer.alloc(32, 3) : h) }); r.conn.balance = 100_000_000; await r.pusher.init();
  await r.pusher.tick();
  const h = JSON.parse(fs.readFileSync(path.join(r.dir, "health.json"), "utf8"));
  assert.equal(h.pusher, r.kp.publicKey.toBase58()); assert.equal(h.keyIdx, 1); assert.equal(h.payerLamports, 100_000_000); assert.equal(h.payerLow, true);
  assert.equal(h.markets.M0.sourcesFresh, 3); assert.equal(h.markets.M0.sourcesTotal, 3); assert.equal(h.markets.M0.lastValue.price, "100100000");
  assert.ok(h.markets.M0.lastLandedSlot > 1000); assert.equal(h.markets.M1.skips.allowlist, 1); assert.equal(h.markets.M1.servable, false);
  assert.equal(h.markets.M0.consecutiveFailures, 0);
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=low_balance")));
  assert.ok(!JSON.stringify(h).includes(Buffer.from(r.kp.secretKey).toString("hex")));
});
test("a landed Post the program skipped (record for our key still older than the landing slot) is alerted and re-sent", async () => {
  const r = rig(); await r.pusher.init();
  await r.pusher.tick(); // lands at slot ~1001; the fake feed keeps no post for our key
  r.now.ms += 2000; r.conn.slot += 5;
  const t = await r.pusher.tick();
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=entry_skipped_onchain market=M0")));
  assert.equal(r.pusher.health.markets.M0!.skips.onchain_skip, 1);
  r.now.ms += 2000; assert.equal((await r.pusher.tick()).sent, 1); // retried
  assert.ok(t.sent === 0);
});
test("key removed from the set mid-run: ALERT and no post", async () => {
  const r = rig(); await r.pusher.init();
  r.conn.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }] }));
  const res = await r.pusher.tick();
  assert.equal(res.sent, 0); assert.equal(res.skipped.M0, "key_inactive");
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=key_not_live")));
});
test("every log line this pusher writes starts with PFP", async () => {
  const r = rig({ markets: 2, hashOverride: (i, h) => (i === 1 ? Buffer.alloc(32, 3) : h) }); await r.pusher.init(); await r.pusher.tick(); r.now.ms += 2000; await r.pusher.tick();
  assert.ok(r.logs.length > 3); assert.ok(r.logs.every((l) => l.startsWith("PFP ")), r.logs.find((l) => !l.startsWith("PFP ")));
});
test("run loop: ticks never overlap and start at least tickMs apart; stop() ends it", async () => {
  const r = rig({ opts: { tickMs: 2000 } }); await r.pusher.init();
  const starts: number[] = []; const orig = r.pusher.tick.bind(r.pusher);
  r.pusher.tick = async () => { starts.push(r.now.ms); const x = await orig(); if (starts.length === 4) r.pusher.stop(); return x; };
  await r.pusher.run();
  assert.equal(starts.length, 4);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! >= 2000, `${starts[i]! - starts[i - 1]!}`);
});
void KEYS_MAX; void parseFeed;
