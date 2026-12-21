import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair } from "@solana/web3.js";
import { watchMarketFiles, filesSignature } from "./reload.ts";
import { RelayCranker } from "./relay.ts";
import { RiskControllerKeeper } from "./rc.ts";
import { LeanLiquidator } from "./liquidation.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lean-reload-"));
const k = () => Keypair.generate().publicKey;

test("watchMarketFiles applies a changed file once, ignores an unchanged one, keeps the running set on a bad file", () => {
  const d = tmp(), f = path.join(d, "relay.json"); fs.writeFileSync(f, '{"a":1}');
  const lines: string[] = [], applied: unknown[] = [];
  const w = watchMarketFiles<{ a: number }>({ files: [f], intervalMs: 0, log: (l) => lines.push(l), initial: filesSignature([f]),
    load: () => JSON.parse(fs.readFileSync(f, "utf8")), apply: (c) => { applied.push(c); return `a=${c.a}`; } });
  assert.equal(w.poll(), false, "unchanged file: nothing applied");
  fs.writeFileSync(f, '{"a":2}');
  assert.equal(w.poll(), true); assert.deepEqual(applied, [{ a: 2 }]);
  assert.equal(w.poll(), false, "the same content is not applied twice");
  fs.writeFileSync(f, "{not json");
  assert.equal(w.poll(), false); assert.equal(applied.length, 1);
  assert.ok(lines.some((l) => /reload refused/.test(l)));
  assert.equal(w.poll(), false, "a refused file is not retried every poll");
  fs.writeFileSync(f, '{"a":3}');
  assert.equal(w.poll(), true); assert.deepEqual(applied.at(-1), { a: 3 });
  fs.rmSync(f); assert.equal(w.poll(), false); assert.ok(lines.some((l) => /unreadable/.test(l)));
});

test("RelayCranker.setMarkets keeps the state of staying markets and drops that of removed ones", () => {
  const mk = (n: string) => ({ name: n, symbol: n.toUpperCase(), relayProgram: k(), cfg: k(), market: k() });
  const a = mk("a"), b = mk("b"), c = mk("c");
  const r = new RelayCranker({ conn: {} as never, payer: Keypair.generate(), percolator: k(), markets: [a, b], priceSource: "external", live: false, log: () => {} });
  (r.alarms as Map<string, string>).set("b:stale", "x"); (r.alarms as Map<string, string>).set("a:stale", "y");
  const res = r.setMarkets([a, c]);
  assert.deepEqual(res, { added: ["c"], removed: ["b"] });
  assert.ok(r.alarms.has("a:stale"), "alarm of a staying market is kept");
  assert.ok(!r.alarms.has("b:stale"), "alarm of a removed market is dropped");
  assert.deepEqual(r.setMarkets([a, c]), { added: [], removed: [] });
});

test("RiskControllerKeeper.setMarkets and LeanLiquidator.setTargets report the difference", () => {
  const rc = new RiskControllerKeeper({ conn: {} as never, payer: Keypair.generate(), program: k(), markets: [{ name: "r1", cfg: k() }], live: false, log: () => {} });
  assert.deepEqual(rc.setMarkets([{ name: "r2", cfg: k() }]), { added: ["r2"], removed: ["r1"] });
  const t1 = { symbol: "s1", key: k() }, t2 = { symbol: "s2", key: k() };
  const l = new LeanLiquidator({ conn: {} as never, percolator: k(), dex: k(), targets: [t1], payer: Keypair.generate(), takeoverPortfolios: [], live: false, log: () => {} } as never);
  (l.staleAlarms as Map<string, string>).set("s1", "old");
  const res = l.setTargets([t2]);
  assert.deepEqual(res, { added: [t2.key.toBase58()], removed: [t1.key.toBase58()] });
  assert.ok(!l.staleAlarms.has("s1"));
});

test("a relay tick that straddles setMarkets works on the set it started with (no cfg/market mix-up)", async () => {
  const mk = (n: string) => ({ name: n, symbol: n.toUpperCase(), relayProgram: k(), cfg: k(), market: k() });
  const a = mk("a"), b = mk("b"), c = mk("c"), d = mk("d");
  let r!: RelayCranker; const asked: string[][] = [];
  const conn = { getMultipleAccountsInfoAndContext: async (keys: unknown[]) => { asked.push(keys.map(String)); r.setMarkets([c, d]); return { value: keys.map(() => null), context: { slot: 100 } }; }, getSlot: async () => 100 } as never;
  r = new RelayCranker({ conn, payer: Keypair.generate(), percolator: k(), markets: [a, b], priceSource: "mock", targetsFile: "/dev/null", feedKey: Keypair.generate(), live: false, log: () => {} } as never);
  const warns: string[] = []; (r as unknown as { log: (l: string) => void }).log = (l) => warns.push(l);
  const visited: string[] = [];
  (r as unknown as { tickMarket: (m: { name: string }) => Promise<void> }).tickMarket = async (m) => { visited.push(m.name); };
  await r.tick().catch(() => {});
  assert.deepEqual(visited.sort(), ["a", "b"], "every market of the starting set, none of the new one");
  assert.deepEqual(asked[0], [a.cfg, a.market, b.cfg, b.market].map(String), "the read was for the old set");
  assert.ok(!warns.some((w) => /is bound to market/.test(w)), "no cfg/market mix-up");
  assert.deepEqual(r.setMarkets([c, d]), { added: [], removed: [] }, "the new set is in place for the next tick");
});

