/** A machine whose clock was fast is put right: the clock goes back. Nothing may wait for the old time to come again, and no time from before may date a price. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { Node } from "../price/nodes.ts";
import type { Rule } from "./decide.ts";
import * as P from "./prices.ts";
import { Away, makeSource, SOURCES } from "./sources.ts";
import { answer, ordersFiles } from "./testkit.ts";

const T = 1_800_000_000_000, RULE: Rule = { need: 3, maxSpreadBps: 100, maxAgeSec: 10 };
const env = (f: () => Response, clock: { t: number }) => ({ now: () => clock.t, sleep: (ms: number) => new Promise<void>((r) => { setTimeout(r, Math.min(ms, 50)); }), fetch: (async () => f()) as typeof fetch, log: () => {}, store: { get: () => undefined, set: () => {} } });

test("set back while a source is asked: the next question comes after the usual pause", async () => {
  const clock = { t: T }, slept: number[] = []; let done!: () => void; const once = new Promise<void>((r) => { done = r; });
  const p = new P.SolPrices({ now: () => clock.t, sleep: async (ms) => { slept.push(ms); done(); await new Promise<void>(() => {}); }, log: () => {} }, "SOL-USD", RULE, [{ maker: true, source: { id: "pyth", read: async () => { clock.t -= 600_000; return { px: 60, at: clock.t }; } } }]);
  p.start(); await once; p.stop(); assert.ok(slept[0]! <= SOURCES.pyth.everyMs, `${slept[0]}`);
});
test("set back: Jupiter's next block is taken", async () => {
  const clock = { t: T }; let block = 100; const s = makeSource(env(() => new Response(JSON.stringify(answer("jupiter", 60, T, block))), clock), { id: "jupiter" });
  await s.read().catch(() => {}); block = 101; clock.t += 400; await s.read(); clock.t -= 600_000; block = 102; assert.deepEqual(await s.read(), { px: 60, at: clock.t, block: 102 });
});
test("set back while Jupiter says nothing: its blocks are taken again after a while, not after the old time has come", async () => {
  const clock = { t: T }; let block = 100; const s = makeSource(env(() => new Response(JSON.stringify(answer("jupiter", 60, T, block))), clock), { id: "jupiter" });
  await s.read().catch(() => {}); block = 101; clock.t += 400; await s.read(); clock.t -= 600_000; block = 400; await s.read().catch(() => {}); clock.t += 60_000; assert.deepEqual(await s.read(), { px: 60, at: clock.t, block: 400 });
});
test("set back while a source is away: its word from before is dropped, not kept until its time comes", async () => {
  const clock = { t: T }; let away = false; const p = new P.SolPrices({ now: () => clock.t, sleep: async () => {}, log: () => {} }, "SOL-USD", RULE, [{ maker: true, source: { id: "pyth", read: async () => { if (away) throw new Away(503); return { px: 60, at: clock.t }; } } }]);
  await p.round(); assert.equal(p.voices().length, 1); away = true; clock.t -= 600_000; await p.round(); assert.equal(p.voices().length, 0);
});
test("set back: a node that was resting is not left alone for longer than the longest rest", async () => {
  const clock = { t: T }, n = new Node("n", env(() => new Response("", { status: 429 }), clock), { url: "https://n.example/" });
  await n.slot().catch(() => {}); assert.equal(n.may(), false); clock.t -= 600_000; assert.equal(n.may(), true); clock.t += 599_900; assert.equal(n.may(), true, "the old rest is gone");
});
test("set back by more than half a second is seen; a step forward or a small one is not", () => {
  const c = { t: T, p: 0 }, back = P.setBack(() => c.t, () => c.p), after = (passed: number, clock: number) => { c.p += passed; c.t += clock; return back(); };
  assert.equal(after(100, 100), 0); assert.equal(after(100, 60_000), 0, "forward"); assert.equal(after(100, -200), 0, "300 ms"); assert.equal(after(100, -600_000), 600_100); assert.equal(after(100, 100), 0, "told once"); assert.equal(after(100, -400), 0, "half a second"); assert.equal(after(100, -401), 501, "more than half a second");
});
test("set back: the robot's waiting goes on, and a price is as old as the machine's clock says", () => {
  const c = { t: T, p: 0 }, view = { mean: (_: string) => ({ px: 60, at: c.t - 2_000, low: 60, high: 60 }), last: () => undefined, sources: (_: string) => [], health: () => "{}" }, r = P.robotClock(view, () => c.t, () => c.p);
  assert.equal(r.now(), T); c.p += 1_000; c.t += 1_000 - 600_000; const now = r.now(); assert.ok(now >= T + 900, `${now - T}`); assert.equal(r.wall(), c.t);
  const age = r.now() - r.prices.mean("SOL-USD")!.at; assert.ok(Math.abs(age - 2_000) <= 1, `${age}`); assert.equal(r.prices.health(), "{}");
});
test("set back while the order feed runs: it ends and says why, so that it starts anew with no time from before", { timeout: 60_000 }, async () => {
  const f = ordersFiles({ settings: (s) => { s.cluster = "local"; s.genesisHash = "LocaLchain1111111111111111111111111111111111"; }, home: (h) => { h.rpc = [{ url: "http://127.0.0.1:1/" }, { url: "http://127.0.0.1:2/" }]; h.poolsNode = { url: "http://127.0.0.1:3/" }; h.port = 0; } });
  // the process's clock goes 60 s back when it is told to
  const clock = "data:text/javascript," + encodeURIComponent("const d = Date.now.bind(Date); let off = 0; Date.now = () => d() + off; process.on('SIGUSR2', () => { off = -60000; });");
  let log = ""; const p = spawn(process.execPath, ["--import", clock, "--import", "tsx/esm", "src/lean-sol-orders.ts", ...f.args], { env: { PATH: process.env.PATH ?? "" } }); for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => { log += d; });
  const ended = new Promise<number | null>((r) => p.on("close", r)); // (all that it wrote is here then)
  try {
    for (const end = Date.now() + 40_000; !/SETTINGS/.test(log); ) { assert.ok(Date.now() < end, log); await new Promise((r) => { setTimeout(r, 50); }); }
    await new Promise((r) => { setTimeout(r, 500); }); p.kill("SIGUSR2");
    assert.equal(await Promise.race([ended, new Promise((r) => { setTimeout(r, 8_000, "still running").unref(); })]), 1, log); assert.match(log, /the clock was set back/);
  } finally { p.kill("SIGKILL"); }
});
