/** nodes.ts: whom it asks, when, and what counts */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connection } from "@solana/web3.js";
import { nodesFrom } from "./main.js";
import { Meter, Nodes, forCloses, helperMeter, type Clock } from "./nodes.js";

/** time passes only here */
class Time implements Clock {
  t = 0; private l: { at: number; f: () => void }[] = []; now = () => this.t; sleep = (ms: number) => new Promise<void>((f) => { this.l.push({ at: this.t + ms, f }); });
  async to(t: number): Promise<void> { const still = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); }; await still(); for (;;) { const x = this.l.filter((y) => y.at <= t).sort((a, b) => a.at - b.at)[0]; if (!x) break; this.l.splice(this.l.indexOf(x), 1); this.t = x.at; x.f(); await still(); } this.t = t; await still(); }
}
const set = (n: number) => { const clock = new Time(), nodes = new Nodes(Array.from({ length: n }, (_, i) => i as unknown as Connection), clock), asked: [number, number][] = [], ask = (how: (node: number, nth: number) => unknown, o: Parameters<Nodes["ask"]>[2]) => { const r: { is?: unknown; no?: string; at?: number } = {}; void nodes.ask("m", async (c) => { asked.push([c as unknown as number, clock.t]); return how(c as unknown as number, asked.length); }, o as any).then((x) => { r.is = x; r.at = clock.t; }, (e) => { r.no = String((e as Error).message); r.at = clock.t; }); return r; }; return { clock, nodes, asked, ask }; };
const no = () => { throw new Error("429"); }, silent = () => new Promise(() => undefined);

