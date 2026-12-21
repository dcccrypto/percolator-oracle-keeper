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
