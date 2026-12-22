import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FastPath, readAdmittedStrict } from "./fastpath.ts";
import { mergeFastEntries, relayEntry, type FastEntry } from "./discover.ts";
import { withDirLock } from "./runlock.ts";
import { loadLeanConfig } from "./config.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";
import { FakeChain, key, launcherCfgBytes, newIds } from "./fastpath-test-helpers.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fastpath-"));
const rd = <T>(d: string, f: string): T => JSON.parse(fs.readFileSync(path.join(d, f), "utf8"));
const served = (d: string): string[] => rd<{ markets: { market: string }[] }>(d, "relay.json").markets.map((m) => m.market);

function setup(o: { max?: number; dir?: string; chain?: FakeChain; relay?: boolean } = {}) {
  const ids = o.chain?.ids ?? newIds(), chain = o.chain ?? new FakeChain(ids), dir = o.dir ?? tmp(), logs: string[] = [];
  if (o.relay !== false && !fs.existsSync(path.join(dir, "relay.json"))) fs.writeFileSync(path.join(dir, "relay.json"), JSON.stringify({ program: ids.relayProgram.toBase58(), markets: [] }));
  const mk = (extra: { pendingTtlMs?: number; maxPending?: number; now?: () => number; rescanForMs?: number; rescanEveryMs?: number } = {}) => new FastPath({
    conn: chain, outDir: dir, log: (l) => logs.push(l), ...extra,
    stack: { percolator: ids.percolator, relayProgram: ids.relayProgram, dex: ids.dex, launcher: ids.launcher, cfgs: [ids.cfg, ids.cfg2], protocolOwner: ids.owner.toBase58(), max: o.max ?? 40 },
  });
  return { ids, chain, dir, logs, mk };
}

test("a launched + activated market is in relay.json after ONE tick (no full pass needed); admitted.json and fast.json record it", async () => {
  const s = setup(), fp = s.mk();
  const m = s.chain.launch({ verified: 2 });
  const r = await fp.tick();
  assert.deepEqual(r.admitted, [m.market.toBase58()]);
  assert.deepEqual(served(s.dir), [m.market.toBase58()]);
  assert.deepEqual(rd<string[]>(s.dir, "admitted.json"), [m.market.toBase58()]);
  const f = rd<{ markets: FastEntry[] }>(s.dir, "fast.json").markets;
  assert.equal(f.length, 1); assert.equal(f[0].market, m.market.toBase58());
  const e = rd<{ markets: { name: string; symbol: string; cfg: string; market: string }[] }>(s.dir, "relay.json").markets[0];
  assert.deepEqual(e, relayEntry(m.market, m.relay));
  assert.match(s.logs.join("\n"), /FASTPATH admitted .* slots after launch/);
});

test("a launch that is not activated yet waits in pending and is admitted by the tick after Activate (the count does not change again)", async () => {
  const s = setup(), fp = s.mk();
  const m = s.chain.launch({ verified: 0 });
  let r = await fp.tick();
  assert.deepEqual(r.admitted, []); assert.equal(r.pending, 1); assert.deepEqual(served(s.dir), []);
  s.chain.activate(m.record, 1);
  r = await fp.tick();
  assert.deepEqual(r.admitted, [m.market.toBase58()]); assert.equal(r.pending, 0);
});

test("only the stack's own launches are admitted: stranger guardian, non-mode-1 relay, other dex, wind-down market, other oracle class, non-canonical cfg, missing relay", async () => {
  const s = setup(), fp = s.mk(), other = key(); s.chain.set(other, s.ids.launcher, launcherCfgBytes(0n));
  s.chain.launch({ verified: 2, guardian: key() });          // relay guardian is not the protocol owner
  s.chain.launch({ verified: 2, mode: 0 });                  // mode-0 relay
  s.chain.launch({ verified: 2, dex: key() });               // market on another dex
  s.chain.launch({ verified: 2, status: 1 });                // already wound down
  s.chain.launch({ verified: 2, cfg: other });               // not a canonical cfg (record cfg is a stranger's)
  s.chain.launch({ verified: 2, withRelay: false });         // InitRelay has not happened
  const good = s.chain.launch({ verified: 2 });
  const r = await fp.tick();
  assert.deepEqual(r.admitted, [good.market.toBase58()]);
  // an unrelated record that names someone else's relay cfg
  const m2 = s.chain.launch({ verified: 2 }); const rec = s.chain.accts.get(m2.record.toBase58())!; key().toBuffer().copy(rec.data, 176);
  assert.deepEqual((await fp.tick()).admitted, [], "record.adapterCfg != the relay cfg: not served");
  assert.deepEqual(served(s.dir), [good.market.toBase58()]);
});