// ---- review of c72200d (rv/REVIEW-keeper-556-c72200d.md)
test("F2: a tick that straddles setMarkets does not leave state of a removed market behind (relay)", async () => {
  const mk = (n: string) => ({ name: n, symbol: n.toUpperCase(), relayProgram: k(), cfg: k(), market: k() });
  const a = mk("a"), b = mk("b"); let r!: RelayCranker;
  const conn = { getMultipleAccountsInfoAndContext: async (keys: unknown[]) => { r.setMarkets([a]); return { value: keys.map(() => null), context: { slot: 100 } }; }, getSlot: async () => 100 } as never;
  r = new RelayCranker({ conn, payer: Keypair.generate(), percolator: k(), markets: [a, b], priceSource: "mock", targetsFile: "/dev/null", feedKey: Keypair.generate(), live: false, log: () => {} } as never);
  const x = r as unknown as { tickMarket: (m: { name: string }) => Promise<void>; alarm: (m: unknown, key: string, why: string | null) => void };
  x.tickMarket = async (m) => { if (m.name === "b") x.alarm(m, "status", "market status 2 (not ACTIVE)"); };
  await r.tick().catch(() => {});
  assert.ok(![...r.alarms.keys()].some((key) => key.startsWith("b:")), "no ghost alarm of the removed market");
});

test("F3: a liquidator discovery that straddles setTargets does not mark the new targets as discovered", async () => {
  const t1 = { symbol: "s1", key: k() }, t2 = { symbol: "s2", key: k() }; let l!: LeanLiquidator; let once = false;
  const conn = { getProgramAccounts: async () => { if (!once) { once = true; l.setTargets([t1, t2]); } return []; },
    getMultipleAccountsInfoAndContext: async (keys: unknown[]) => ({ value: keys.map(() => null), context: { slot: 1 } }) } as never;
  l = new LeanLiquidator({ conn, percolator: k(), dex: k(), targets: [t1], payer: Keypair.generate(), takeoverPortfolios: [], live: false, log: () => {}, now: () => 1_000_000 } as never);
  (l as unknown as { vault: object }).vault = {};
  await l.tick().catch(() => {});
  assert.equal((l as unknown as { lastDiscoverMs: number }).lastDiscoverMs, 0, "the next snapshot discovers again for the new target");
});

test("F6: a market whose cfg or market account changed under the same name is treated as removed + added", () => {
  const a = { name: "a", symbol: "A", relayProgram: k(), cfg: k(), market: k() };
  const r = new RelayCranker({ conn: {} as never, payer: Keypair.generate(), percolator: k(), markets: [a], priceSource: "external", live: false, log: () => {} });
  assert.deepEqual(r.setMarkets([{ ...a, cfg: k() }]), { added: ["a"], removed: ["a"] });
  const rc = new RiskControllerKeeper({ conn: {} as never, payer: Keypair.generate(), program: k(), markets: [{ name: "r", cfg: k() }], live: false, log: () => {} });
  assert.deepEqual(rc.setMarkets([{ name: "r", cfg: k() }]), { added: ["r"], removed: ["r"] });
});

test("F1: a new dex or Core with the same relay / rc programs is refused for in-place reload (restart needed)", async () => {
  const { reloadRefusal } = await import("./reload.ts");
  const P = k(), D = k(), R = k(), C = k(), cur = { percolator: P, dex: D, relay: { program: R }, rc: { program: C } };
  assert.equal(reloadRefusal(cur, { ...cur }), null);
  assert.match(reloadRefusal(cur, { ...cur, dex: k() })!, /dex changed/);
  assert.match(reloadRefusal(cur, { ...cur, percolator: k() })!, /Core program or the dex changed/);
  assert.match(reloadRefusal(cur, { ...cur, relay: { program: k() } })!, /program changed/);
  assert.match(reloadRefusal(cur, { ...cur, rc: null })!, /program changed/);
});

test("N1 (round 2): a tick that straddles a cfg change under the same name does not write the old binding back", async () => {
  const mk = (n: string) => ({ name: n, symbol: n.toUpperCase(), relayProgram: k(), cfg: k(), market: k() });
  const a = mk("a"), a2 = { ...a, cfg: k() }; let r!: RelayCranker;
  const conn = { getMultipleAccountsInfoAndContext: async (keys: unknown[]) => { r.setMarkets([a2]); return { value: keys.map(() => null), context: { slot: 100 } }; }, getSlot: async () => 100 } as never;
  r = new RelayCranker({ conn, payer: Keypair.generate(), percolator: k(), markets: [a], priceSource: "mock", targetsFile: "/dev/null", feedKey: Keypair.generate(), live: false, log: () => {} } as never);
  const x = r as unknown as { tickMarket: (m: { name: string }) => Promise<void>; cache: Map<string, unknown> };
  x.tickMarket = async (m) => { x.cache.set(m.name, { stale: "old binding" }); };
  await r.tick().catch(() => {});
  assert.equal(x.cache.has("a"), false, "the old cfg's cache entry is gone");
});