test("where any node will do, the one after a node that refuses is asked at once; our own is asked first again next time", async () => {
  const { clock, nodes, asked, ask } = set(3), r = ask((n) => (n === 0 ? no() : `from ${n}`), { ms: 4_000, skip: 0 }); await clock.to(0); assert.deepEqual(r, { is: "from 1", at: 0 }); assert.deepEqual(asked, [[0, 0], [1, 0]]); assert.equal(nodes.asked, 2); assert.deepEqual(nodes.calls, { m: 2 });
  asked.length = 0; const skip = ask((n) => n, { ms: 4_000, skip: 1 }); await clock.to(1); assert.equal(skip.is, 1); await clock.to(10_000); assert.equal(asked.length, 1, "nothing goes on afterwards"); assert.throws(() => new Nodes([], clock));
});
test("all refuse: round again after 250 ms, 500 ms, then every second, and the last error when the time is up", async () => {
  const { clock, asked, ask } = set(2), r = ask(no, { ms: 4_000, skip: 0 }); await clock.to(3_999); assert.equal(r.at, undefined); await clock.to(4_000); assert.equal(r.no, "429"); assert.deepEqual(asked.map(([, t]) => t), [0, 0, 250, 250, 750, 750, 1_750, 1_750, 2_750, 2_750, 3_750, 3_750]); assert.deepEqual(asked.slice(0, 4).map(([n]) => n), [0, 1, 0, 1]);
});
test("a silent node: the next one after 1.2 s, and whoever answers first counts", async () => {
  const a = set(2), r = a.ask((n) => (n === 0 ? silent() : "b"), { ms: 4_000, skip: 0 }); await a.clock.to(1_199); assert.equal(a.asked.length, 1); await a.clock.to(1_200); assert.deepEqual(r, { is: "b", at: 1_200 });
  const b = set(2), late = b.ask((n) => b.clock.sleep(n === 0 ? 1_500 : 1_000).then(() => n), { ms: 4_000, skip: 0 }); await b.clock.to(4_000); assert.deepEqual(late, { is: 0, at: 1_500 }, "his answer still came first"); assert.equal(b.asked.length, 2, "one step for each question, not two");
  const c = set(1), none = c.ask(silent, { ms: 2_000 }); await c.clock.to(2_000); assert.match(none.no!, /no answer within 2000 ms/);
});
test("an answer that is not good: the next one is asked; the best that there was when the time is up", async () => {
  const a = set(2), r = a.ask((n) => n, { ms: 4_000, skip: 0, good: (x) => x === 1 }); await a.clock.to(0); assert.equal(r.is, 1); const b = set(2), s = b.ask((n) => (n === 0 ? "half" : no()), { ms: 1_000, skip: 0, good: () => false }); await b.clock.to(999); assert.equal(s.at, undefined); await b.clock.to(1_000); assert.equal(s.is, "half");
});
test("an answer that comes after another node's answer changes nothing: nobody more is asked", async () => {
  const a = set(2), r = a.ask((n) => a.clock.sleep(n === 0 ? 1_500 : 0).then(() => n), { ms: 4_000, skip: 0 }); await a.clock.to(5_000); assert.equal(r.is, 1); assert.equal(a.asked.length, 2);
  const b = set(1), s = b.ask(() => b.clock.sleep(1_300).then(() => "late"), { ms: 4_000 }); await b.clock.to(5_000); assert.equal(s.is, "late"); assert.equal(b.asked.length, 1, "the pause that was running ends without a request");
});
test("what is so is only asked of our own node, again after 250 ms, whatever the others would say", async () => {
  const a = set(3), r = a.ask((n, nth) => (nth < 3 ? no() : n), { ms: 4_000 }); await a.clock.to(5_000); assert.deepEqual(r, { is: 0, at: 750 }); assert.deepEqual(a.asked, [[0, 0], [0, 250], [0, 750]]);
});
test("once the time is up no further node is asked", async () => {
  const a = set(2), r = a.ask(silent, { ms: 1_000 }); await a.clock.to(5_000); assert.ok(r.no); assert.equal(a.asked.length, 1);
});
test("RULE_6 on a public cluster no node is taken that was not named: without LEAN_RPC_FALLBACKS it does not start, `off` means its own node alone", () => {
  const from = (env: Record<string, string>, cluster = "devnet") => nodesFrom(env, cluster, null, () => undefined).map((c) => c.rpcEndpoint), a = "https://a.invalid", b = "https://b.invalid";
  for (const none of ["", "  ", ",,", " , "]) assert.throws(() => from({ LEAN_RPC_URL: a, LEAN_RPC_FALLBACKS: none }), /names no node/); assert.deepEqual(from({ LEAN_RPC_URL: `${a}/x?key=A`, LEAN_RPC_FALLBACKS: `https://A.invalid/x/?key=A,${b}/,${b},${a}/x?key=a` }), [`${a}/x?key=A`, `${b}/`, `${a}/x?key=a`], "one node twice is one");
  assert.throws(() => from({ LEAN_RPC_URL: a }), /LEAN_RPC_FALLBACKS is required/); assert.throws(() => from({ LEAN_RPC_FALLBACKS: a }), /LEAN_RPC_URL is required/); assert.deepEqual(from({ LEAN_RPC_URL: a, LEAN_RPC_FALLBACKS: "off" }), [a]); assert.deepEqual(from({ LEAN_RPC_URL: a, LEAN_RPC_FALLBACKS: `${b},${a}` }), [a, b]); assert.deepEqual(from({ LEAN_RPC_URL: "http://127.0.0.1:1" }, "local"), ["http://127.0.0.1:1"]);
});
/** the most that left within `ms`, of these times */ const most = (at: readonly number[], ms: number): number => { let n = 0, j = 0; for (let i = 0; i < at.length; i++) { while (at[i] - at[j] >= ms) j++; n = Math.max(n, i - j + 1); } return n; };
test("METER_CAP whoever asks and however often a node makes us ask again, a helper never asks more than 1.75 times its rate in a minute, nor 1.35 times in five; a worker begun anew finds what the one before left", async () => {
  for (const rate of [10, 60, 240]) { const clock = new Time(), meter = helperMeter(clock, rate), at: number[] = [], worker = () => new Nodes([0, 1] as unknown as Connection[], clock, meter), ask = (w: Nodes, first: boolean) => void w.ask("m", async () => { at.push(clock.t); no(); }, { ms: 4_000, first }).catch(() => undefined);
    await clock.to(600_000); let w = worker(); for (let t = 600_000; t < 1_500_000; t += 15_000) { if (t % 60_000 === 0) w = worker(); for (let i = 0; i < rate / 4; i++) ask(w, i % 2 === 0); await clock.to(t + 15_000); }
    const minute = most(at, 60_000) / rate, five = most(at, 300_000) / rate / 5; assert.ok(minute <= 1.75 && minute > 1.4, `${rate}: ${minute}`); assert.ok(five <= 1.35 && five > 1.25, `${rate}: ${five}`); }
});
test("METER_FIRST the last third is for closes only, and what they lead to is theirs too; nobody else is served before it is there again", async () => {
  const clock = new Time(), meter = new Meter(clock, 60, 30, 10), nodes = new Nodes([0] as unknown as Connection[], clock, meter), at: [string, number][] = [], ask = (who: string) => nodes.ask("m", async () => { at.push([who, clock.t]); }, { ms: 1_000 }); for (let i = 0; i < 25; i++) void ask("round"); await clock.to(0); assert.equal(at.length, 20);
  for (let i = 0; i < 10; i++) void forCloses.run(true, async () => { await Promise.resolve(); await ask("close"); }); await clock.to(0); assert.equal(at.filter(([w]) => w === "close").length, 10); assert.equal(nodes.asked, 30); assert.equal(nodes.forCloses, 10); await clock.to(10_999); assert.equal(at.length, 30); await clock.to(15_100); assert.equal(at.length, 35); assert.ok(at.slice(30).every(([w]) => w === "round"));
});
test("METER_DOOR the time that a request has begins when it leaves; one whose answer came meanwhile leaves no more and takes nothing", async () => {
  const clock = new Time(), meter = new Meter(clock, 60, 1), nodes = new Nodes([0, 1] as unknown as Connection[], clock, meter), at: number[] = [], got: unknown[] = []; await meter.pass(true, () => false); void nodes.ask("m", (c) => { at.push(clock.t); return clock.sleep(900).then(() => c); }, { ms: 950, skip: 0 }).then((x) => got.push(x, clock.t)); await clock.to(5_000); assert.deepEqual([at, got], [[1_000], [0, 1_900]]);
  const c = new Time(), m = new Meter(c, 6, 1), n = new Nodes([0, 1] as unknown as Connection[], c, m); let asked = 0; void n.ask("m", () => { asked++; return c.sleep(1_500).then(() => 1); }, { ms: 4_000, skip: 0 }); await c.to(9_000); assert.equal(asked, 1); await c.to(20_000); assert.equal(await m.pass(true, () => false), true); assert.equal(asked, 1, "the second node was not asked: at 10 s the answer had long come"); assert.equal(await m.pass(true, () => true), false);
});
test("METER_CLOCK a clock that stands gives nothing, one that jumps ahead (this machine slept) gives no more than one full meter, one that goes back gives nothing until it is where it was", async () => {
  let t = 1_000_000; const waits: (() => void)[] = [], clock: Clock = { now: () => t, sleep: () => new Promise<void>((f) => { waits.push(f); }) }, m = new Meter(clock, 75, 30, 10); let left = 0; const take = async () => { for (let i = 0; i < 100; i++) { let ok = false; void m.pass(true, () => false).then(() => { ok = true; left++; }); for (let k = 0; k < 5; k++) await Promise.resolve(); if (!ok) break; } const n = left; left = 0; return n; }, go = async (to: number) => { t = to; const l = waits.splice(0); for (const f of l) f(); for (let k = 0; k < 20; k++) await Promise.resolve(); return (await take()); };
  assert.equal(await take(), 30); assert.equal(await go(t), 0); assert.equal(await go(t + 8 * 3_600_000), 30, "eight hours"); assert.equal(await go(t - 3_600_000), 0); assert.equal(await go(t + 3_600_000), 0); assert.ok((await go(t + 8_000)) <= 10);
});