test("missed event: ten launches while the poller was down are all admitted by the first tick after it comes back (level, not edge)", async () => {
  const s = setup(); const ms = Array.from({ length: 10 }, () => s.chain.launch({ verified: 2 }));
  const fp = s.mk();   // started late: it never saw a single launch event
  const r = await fp.tick();
  assert.deepEqual(new Set(r.admitted), new Set(ms.map((m) => m.market.toBase58())));
  assert.deepEqual(served(s.dir), [...served(s.dir)].sort(), "market-key order, like the full pass");
});

test("restart WITH the state file: no rescan (1 read per idle tick); restart WITHOUT it: a rescan finds the market already served and adds nothing twice", async () => {
  const s = setup(); s.chain.launch({ verified: 2 }); await s.mk().tick();
  const before = served(s.dir);
  s.chain.calls.length = 0; const again = s.mk(); const r1 = await again.tick();
  assert.equal(r1.scanned, false); assert.equal(s.chain.reads(), 1, "idle tick = one getMultipleAccounts");
  fs.rmSync(path.join(s.dir, "fast-state.json"));
  const r2 = await s.mk().tick();
  assert.equal(r2.scanned, true); assert.deepEqual(r2.admitted, []); assert.deepEqual(served(s.dir), before);
  // a launch while the poller was down and the state file lost is still found
  const m = s.chain.launch({ verified: 2 }); fs.rmSync(path.join(s.dir, "fast-state.json"));
  assert.deepEqual((await s.mk().tick()).admitted, [m.market.toBase58()]);
});

test("RPC 429s: the tick throws, nothing is lost, the cursor has not moved, the retry admits the market", async () => {
  const s = setup(), fp = s.mk(); const m = s.chain.launch({ verified: 2 });
  s.chain.fail = { n: 2, status: 429 };
  await assert.rejects(() => fp.tick(), /429/); await assert.rejects(() => fp.tick(), /429/);
  assert.deepEqual(served(s.dir), []);
  assert.deepEqual((await fp.tick()).admitted, [m.market.toBase58()]);
  // a 429 on the middle call (the record scan) must not advance the cursor either
  const m2 = s.chain.launch({ verified: 2 }); s.chain.fail = { n: 1, method: "getProgramAccounts", status: 429 };
  await assert.rejects(() => fp.tick(), /429/);
  assert.deepEqual((await fp.tick()).admitted, [m2.market.toBase58()]);
});

test("a lagging node that shows fewer records than marketCount does not move the cursor: the scan repeats and admits once the record is visible", async () => {
  let t = 1_000; const s = setup(), fp = s.mk({ now: () => t, rescanEveryMs: 1_000 });
  const a = s.chain.launch({ verified: 2 }), b = s.chain.launch({ verified: 2 }); s.chain.hidden.add(b.record.toBase58());
  assert.deepEqual((await fp.tick()).admitted, [a.market.toBase58()]);
  t += 500; assert.equal((await fp.tick()).scanned, false, "rescan is paced");
  s.chain.hidden.delete(b.record.toBase58()); t += 1_000;
  assert.deepEqual((await fp.tick()).admitted, [b.market.toBase58()]);
  t += 5_000; s.chain.calls.length = 0; await fp.tick(); assert.equal(s.chain.reads(), 1, "back to one read per idle tick");
});

test("a count that never matches its records (closed records) stops rescanning after rescanForMs", async () => {
  let t = 0; const s = setup(), fp = s.mk({ now: () => t, rescanEveryMs: 1_000, rescanForMs: 10_000 });
  s.chain.launch({ verified: 2 }); s.chain.bump(); // count 2, one record
  await fp.tick(); assert.equal(s.chain.reads("getProgramAccounts"), 2, "first sight: one scan per canonical cfg");
  for (t = 1_000; t <= 12_000; t += 1_000) await fp.tick();
  const n = s.chain.reads("getProgramAccounts"); assert.ok(n >= 2 && n <= 13);
  assert.match(s.logs.join("\n"), /giving up until the next launch/);
  s.chain.calls.length = 0; t += 1_000; await fp.tick(); assert.deepEqual(s.chain.calls.map((c) => c.method), ["getMultipleAccounts"]);
});

test("at the served cap the fast path admits nothing, alarms once, and does not keep polling that market", async () => {
  const s = setup({ max: 2 }), fp = s.mk();
  const a = s.chain.launch({ verified: 2 }), b = s.chain.launch({ verified: 2 }), c = s.chain.launch({ verified: 2 });
  const r = await fp.tick();
  assert.equal(r.admitted.length, 2); assert.equal(r.skippedAtCap.length, 1);
  assert.equal(served(s.dir).length, 2);
  assert.equal(s.logs.filter((l) => /ALARM FASTPATH served set is at the cap 2/.test(l)).length, 1);
  s.chain.calls.length = 0; await fp.tick(); assert.equal(s.chain.reads(), 1, "the cut market is the full pass's: no per-tick polling");
  void a; void b; void c;
});

test("no relay.json yet (the full pass has not run): the fast path writes nothing and the market is left to the pass", async () => {
  const s = setup({ relay: false }), fp = s.mk(); s.chain.launch({ verified: 2 });
  const r = await fp.tick(); assert.deepEqual(r.admitted, []); assert.equal(fs.existsSync(path.join(s.dir, "relay.json")), false);
});

test("an un-activated launch is dropped to the full pass after pendingTtlMs; a stranger's spam is bounded by maxPending (newest first)", async () => {
  let t = 0; const s = setup(), fp = s.mk({ now: () => t, pendingTtlMs: 60_000, maxPending: 3 });
  for (let i = 0; i < 6; i++) s.chain.launch({ verified: 0 });
  s.chain.calls.length = 0; let r = await fp.tick();
  assert.equal(r.pending, 6);
  const recordReads = s.chain.calls.filter((c) => c.method === "getMultipleAccounts").length; assert.ok(recordReads <= 4, `bounded batch reads (${recordReads})`);
  t = 61_000; r = await fp.tick(); assert.equal(r.pending, 0); assert.match(s.logs.join("\n"), /not activated within/);
});

test("scale: an idle tick costs ONE read at 100 and at 1,000 served markets; one new launch costs a handful of reads, not O(markets)", async () => {
  for (const n of [100, 1000]) {
    const s = setup({ max: n + 50 }); const ms = Array.from({ length: n }, () => s.chain.launch({ verified: 2 }));
    fs.writeFileSync(path.join(s.dir, "relay.json"), JSON.stringify({ program: s.ids.relayProgram.toBase58(), markets: ms.map((m) => relayEntry(m.market, m.relay)).sort((a, b) => (a.market < b.market ? -1 : 1)) }));
    const fp = s.mk(); await fp.tick(); // first run: everything is already served, nothing new
    s.chain.calls.length = 0; await fp.tick(); assert.equal(s.chain.reads(), 1, `idle tick at ${n}`);
    const m = s.chain.launch({ verified: 2 }); s.chain.calls.length = 0;
    const r = await fp.tick(); assert.deepEqual(r.admitted, [m.market.toBase58()]);
    assert.ok(s.chain.reads() <= 7, `one launch at ${n} markets: ${s.chain.reads()} reads`);
    assert.equal(s.chain.reads("getProgramAccounts"), 1);
  }
});

test("mergeFastEntries: a fast entry the pass has not seen is kept while young; a pass that saw its market not Active drops it; old entries are the pass's call", () => {
  const A = relayEntry(key(), key()), F1 = relayEntry(key(), key()), F2 = relayEntry(key(), key()), F3 = relayEntry(key(), key());
  const fe = (e: typeof A, atMs: number): FastEntry => ({ ...e, atMs });
  const out = mergeFastEntries([A], [fe(F1, 1_000), fe(F2, 1_000), fe(F3, -2_000_000), fe(A, 1_000)], { nowMs: 5_000, keepMs: 900_000, excluded: new Set([F2.market]) });
  assert.deepEqual(out.map((e) => e.market).sort(), [A.market, F1.market].sort());
  assert.deepEqual(out.map((e) => e.market), [...out.map((e) => e.market)].sort(), "market-key order");
  // the cap: fast entries only fill the room the pass left, newest first
  const capped = mergeFastEntries([A], [fe(F1, 1_000), fe(F3, 2_000)], { nowMs: 5_000, keepMs: 900_000, excluded: new Set(), max: 2 });
  assert.deepEqual(capped.map((e) => e.market).sort(), [A.market, F3.market].sort(), "one slot of room: the newer fast entry wins");
  assert.deepEqual(mergeFastEntries([A], [fe(F1, 1_000)], { nowMs: 5_000, keepMs: 900_000, excluded: new Set(), max: 1 }).map((e) => e.market), [A.market], "pass already at the cap: no fast entry is added");
});

test("withDirLock: mutual exclusion across async sections, a stale lock is broken, a held lock times out", async () => {
  const d = path.join(tmp(), "x.lock"); let inside = 0, max = 0;
  await Promise.all(Array.from({ length: 6 }, () => withDirLock(d, async () => { inside++; max = Math.max(max, inside); await new Promise((r) => setTimeout(r, 10)); inside--; })));
  assert.equal(max, 1);
  fs.mkdirSync(d); fs.writeFileSync(path.join(d, "pid"), "999999"); fs.utimesSync(d, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.equal(await withDirLock(d, () => "ok", { staleMs: 1_000 }), "ok");
  fs.mkdirSync(d); fs.writeFileSync(path.join(d, "pid"), String(process.pid));
  await assert.rejects(() => withDirLock(d, () => 1, { waitMs: 100, staleMs: 60_000 }), /is held/);
  fs.rmSync(d, { recursive: true });
});

test("F1: a record that gPA lists but getMultipleAccounts cannot read yet does NOT move the cursor: the scan repeats and the market is admitted once it is readable", async () => {
  let t = 1_000; const s = setup(), fp = s.mk({ now: () => t, rescanEveryMs: 1_000 });
  const m = s.chain.launch({ verified: 2 }); s.chain.hiddenRead.add(m.record.toBase58());
  for (let i = 0; i < 4; i++) { t += 1_000; assert.deepEqual((await fp.tick()).admitted, []); }
  assert.deepEqual(served(s.dir), []);
  s.chain.hiddenRead.delete(m.record.toBase58()); t += 1_000;
  assert.deepEqual((await fp.tick()).admitted, [m.market.toBase58()], "the unread record was retried, not forgotten");
  t += 5_000; s.chain.calls.length = 0; await fp.tick(); assert.equal(s.chain.reads(), 1, "and the cursor then moved: back to one read per idle tick");
});

test("F3: an unreadable admitted.json is never treated as empty: the fast path refuses (tick throws), relay.json and admitted.json are left as they were", async () => {
  const s = setup(), fp = s.mk(); const m = s.chain.launch({ verified: 2 });
  for (const bad of ["{not json", JSON.stringify({ a: 1 }), JSON.stringify([1, 2])]) {
    fs.writeFileSync(path.join(s.dir, "admitted.json"), bad);
    await assert.rejects(() => s.mk().tick(), /admitted\.json/);
    assert.equal(fs.readFileSync(path.join(s.dir, "admitted.json"), "utf8"), bad); assert.deepEqual(served(s.dir), []);
  }
  assert.throws(() => readAdmittedStrict(s.dir), /not a list/);
  fs.rmSync(path.join(s.dir, "admitted.json"));
  assert.deepEqual((await fp.tick()).admitted, [m.market.toBase58()]);
});

test("F8: under un-activated spam the newest LAUNCH is evaluated first (maxPending bounds the work, discovery order does not decide)", async () => {
  const s = setup(), fp = s.mk({ maxPending: 3 });
  for (let i = 0; i < 6; i++) { s.chain.slot += 10; s.chain.launch({ verified: 0 }); }
  s.chain.slot += 10; const real = s.chain.launch({ verified: 2 });   // the real launch is the newest, found in the same scan as the spam
  assert.deepEqual((await fp.tick()).admitted, [real.market.toBase58()]);
});

test("F6: many waiters over one stale lock never hold it together", async () => {
  for (let round = 0; round < 5; round++) {
    const d = path.join(tmp(), "x.lock"); fs.mkdirSync(d); fs.writeFileSync(path.join(d, "pid"), "999999"); const old = new Date(Date.now() - 120_000); fs.utimesSync(d, old, old);
    let inside = 0, max = 0, done = 0;
    await Promise.all(Array.from({ length: 12 }, () => withDirLock(d, async () => { inside++; max = Math.max(max, inside); await new Promise((r) => setTimeout(r, 5)); inside--; done++; }, { staleMs: 1_000 })));
    assert.equal(max, 1, `round ${round}`); assert.equal(done, 12);
  }
});

test("a launcher cfg that does not parse is logged (ALARM) instead of silently never watched; fast.json entries of the wrong shape are ignored by the merge", async () => {
  const s = setup(), fp = s.mk(); s.chain.accts.get(s.ids.cfg2.toBase58())!.data = Buffer.alloc(10);
  s.chain.launch({ verified: 2 }); await fp.tick();
  assert.match(s.logs.join("\n"), /ALARM FASTPATH launcher cfg .* does not parse/);
  const A = relayEntry(key(), key());
  const out = mergeFastEntries([A], [{ ...relayEntry(key(), key()), atMs: NaN } as FastEntry, { market: 5 } as never, null as never], { nowMs: 5_000, keepMs: 900_000, excluded: new Set() });
  assert.deepEqual(out.map((e) => e.market), [A.market]);
});

test("B1: the first fast admission into an EMPTY stack fills manifest.json's markets, and the real keeper config then loads (it refuses a manifest with no market)", async () => {
  const s = setup(), fp = s.mk();
  // what a pass that served nothing leaves behind (scripts/lean-discover.ts): relay.json empty, manifest.json with `markets: {}`
  const manifest0 = { cluster: "devnet", genesisHash: GENESIS_HASH.devnet, percolator: s.ids.percolator.toBase58(), dex: s.ids.dex.toBase58(), markets: {} };
  fs.writeFileSync(path.join(s.dir, "manifest.json"), JSON.stringify(manifest0));
  const env = { LEAN_ROLE: "relay", LEAN_RELAY_FILE: path.join(s.dir, "relay.json"), LEAN_CLUSTER: "devnet", LEAN_PRICE_SOURCE: "pyth" };
  const m = s.chain.launch({ verified: 2 }); await fp.tick();
  const man = rd<{ markets: Record<string, { market: string }> }>(s.dir, "manifest.json");
  assert.deepEqual(Object.values(man.markets).map((x) => x.market), [m.market.toBase58()]);
  // lean-keeper.ts (line 44) merges the relay file into the manifest before loadLeanConfig
  const withRelay = (mm: object) => ({ ...mm, feedRelay: JSON.parse(fs.readFileSync(path.join(s.dir, "relay.json"), "utf8")) });
  assert.doesNotThrow(() => loadLeanConfig(withRelay(man), env), "the keeper can start on the files the fast path left");
  assert.throws(() => loadLeanConfig(withRelay(manifest0), env), /manifest has no market/, "and could not on the empty manifest");
  // a manifest that already names a market is the pass's to rewrite
  const m2 = s.chain.launch({ verified: 2 }); await fp.tick();
  assert.deepEqual(Object.values(rd<{ markets: Record<string, { market: string }> }>(s.dir, "manifest.json").markets).map((x) => x.market), [m.market.toBase58()]);
  assert.equal(served(s.dir).length, 2); void m2;
});

test("B2: a stale lock directory that has no pid file (its holder died before writing it) is broken by age, promptly", async () => {
  const d = path.join(tmp(), "x.lock"); fs.mkdirSync(d); const old = new Date(Date.now() - 60_000); fs.utimesSync(d, old, old);
  const t0 = Date.now(); assert.equal(await withDirLock(d, () => "ok", { staleMs: 5_000, waitMs: 5_000 }), "ok"); assert.ok(Date.now() - t0 < 1_000, `took ${Date.now() - t0} ms`);
});

test("B3: SEVERAL PROCESSES over one stale lock never hold it together (real concurrency, not one event loop)", async () => {
  const { spawn } = await import("node:child_process");
  for (let round = 0; round < 3; round++) {
    const base = tmp(), d = path.join(base, "x.lock"), flag = path.join(base, "inside"); fs.mkdirSync(d); fs.writeFileSync(path.join(d, "pid"), "999999"); const old = new Date(Date.now() - 120_000); fs.utimesSync(d, old, old);
    // every child busy-waits on ONE shared go-time (after its imports are loaded), so all six reach the stale lock in the same few ms; without
    // the barrier the first tsx process breaks the lock before the others have even started and the race is never exercised
    const go = Date.now() + 3_000;
    const code = `import { withDirLock } from ${JSON.stringify(path.join(path.dirname(new URL(import.meta.url).pathname), "runlock.ts"))}; import * as fs from "node:fs";
      while (Date.now() < ${go}) { /* barrier */ }
      let bad = 0; for (let i = 0; i < 15; i++) await withDirLock(${JSON.stringify(d)}, () => { if (fs.existsSync(${JSON.stringify(flag)})) bad++; fs.writeFileSync(${JSON.stringify(flag)}, "1"); const e = Date.now() + 3; while (Date.now() < e) { /* hold */ } fs.rmSync(${JSON.stringify(flag)}); }, { staleMs: 1000 });
      process.exit(bad ? 3 : 0);`;
    const codes = await Promise.all(Array.from({ length: 6 }, () => new Promise<number | null>((res) => { const c = spawn(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", code], { stdio: "ignore", cwd: path.join(path.dirname(new URL(import.meta.url).pathname), "../..") }); c.on("exit", (x) => res(x)); })));
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], `round ${round}`);
  }
});
