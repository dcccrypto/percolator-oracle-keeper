/**
 * The chain stands still and goes on: until somebody trades in them its pools have the prices of before. Nobody may be served with one of these, and after a short stop nobody may wait longer than before.
 * SOL goes from $150 to $180 while the chain stands, so a token that is priced in SOL goes from $1.00 to $1.20; the pools hear of it `late` slots after the chain goes on.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, type SimOpts } from "./corpus/sim.ts";
import { course, pieces } from "./corpus/course.ts";
import { rng, type Fault } from "./corpus/world.ts";
import type { Prices, Reading } from "./index.ts";
import { Node, SETTLED, STEADY } from "./nodes.ts";

const OLD = 1, NEW = 1.2, STOP = 60, sol: SimOpts["markets"] = [{ id: "A", sol: true, pools: [{ kind: "cl", depth: 500_000 }] }], usdc: SimOpts["markets"] = [{ id: "A", pools: [{ kind: "cp", depth: 500_000 }] }];
interface Served { came: number; after?: number; r?: Reading }
/** what an order server does: the first reading that is from after the order came fills it; it waits 9 s at most */
const door = (sim: Sim) => {
  const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make, all: Served[] = []; let p!: Prices;
  own.make = (...a) => { p = make(...a); p.onReading = (_, r) => { for (const o of all) if (!o.r && r.at > o.came && sim.clock.t - o.came <= 9_000) { o.r = r; o.after = (sim.clock.t - o.came) / 1_000; } }; return p; };
  return { all, order: () => { all.push({ came: sim.clock.t }); p.want("A"); } };
};
/** the chain stands from second STOP for `stop` seconds; from 20 s before it goes on somebody orders every second. `during` at the stop, `then` at its end */
async function scene(o: { stop: number; late?: number; slotMs?: number; markets?: SimOpts["markets"]; seed?: number; set?: (sim: Sim) => void; during?: (sim: Sim) => void; /** ours starts again so many seconds after the chain goes on (before, when negative), with an empty disk */ again?: number; until?: number }) {
  const sim = await Sim.make({ markets: o.markets ?? sol, seed: o.seed ?? 1, slotMs: o.slotMs ?? 400 }), on = STOP + o.stop, d = door(sim), means: { s: number; px: number }[] = [], rooms: { s: number; usd: number }[] = [];
  try {
    o.set?.(sim); sim.start(); let s0 = 0;
    sim.at(STOP, () => { sim.chain.pace(0); s0 = sim.slot; o.during?.(sim); if (o.late !== undefined) { const p = o.markets === usdc ? sim.m("A").pools[0]! : sim.solPool; p.set(s0 + o.late, { price: p.last.price * NEW }); } });
    sim.at(on, () => sim.chain.pace(o.slotMs ?? 400)); if (o.again !== undefined) sim.at(on + o.again, () => sim.restart(true));
    sim.every(1, d.order, Math.max(30.3, on - 20), on + (o.until ?? 150)); sim.every(1, () => { const m = sim.impl.robot("A", null); void m.then((r) => { if (r) means.push({ s: sim.s - on, px: r.px }); }); }, on - 20); sim.every(1, () => rooms.push({ s: sim.s - on, usd: sim.impl.room("A") }), Math.max(1, on - 50));
    await sim.run(on + (o.until ?? 150) + 12);
    const rows = d.all.map((x) => ({ s: (x.came - (sim.clock.t - (sim.s - on) * 1_000)) / 1_000, after: x.after, long: x.r?.long, short: x.r?.short })), after = rows.filter((x) => x.s > 0);
    return { rows, means, rooms, /** the seconds after the chain goes on at which an order came that was the first to be filled from then on */ back: after.find((x) => x.after !== undefined)?.s ?? Infinity, health: JSON.parse(sim.impl.health()) as { nodes: { steady?: boolean }[] } };
  } finally { sim.close(); }
}
type Got = Awaited<ReturnType<typeof scene>>;
const near = (x: number | undefined, y: number) => x !== undefined && Math.abs(x / y - 1) < 0.001;
/** nobody whom the chain can still fill (it stands, so not before it goes on) had the old price, and no robot either; everybody has the new one within the slots that the rule takes and 10 s */
const noneOld = (g: Got, slotMs = 400, robots = true) => {
  const fills = g.rows.filter((x) => x.after !== undefined && x.s + x.after! > 0), old = fills.filter((x) => !near(x.long, NEW) || !near(x.short, NEW));
  assert.equal(old.length, 0, `${old.length} orders have the price of before the stop, the first came at ${old[0]?.s.toFixed(1)} s: ${old[0]?.long}`); assert.ok(g.back <= (STEADY.slots * slotMs) / 1_000 + 10, `the first price came after ${g.back} s`);
  const late = g.rows.filter((x) => x.s > g.back && x.s < 135); assert.ok(late.length > 20 && late.every((x) => x.after !== undefined), "and from then on everybody is served"); const m = g.means.filter((x) => x.s > 0.2 && !near(x.px, NEW)); if (robots) { assert.equal(m.length, 0, `the robots post ${m[0]?.px} at ${m[0]?.s} s`); assert.ok(g.means.some((x) => x.s > 0), "the robots have a price again"); }
};

for (const late of [5, 10, 40]) test(`H1 the chain stood for 10 minutes and SOL is 20 % up; its pool hears of it ${late} slots after: no order and no robot has the old price`, async () => noneOld(await scene({ stop: 600, late })));
test("H2 the same with a pool against USDC", async () => noneOld(await scene({ stop: 600, late: 20, markets: usdc })));
for (const slotMs of [200, 600]) test(`H3 the same with slots of ${slotMs} ms`, async () => noneOld(await scene({ stop: 600, late: 20, slotMs }), slotMs));
for (const again of [-10, -1, 1, 3, 20]) test(`H4 ours is started ${Math.abs(again)} s ${again < 0 ? "before" : "after"} the chain goes on, and remembers nothing`, async () => noneOld(await scene({ stop: 600, late: again === 20 ? 60 : 20, again })));
const at = (i: number, f: Fault) => (sim: Sim) => { sim.world.providers[i]!.fault = f; };
for (const i of [0, 1, 2]) {
  test(`H5 provider ${i + 1} alone goes on naming slots while the chain stands, and says that its blocks are new: still nobody has the old price`, async () => {
    noneOld(await scene({ stop: 600, late: 20, again: 1, during: (sim) => { const w = sim.world as unknown as { answer(i: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world), s0 = sim.slot, t0 = sim.clock.t; w.answer = (k, m, p) => { const r = real(k, m, p) as { result: number & { context: { slot: number } } }; if (k !== i) return r; const s = s0 + Math.floor((sim.clock.t - t0) / 400); if (m === "getSlot") return { result: s }; if (m === "getBlockTime") return { result: Math.floor(sim.clock.t / 1_000) - 60 }; r.result.context.slot = s; return r; }; } }), 400);
  });
  test(`H6 provider ${i + 1} is away from the stop on: the other two are enough, and none has the old price`, async () => noneOld(await scene({ stop: 600, late: 20, during: at(i, { hang: true }) })));
  test(`H7 provider ${i + 1} alone stood still for 10 minutes, or never says when a block was: the others go on, and orders do not wait`, async () => {
    const g = await scene({ stop: 0.001, set: (sim) => { const w = sim.world as unknown as { answer(i: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world); w.answer = (k, m, p) => (k === i && m === "getBlockTime" ? { error: { code: -32601, message: "" } } : real(k, m, p)); sim.at(35, () => { sim.world.providers[i]!.fault = { frozen: sim.world.stateSlot(i) }; }); sim.at(100, () => { sim.world.providers[i]!.fault = {}; }); }, until: 100 });
    const all = g.rows.filter((x) => x.s < 88); assert.ok(all.length > 80 && all.every((x) => x.after !== undefined && x.after < 6), `${all.filter((x) => !(x.after! < 6)).length} of ${all.length} waited 6 s or longer`);
  });
}
/** orders that come after the chain goes on, and how long they wait: as with the head before this rule (02a3d110), measured there with the same seeds */
for (const stop of [5, 30]) for (const slotMs of [200, 400, 600]) test(`H8 a stop of ${stop} s with slots of ${slotMs} ms makes nobody wait: the first order after it is filled at once`, async () => {
  for (const seed of [1, 2, 3]) { const g = await scene({ stop, slotMs, seed, until: 60 }), after = g.rows.filter((x) => x.s > 0 && x.s < 45), slow = after.filter((x) => !(x.after! <= (8 * slotMs) / 1_000 + 2)); assert.ok(g.back <= 1.01, `the first is filled that came at ${g.back} s`); assert.equal(slow.length, 0, `${slow.length} of ${after.length} waited longer: ${slow[0]?.after} s`); }
});
test("H9 pools in which nobody trades after the stop hold nobody back: the wait ends with the slots, and the health text says why there is none", async () => {
  const g = await scene({ stop: 600 }); assert.ok(g.back <= 70, `${g.back}`); assert.ok(g.back >= 50, `${g.back}`); assert.ok(g.health.nodes.every((n) => n.steady !== false));
  const held = await scene({ stop: 600, until: 20 }); assert.equal(held.back, Infinity); assert.ok(held.health.nodes.every((n) => n.steady === false), JSON.stringify(held.health.nodes));
});
test("H10 the clock of this machine jumps, an hour on or a minute back: an old price has no way in by it, and prices are back within the slots of the rule", async () => {
  for (const jump of [3_600_000, -60_000]) {
    const sim = await Sim.make({ markets: sol, seed: 1 }), own = sim as unknown as { make: (e: { now(): number }, ...a: unknown[]) => Prices }, make = own.make; let off = 0; const got: { s: number; px: number }[] = [];
    own.make = (e, ...a) => { const p = make({ ...e, now: () => e.now() + off }, ...a); p.onReading = (_, r) => got.push({ s: sim.s, px: r.px }); return p; };
    try {
      sim.start(); sim.at(60, () => { sim.chain.pace(0); sim.solPool.set(sim.slot + 30, { price: 180 }); }); sim.at(300, () => { off = jump; }); sim.at(660, () => sim.chain.pace(400)); await sim.run(760);
      const after = got.filter((x) => x.s > 660.5); assert.ok(after.length > 5, `jump ${jump}: ${after.length} readings`); assert.ok(after.every((x) => near(x.px, NEW)), `jump ${jump}: ${after.find((x) => !near(x.px, NEW))?.px}`); assert.ok(after[0]!.s < 735, `jump ${jump}: back at ${after[0]!.s}`);
    } finally { sim.close(); }
  }
});
test("H11 the numbers of the rule leave room for the slowest chain that is served, 600 ms a slot, with a stop of 30 s, and for the 3 s between two looks", () => { for (const g of [STEADY, SETTLED]) assert.ok(g.slots * 600 + 33_000 <= g.ms); });
/** the first second after the stop at which the limit of a side is more than $0 and stays so */
const opens = (g: Got) => { const x = g.rooms.filter((r) => r.s > 0), last = x.map((r) => r.usd === 0).lastIndexOf(true); return x[last + 1]?.s ?? Infinity; };
/** 1,500 slots of 400 ms */
const LONG = 1_500, SET = 600;
for (const again of [undefined, 5, 70]) test(`H12 after a stop of ${LONG / 60} minutes${again ? `, and a start of ours ${again} s after it` : ""}: prices after ${STEADY.slots} slots, so that everybody can close, and a limit of $0 a side until ${SETTLED.slots}, so that nobody can open on a pool that is still late`, async () => {
  const g = await scene({ stop: LONG, late: 20, until: SET + 30, ...(again ? { again } : {}) }); assert.ok(again === 70 || g.back <= 70, `closes from ${g.back} s on`); const o = opens(g); assert.ok(o >= SET - 2 && o <= SET + 5, `openings from ${o} s on`);
  assert.ok(g.rooms.filter((r) => r.s > 1 && r.s < SET - 2).every((r) => r.usd === 0 || (again !== undefined && Math.abs(r.s - again) < 1.5)));
});
for (const i of [0, 1, 2]) test(`H13 provider ${i + 1} alone says that its chain never stood, or that it stands all the time: the limit is as without it`, async () => {
  const lie = (f: (sim: Sim, t0: number, s0: number) => number, blocks = true) => (sim: Sim) => { const w = sim.world as unknown as { answer(i: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world), s0 = sim.slot, t0 = sim.clock.t; w.answer = (k, m, p) => { const r = real(k, m, p) as { result: number & { context: { slot: number } } }; if (k !== i) return r; const s = f(sim, t0, s0); if (m === "getSlot") return { result: s }; if (m === "getBlockTime") return blocks ? { result: Math.floor(sim.clock.t / 1_000) - 60 } : r; r.result.context.slot = s; return r; }; };
  const free = opens(await scene({ stop: LONG, late: 20, until: SET + 30, during: lie((sim, t0, s0) => s0 + Math.floor((sim.clock.t - t0) / 400)) })); assert.ok(free >= SET - 2 && free <= SET + 5, `says it never stood: ${free} s`);
  const g = await scene({ stop: 5, until: 1_300, during: lie((_, __, s0) => s0, false) }); assert.ok(g.rooms.every((r) => r.usd > 0), `stands: $0 at ${g.rooms.find((r) => !r.usd)?.s} s`);
});
for (const stop of [5, 30, 120]) for (const slotMs of [200, 600]) test(`H14 a stop of ${stop} s with slots of ${slotMs} ms takes no limit away`, async () => { const g = await scene({ stop, slotMs, until: 60 }); assert.ok(g.rooms.every((r) => r.usd > 0), `$0 at ${g.rooms.find((r) => !r.usd)?.s} s`); });
for (const again of [-1, 1]) test(`H15 no provider says when a block was, and ours is started ${Math.abs(again)} s ${again < 0 ? "before" : "after"} the chain goes on: silence is not believed, there is no price until the slots have been seen`, async () => {
  noneOld(await scene({ stop: 600, late: 20, again, set: (sim) => { const w = sim.world as unknown as { answer(i: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world); w.answer = (k, m, p) => (m === "getBlockTime" ? { error: { code: -32009, message: "" } } : real(k, m, p)); } }));
});
test("H16 one provider alone: what it is asked and what is made of its slots", async () => {
  let t = 1_800_000_000_000, slot = 1_000_000, dated = 0, says: (n: number) => number | null = () => null;
  const fetch_ = (async (_: string, o: { body: string }) => { const j = JSON.parse(o.body); if (j.method === "getBlockTime") { dated++; return Response.json({ result: says(j.params[0]) }); } return Response.json({ result: { context: { slot }, value: [null] } }); }) as unknown as typeof fetch;
  const node = () => new Node("x", { now: () => t, sleep: (ms: number) => (ms > 1_000 ? new Promise<void>(() => {}) : Promise.resolve(void (t += ms))), fetch: fetch_, log: () => {}, store: { get: () => undefined, set: () => {} } }, { url: "https://x/" }), look = async (n: Node) => (await n.picture(["k"])).steady, go = (sec: number, slots: number) => { t += sec * 1_000; slot += slots; };
  let n = node(); for (let i = 0; i < 10; i++) { assert.equal(await look(n), false, "nothing is known"); t += 100; } assert.equal(dated, 3, "it is asked three times a second for the one block, and not for the other before it has said when that was");
  for (let i = 0; i < 61; i++) { go(1, i % 2 ? 2 : 3); await look(n); } assert.equal(await look(n), true, "150 slots have been seen"); assert.ok(n.stood(SETTLED), "and 1,500 not"); assert.ok(!n.stood(STEADY));
  t += 25_000; assert.ok(!n.stood(SETTLED), "who has shown nothing for 20 s says nothing"); go(600, 0); assert.equal(await look(n), false, "it stood"); assert.ok(n.stood(STEADY));
  // the clock of this machine is set back by ten minutes: what was seen before lies ahead, and is no proof
  n = node(); for (let i = 0; i < 70; i++) { await look(n); go(1, 3); } assert.equal(await look(n), true); go(-600, 200); assert.equal(await look(n), false, "seen ten minutes from now");
  // one with an agreed number of calls gets no more, also while it says nothing of its blocks
  { const few = new Node("x", { now: () => t, sleep: (ms: number) => (ms > 1_000 ? new Promise<void>(() => {}) : Promise.resolve(void (t += ms))), fetch: fetch_, log: () => {}, store: { get: () => undefined, set: () => {} } }, { url: "https://x/", callsPerSecond: 0.6 }); let own = 0, first = 0; const was = dated; for (let i = 0; i < 1_000; i++) { t += 100; if (i % 5 === 0) slot++; if (few.may()) { first ||= t; own++; await few.picture(["k"]); } const calls = own + dated - was; assert.ok(calls <= 3 + (0.6 * (t - first)) / 1_000 + 0.01, `${calls} calls ${(t - first) / 1_000} s after the first`); } assert.ok(dated >= was + 2); }
  // the time of a block is enough, when it is young enough
  says = () => Math.floor(t / 1_000) - 60; assert.equal(await look(node()), true); says = () => Math.floor(t / 1_000) - 131; assert.equal(await look(node()), false); says = () => Math.floor(t / 1_000) + 3_600; assert.equal(await look(node()), false);
});
for (const slotMs of [400, 600]) test(`H17 no stop at all, slots of ${slotMs} ms, and the second refuses three calls of ten: from the first price after a start on the limit is never $0, also when what the blocks said wears off`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 2, slotMs, devnet: true }), w = sim.world as { fetch: typeof fetch }, real = w.fetch, P = sim.world.providers, own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; let n = 0; const none: number[] = [], waits: number[] = []; let last = 0;
  P[2]!.fault.hang = true; w.fetch = (async (u: string, o: RequestInit) => { if (String(u).startsWith(new URL(P[1]!.url).origin) && sim.random() < 0.3) return new Response("no", { status: 429 }); return real(u, o); }) as typeof fetch;
  own.make = (...a) => { const p = make(...a); p.onReading = () => { n++; if (last) waits.push(sim.s - last); last = sim.s; if (!p.room("A")) none.push(sim.s); }; return p; };
  try { sim.start(); await sim.run(1_300); assert.ok(n > 300, `${n}`); assert.deepEqual(none.map(Math.round), []); assert.ok(Math.max(...waits) < 15, `${Math.max(...waits)} s without a price`); } finally { sim.close(); }
});
test("H18 one provider alone, slots of 600 ms, no stop: what its blocks said is renewed before it wears off, so a question that is refused at that moment takes nothing away", async () => {
  const t0 = 1_800_000_000_000, slotAt = (ms: number) => 1_000_000 + Math.floor((ms - t0) / 600); let t = t0, dated = 0;
  // refused around the moments at which the first answers are 130 s and 20 minutes old: 40 s and 300 s after the start
  const shut = () => { const s = (t - t0) / 1_000; return (s >= 38 && s < 43) || (s >= 290 && s < 325); };
  const n = new Node("x", { now: () => t, sleep: (ms: number) => (ms > 1_000 ? new Promise<void>(() => {}) : Promise.resolve(void (t += ms))), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async (_: string, o: { body: string }) => {
    const j = JSON.parse(o.body); if (j.method !== "getBlockTime") return Response.json({ result: { context: { slot: slotAt(t) }, value: [null] } }); dated++;
    return shut() ? new Response("no", { status: 503 }) : Response.json({ result: Math.floor((t0 + (j.params[0] - 1_000_000) * 600) / 1_000) }); }) as unknown as typeof fetch }, { url: "https://x/" });
  for (let s = 0; s < 1_300; s++) { t = t0 + s * 1_000; assert.ok((await n.picture(["k"])).steady, `no price at ${s} s`); assert.ok(!n.stood(SETTLED), `no openings at ${s} s`); }
  assert.ok(dated < 60, `${dated} questions about blocks in 1,300 s`);
});
test("H19 robots ask when one block was, the feed when two were: nobody asks for what is not used here", async () => {
  for (const [rooms, far] of [[true, [STEADY.slots, SETTLED.slots]], [false, [STEADY.slots]]] as const) {
    const sim = await Sim.make({ markets: sol, seed: 1 }), w = sim.world as unknown as { answer(i: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world), asked = new Set<number>(); if (!rooms) (sim.cfg as { rooms?: boolean }).rooms = false;
    w.answer = (k, m, p) => { if (m === "getBlockTime") { const back = sim.slot - (p[0] as number); asked.add(back < SETTLED.slots / 2 ? STEADY.slots : SETTLED.slots); } return real(k, m, p); };
    try { sim.start(); await sim.run(60); assert.deepEqual([...asked].sort((a, b) => a - b), [...far], `rooms: ${rooms}`); } finally { sim.close(); }
  }
});
/** getBlockTime alone is refused, for this share of the times and at all three providers, from dice of its own: every other call goes through */
const refuse = (sim: Sim, share: number, seed: number) => { const own = rng(500 + seed), w = sim.world as { fetch: typeof fetch }, real = w.fetch, n = { asked: 0, refused: 0 }; w.fetch = (async (u: string, o: RequestInit) => { if (String(o?.body).includes('"getBlockTime"')) { n.asked++; if (own() < share) { n.refused++; await sim.clock.sleep(60); return new Response("no", { status: 429 }); } } return real(u, o); }) as typeof fetch; return n; };
for (const share of [0.1, 0.3]) test(`H20 no stop, ten markets, the feed's own numbers of calls, and ${share * 100} % of the questions when a block was are refused: robots, orders and openings go on`, async () => {
  let refused = 0; for (const seed of [2, 4, 6]) {
    const sim = await Sim.make({ markets: Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, sol: true, pools: [{ kind: "cp" as const, depth: 2_000_000 }], dexVol: 0 })), seed, slotMs: 600 }); sim.cfg.providers[1]!.callsPerSecond = 0.6; const n = refuse(sim, share, seed);
    try { sim.start(); for (let i = 0; i < 10; i++) { sim.robot(`m${i}`, 2, 0.4); sim.rooms(`m${i}`, 5); } let k = 0; sim.every(2, () => { sim.order(`m${k++ % 10}`, k % 2 ? "short" : "long"); }, 20.35); await sim.run(420);
      const late = <T extends { t: number }>(all: T[]) => all.filter((r) => r.t > 20), none = (all: { res: unknown; done: boolean }[]) => { const d = all.filter((r) => r.done); assert.ok(d.length > 150); return (100 * d.filter((r) => !r.res).length) / d.length; };
      assert.equal(none(late(sim.robotRecs)), 0, "robots"); assert.ok(none(late(sim.orderRecs)) <= 1, `${none(late(sim.orderRecs))} % of the orders`); assert.equal(late(sim.roomRecs).filter((r) => !(r.usd > 0)).length, 0, "openings"); assert.ok(n.asked <= 40, `${n.asked} questions in 7 minutes`); refused += n.refused; } finally { sim.close(); }
  } assert.ok(refused >= 5, `${refused} were refused`);
});
for (const share of [0.1, 0.3]) for (const again of [-1, 1, 20]) test(`H21 a stop of 10 minutes, ours is started ${Math.abs(again)} s ${again < 0 ? "before" : "after"} the chain goes on, and ${share * 100} % of the questions when a block was are refused: never the old price, and nobody waits longer than the slots`, async () => {
  let n = { asked: 0, refused: 0 }; noneOld(await scene({ stop: 600, late: 20, again, set: (sim) => { n = refuse(sim, share, 1); } })); assert.ok(n.refused >= 1, `${n.refused} of ${n.asked}`);
});
test("H22 no stop, ours is started, the second and the third have few calls and an order comes every second: openings go on within 15 s and stay", async () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) { const sim = await Sim.make({ markets: Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, sol: true, pools: [{ kind: "cp" as const, depth: 2_000_000 }], dexVol: 0 })), seed, slotMs: seed % 2 ? 400 : 600 }), set = sim.cfg.providers; set[1]!.callsPerSecond = 0.6; sim.world.providers[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = 0.9;
    try { sim.start(); let i = 0; sim.every(1, () => sim.order(`m${i++ % 10}`, "long"), 0.7); sim.rooms("m0", 1); await sim.run(100); const gone = sim.roomRecs.filter((r) => r.t > 15 && !(r.usd > 0)); assert.equal(gone.length, 0, `seed ${seed}: no opening for ${gone.length} s, the last ${gone.at(-1)?.t.toFixed(0)} s after the start`); } finally { sim.close(); } }
});
test("H23 one provider alone with a robot's number of calls, 0.3 a second, and its first answer about a block is a refusal: the question has the next call, so prices are there after two more calls and not when the slots have been seen", async () => {
  const t0 = 1_800_000_000_000, slotAt = (ms: number) => 1_000_000 + Math.floor((ms - t0) / 400); let t = t0, dated = 0;
  const n = new Node("x", { now: () => t, sleep: (ms: number) => (ms > 1_000 ? new Promise<void>(() => {}) : Promise.resolve(void (t += ms))), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async (_: string, o: { body: string }) => {
    const j = JSON.parse(o.body); if (j.method !== "getBlockTime") return Response.json({ result: { context: { slot: slotAt(t) }, value: [null] } });
    return dated++ ? Response.json({ result: Math.floor((t0 + (j.params[0] - 1_000_000) * 400) / 1_000) }) : new Response("no", { status: 429 }); }) as unknown as typeof fetch }, { url: "https://x/", callsPerSecond: 0.3 }, [STEADY]);
  let first = 0, good = 0; while (t < t0 + 120_000 && !good) { t += 100; if (n.may()) { first ||= t; if ((await n.picture(["k"])).steady) good = t; } } assert.ok(good && good - first <= 10_000, `the first price ${good ? (good - first) / 1_000 : "never"} s after the first call`);
});
/** provider i goes on as if its chain had never stood (or as if it had stood for ten hours): slots, times of blocks, the pools as they are */
const lying = (i: number, how: "went" | "stood", ms = 400) => (sim: Sim) => { const w = sim.world as unknown as { answer(k: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world), s0 = sim.slot, t0 = sim.clock.t;
  w.answer = (k, m, p) => { const x = real(k, m, p) as { result?: { context?: { slot: number } } }; if (k !== i) return x; const s = how === "stood" ? s0 : Math.max(sim.slot, s0 + Math.floor((sim.clock.t - t0) / ms)); if (m === "getSlot") return { result: s }; if (m === "getBlockTime") return { result: how === "stood" ? Math.floor(t0 / 1_000) - 36_000 : Math.floor((sim.clock.t - (s - (p[0] as number)) * ms) / 1_000) }; if (x.result?.context) x.result.context.slot = s; return x; }; };
/** place 2 as api.mainnet-beta is: 0.6 calls a second, and who is refused is shut out for 10 s */
const free = (sim: Sim, share: number) => { sim.cfg.providers[1]!.callsPerSecond = 0.6; const w = sim.world as { fetch: typeof fetch }, real = w.fetch, at = new URL(sim.world.providers[1]!.url).origin, own = rng(77); w.fetch = (async (u: string, o: RequestInit) => { if (String(u).startsWith(at) && own() < share) { await sim.clock.sleep(60); return new Response("no", { status: 429, headers: { "retry-after": "10" } }); } return real(u, o); }) as typeof fetch; };
const locked = (g: Got) => { const open = g.rooms.filter((x) => x.s > 0 && x.s < SETTLED.slots * 0.4 - 1 && x.usd > 0); assert.equal(open.length, 0, `openings in ${open.length} s, the first ${open[0]?.s.toFixed(0)} s after the chain goes on`); assert.ok(g.rooms.at(-1)!.usd > 0, "and they are back after 1,500 slots"); };
for (const liar of [0, 2]) for (const share of [0.1, 0.3]) test(`H24 a stop of 25 minutes, provider ${liar + 1} says there was none, and the second refuses ${share * 100} % and rests: who is silent has no vote, so nobody opens for 1,500 slots`, async () => { locked(await scene({ stop: 1_500, until: 640, set: (sim) => free(sim, share), during: lying(liar, "went") })); });
for (const i of [0, 1]) test(`H25 the same with provider ${i + 1} and nobody who orders: its vote alone opens nothing`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 1 }), open: number[] = []; try { sim.start(); sim.at(60, () => { sim.chain.pace(0); lying(i, "went")(sim); }); sim.at(1_560, () => sim.chain.pace(400)); sim.every(1, () => { if (sim.impl.room("A") > 0) open.push(sim.s - 1_560); }, 1_560.5); await sim.run(2_200); assert.ok(open[0]! >= 599 && open[0]! < 620, `openings from ${open[0]} s on`); assert.ok(open.length > 620 - open[0]!); } finally { sim.close(); }
});
test("H26 ours starts again 20 s after a stop of 25 minutes with its disk kept, and provider 1 says there was no stop: the limit on the disk does not count", async () => {
  const sim = await Sim.make({ markets: sol, seed: 1 }), open: number[] = []; try { free(sim, 0); sim.start(); sim.at(60, () => { sim.chain.pace(0); lying(0, "went")(sim); }); sim.at(1_560, () => sim.chain.pace(400)); sim.at(1_580, () => sim.restart()); sim.every(1, () => { if (sim.impl.room("A") > 0) open.push(sim.s - 1_560); }, 1_560.5); await sim.run(2_200); assert.ok(open[0]! >= 599, `openings from ${open[0]} s on`); } finally { sim.close(); }
});
test("H27 no stop: provider 1 says there was one and nobody orders, and ours starts again with its disk kept: openings are never shut, as the third is asked in time", async () => {
  const sim = await Sim.make({ markets: sol, seed: 1 }), shut: number[] = []; try { sim.start(); sim.at(200, () => lying(0, "stood")(sim)); sim.at(1_500, () => sim.restart()); sim.every(1, () => { if (!(sim.impl.room("A") > 0)) shut.push(sim.s); }, 100.5); await sim.run(2_400); assert.deepEqual(shut.map(Math.round), []); } finally { sim.close(); }
});
for (const leap of [200, 1_500, 3_750]) for (const again of [undefined, -200, -10]) test(`H28 a stop of 25 minutes at whose end the slot number is ${leap} higher, with no block in between${again ? `, and ours is started ${-again} s before that` : ""}: a leap is no progress`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 1 }); let base = Infinity, price = 0, open = 0; const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; own.make = (...a) => { const p = make(...a); p.onReading = () => { if (sim.slot >= base) price ||= sim.slot - base; }; return p; };
  try { sim.start(); sim.at(60, () => sim.chain.pace(0)); if (again) sim.at(1_560 + again, () => sim.restart(again === -200)); sim.at(1_560, () => { sim.chain.pace(400, leap); base = sim.slot; }); sim.every(0.5, () => { if (sim.s > 1_560 && sim.impl.room("A") > 0) open ||= sim.slot - base; }, 1_560.5); await sim.run(2_200); assert.ok(price >= 148 && price <= 180, `the first price ${price} slots after`); assert.ok(open >= 1_498 && open <= 1_560, `the first opening ${open} slots after`); } finally { sim.close(); }
});
for (const slotMs of [900, 2_000]) test(`H29 a chain with slots of ${slotMs} ms, without a stop and after one of 10 minutes: it has prices, so that everybody can close, once we have seen 150 of them`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 1, slotMs }), means: boolean[] = []; let base = Infinity, price = 0; const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; own.make = (...a) => { const p = make(...a); p.onReading = () => { if (sim.slot >= base) price ||= sim.slot - base; }; return p; };
  try { sim.start(); sim.every(1, () => { if (sim.s < 1_000) void sim.impl.robot("A", null).then((r) => means.push(!!r)); }, 340); sim.at(1_000, () => sim.chain.pace(0)); sim.at(1_600, () => { sim.chain.pace(slotMs); base = sim.slot; }); await sim.run(1_600 + 180 * slotMs / 1_000); assert.ok(means.length > 600 && means.every(Boolean), `${means.filter((x) => !x).length} of ${means.length} without a price`); assert.ok(price >= 148 && price <= 165, `the first price ${price} slots after the stop`); } finally { sim.close(); }
});
test("H30 what the disk says of openings is no more than one stop old: a time that lies further ahead (our clock was set back) counts for nothing", async () => {
  const sim = await Sim.make({ markets: sol, seed: 1 }); try { sim.start(); await sim.run(200); assert.ok(sim.impl.room("A") > 0); const kept = JSON.parse(sim.stored!) as { until: number }; for (const [ahead, open] of [[60_000, true], [SETTLED.ms + 3_600_000, false], [-1, false]] as const) { sim.stored = JSON.stringify({ ...kept, until: sim.clock.t + ahead }); sim.restart(); assert.equal(sim.impl.room("A") > 0, open, `${ahead} ms ahead`); } } finally { sim.close(); }
});
for (let part = 0; part < 4; part++) test(`H31 drawn courses of a long stop, ${part * 6 + 1} to ${part * 6 + 6}: one is wrong, an honest one silent, refusals, starts of ours, leaps`, { timeout: 180_000 }, async () => { for (let seed = part * 6 + 1; seed <= part * 6 + 6; seed++) { const g = await course(seed); assert.deepEqual(g.bad.slice(0, 3), [], `course ${seed}: ${g.what}`); } });
test("H32 our clock is set back by an hour and nobody is heard: what was known of the chain lies ahead of us and opens nothing; the times of blocks do not fit our clock either, so openings are back when we have seen 1,500 slots", async () => {
  const sim = await Sim.make({ markets: sol, seed: 1, devnet: true }), own = sim as unknown as { make: (e: { now(): number }, ...a: unknown[]) => Prices }, make = own.make; let off = 0; own.make = (e, ...a) => make({ ...e, now: () => e.now() + off }, ...a);
  const at: boolean[] = []; try { sim.start(); sim.at(200, () => { at.push(sim.impl.room("A") > 0); off = -3_600_000; for (const p of sim.world.providers) p.fault.hang = true; }); sim.at(205, () => { at.push(sim.impl.room("A") > 0); }); sim.at(210, () => { for (const p of sim.world.providers) p.fault.hang = false; }); for (const s of [330, 780, 840]) sim.at(s, () => { at.push(sim.impl.room("A") > 0); }); await sim.run(841); assert.deepEqual(at, [true, false, false, false, true]); } finally { sim.close(); }
});
test("H33 no stop, ours is started and nobody orders; provider 1 says of older blocks only that they are ten hours old, so prices need no third: the third is asked all the same, and openings are there within 30 s", async () => {
  const sim = await Sim.make({ markets: sol, seed: 1, devnet: true }), w = sim.world as unknown as { answer(k: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world), shut: number[] = []; w.answer = (k, m, p) => (k === 0 && m === "getBlockTime" && sim.slot - (p[0] as number) > 1_000 ? { result: Math.floor(sim.clock.t / 1_000) - 36_000 } : real(k, m, p));
  try { sim.start(); sim.every(1, () => { if (!(sim.impl.room("A") > 0)) shut.push(sim.s); }, 30.5); await sim.run(500); assert.equal(shut.length, 0, `shut for ${shut.length} s, the last ${shut.at(-1)?.toFixed(0)} s after the start`); } finally { sim.close(); }
});
/** every reading with the second it came at (from `on`), its price for longs and whether there was a limit then; and the seconds with a limit */
const watch = async (sim: Sim, on: number, set: () => void, end: number) => {
  const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make, all: { s: number; long: number; open: boolean }[] = [], limit: number[] = []; own.make = (...a) => { const p = make(...a); p.onReading = (_, r) => { all.push({ s: sim.s - on, long: r.long, open: p.room("A") > 0 }); }; return p; };
  try { sim.cfg.providers[1]!.callsPerSecond = 0.6; sim.start(); set(); sim.every(2, () => (sim.impl as unknown as Prices).want("A"), on - 20); sim.every(1, () => { if (sim.impl.room("A") > 0) limit.push(sim.s - on); }, on + 0.3); await sim.run(on + end); return { all: all.filter((x) => x.s > 0), limit }; } finally { sim.close(); }
};
for (const [after, leap] of [[1, 1_500], [2, 200], [2, 1_500], [7, 140], [30, 200], [30, 1_500], [200, 700]] as const) test(`H34 a stop of 25 minutes, all three are right, and ${after} s after its end the slot number leaps by ${leap}: a leap is no progress whenever it comes`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 1 }), on = STOP + LONG, g = await watch(sim, on, () => { sim.at(STOP, () => sim.chain.pace(0)); sim.at(on, () => sim.chain.pace(400)); sim.at(on + after, () => sim.chain.pace(400, leap)); }, 640);
  assert.ok(g.all[0]!.s >= 59 && g.all[0]!.s <= 72, `the first price after ${g.all[0]!.s} s`); assert.ok(g.limit[0]! >= 598 && g.limit[0]! <= 612, `the first limit after ${g.limit[0]} s`);
});
for (const slotMs of [220, 400]) for (const [stand, go] of [[25, 1], [10, 1]] as const) test(`H35 slots of ${slotMs} ms, and then the chain stands ${stand} s and goes ${go} s, again and again, and nobody trades: the slots from before that vouch for no opening after 130 s and for no close after 330 s, and both are back when it goes on`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 6, slotMs }), on = 900, crawl = 780 - (780 % (stand + go)), g = await watch(sim, on, () => { for (let t = 0; t < crawl; t += stand + go) { sim.at(on + t, () => sim.chain.pace(0)); sim.at(on + t + stand, () => sim.chain.pace(slotMs)); } }, crawl + 1_500 * slotMs / 1_000 + 30);
  const during = g.all.filter((x) => x.s < crawl), open = during.filter((x) => x.open).at(-1)?.s ?? 0, last = during.at(-1)!.s; assert.ok(open <= 140, `a reading with a limit after ${open.toFixed(0)} s`); if ((150 / (go * 1_000 / slotMs)) * (stand + go) > 400) assert.ok(last <= 345, `a reading after ${last.toFixed(0)} s`);
  const back = g.all.find((x) => x.s > crawl)?.s ?? Infinity; assert.ok(back <= crawl + 150 * slotMs / 1_000 + 10, `a price ${(back - crawl).toFixed(0)} s after it goes on`); assert.ok(g.all.at(-1)!.open, "and a limit in the end");
});
for (const again of [false, true]) test(`H36 in a stop of 25 minutes provider 1 says for a minute that its blocks are new, and is right again; later provider 3 says that there was no stop${again ? " (and ours was started in that minute)" : ""}: never two wrong at once, so nobody has the old price`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 1 }), on = STOP + LONG, first = on - 300, w = sim.world as unknown as { answer(k: number, m: string, p: number[]): { result: number & { context: { slot: number } } } }; const g = await watch(sim, on, () => {
    sim.at(STOP, () => { sim.chain.pace(0); const s0 = sim.slot, t0 = sim.clock.t, ans = w.answer.bind(w); sim.solPool.set(s0 + 100, { price: 180 });
      w.answer = (k, m, p) => { const x = ans(k, m, p); if (k === 0 && m === "getBlockTime" && sim.s > first && sim.s < first + 60) return { result: Math.floor(sim.clock.t / 1_000) - (sim.slot - p[0]! > 1_000 ? 600 : 60) } as typeof x; if (k !== 2 || sim.s < first + 60 + 125) return x; const s = s0 + Math.floor((sim.clock.t - t0) / 400); if (m === "getSlot") return { result: s } as typeof x; if (m === "getBlockTime") return { result: Math.floor(sim.clock.t / 1_000 - (s - p[0]!) * 0.4) } as typeof x; if (x.result?.context) x.result.context.slot = s; return x; }; });
    if (again) sim.at(first + 20, () => sim.restart(true)); sim.at(on, () => sim.chain.pace(400)); }, 300);
  assert.ok(g.all.length > 50); assert.deepEqual(g.all.filter((x) => !near(x.long, NEW)).map((x) => x.s), [], "old prices"); assert.deepEqual(g.limit, [], "a limit");
});
for (let part = 0; part < 4; part++) test(`H37 drawn courses ${part * 6 + 1} to ${part * 6 + 6}: stops, pieces, leaps at any moment, one that is wrong (or another one later), an honest one silent, refusals, starts of ours: every price is made of 150 slots that took their time, every opening of 1,500`, { timeout: 180_000 }, async () => { for (let seed = part * 6 + 1; seed <= part * 6 + 6; seed++) { const g = await pieces(seed); assert.deepEqual(g.bad.slice(0, 3), [], `course ${seed}: ${g.what}`); assert.ok(g.readings > 20, `course ${seed}: ${g.readings} readings`); } });
test("H38 one provider alone: which slots count, and which word on a block", async () => {
  let t = 1_800_000_000_000, slot = 1_000_000, asked: number[] = [], says: (n: number) => number | null = () => null;
  const n = () => new Node("x", { now: () => t, sleep: (ms: number) => (ms > 1_000 ? new Promise<void>(() => {}) : Promise.resolve(void (t += ms))), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async (_: string, o: { body: string }) => { const j = JSON.parse(o.body); if (j.method === "getBlockTime") { asked.push(j.params[0]); return Response.json({ result: says(j.params[0]) }); } return Response.json({ result: { context: { slot }, value: [null] } }); }) as unknown as typeof fetch }, { url: "https://x/" });
  const look = async (x: Node) => (await x.picture(["k"])).steady, go = async (x: Node, sec: number, perSec: number) => { for (let i = 0; i < sec; i++) { t += 1_000; slot += perSec; await look(x); } };
  /** it has seen 100 slots after a break, then `f`; how many more seconds of 2 slots until there is a price? */
  const after = async (f: (x: Node) => Promise<void>) => { const x = n(); await look(x); await go(x, 40, 0); await go(x, 1, 1); await go(x, 50, 2); await f(x); let s = 0; while (!(await look(x)) && s < 200) { s++; t += 1_000; slot += 2; } return s; };
  assert.equal(await after(async () => {}), 25); assert.equal(await after(async () => { t += 20_000; slot += 50; }), 0, "not heard for 20 s, while it went on");
  assert.equal(await after(async () => { t += 20_000; slot += 130; }), 25, "more than it can have made in 20 s: a leap"); assert.equal(await after(async (x) => { await go(x, 10, 0); t += 20_000; slot += 50; }), 25, "it stood when we heard it last: when it went on is not known");
  assert.equal(await after(async () => { t += 140_000; slot += 280; }), 76, "not heard for longer than a price may be old: from the start"); assert.equal(await after(async (x) => { await go(x, 1, 8); }), 21, "answers are not equally old: 8 slots in a second");
  assert.equal(await after(async (x) => { slot -= 20; await go(x, 1, 0); slot += 20; }), 25, "a late answer takes nothing back"); assert.equal(await after(async (x) => { slot -= 80; await go(x, 1, 0); }), 65, "one that is far older does");
  { const x = n(); await go(x, 100, 2); await go(x, 200, 0); await go(x, 20, 2); assert.equal(await look(x), false, "it stood for 200 s: what it made before does not count, also not as on a slow chain"); }
  // blocks: 150 slots took 40 s; then as many 20 s, which no chain can do; then a time before the last moment at which we saw it have fewer
  says = () => Math.floor(t / 1_000) - 40; assert.equal(await look(n()), true); says = () => Math.floor(t / 1_000) - 20; assert.equal(await look(n()), false, "a leap before we came");
  says = () => null; asked = []; { const x = n(); await go(x, 200, 2); asked = []; await go(x, 60, 0); await go(x, 200, 0); await go(x, 60, 2); assert.equal(asked.length, 0, "nobody is asked what we have seen ourselves"); }
// a gap of 120 s in what we have seen: from 130 s after its beginning on only a block can say when these slots were
  for (const [ago, good] of [[60, true], [null, false], [160, false]] as const) { const x = n(); says = () => null; await go(x, 100, 2); t += 120_000; slot += 240; says = () => ago && Math.floor(t / 1_000) - ago; asked = []; assert.equal(await look(x), true); assert.equal(asked.length, 0); await go(x, 15, 2); assert.equal(await look(x), good, `a block of ${ago} s ago`); assert.ok(asked[0]! <= slot - 150 && asked[0]! > slot - 190, `asked for ${slot - asked[0]!} back`); }
  // and one that would lie before the gap is not believed for openings either, though 20 minutes have not gone by
  { const x = n(); says = () => null; await go(x, 100, 2); t += 100_000; slot += 200; await look(x); says = () => Math.floor(t / 1_000) - 200; await go(x, 40, 2); assert.equal(await look(x), false); }
});
for (const i of [0, 1, 2]) test(`H39 provider ${i + 1} alone shows a chain of 1.2 s a slot: it is slow, the others are not, and openings go on`, async () => {
  const sim = await Sim.make({ markets: sol, seed: 1, devnet: true }), w = sim.world as unknown as { answer(k: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world), shut: number[] = [];
  try { sim.start(); sim.at(100, () => { const s0 = sim.slot, t0 = sim.clock.t; w.answer = (k, m, p) => { const r = real(k, m, p) as { result: { context: { slot: number } } }; if (k !== i) return r; const s = s0 + Math.floor((sim.clock.t - t0) / 1_200); if (m === "getSlot") return { result: s }; if (r.result?.context) r.result.context.slot = s; return r; }; }); sim.every(1, () => { if (!(sim.impl.room("A") > 0)) shut.push(sim.s); }, 100.5); await sim.run(700); assert.equal(shut.length, 0, `shut for ${shut.length} s, from ${shut[0]?.toFixed(0)} s on`); } finally { sim.close(); }
});
test("H40 no stop, provider 1 says that it stands; 530 s after a start of ours provider 2 is silent for two minutes: what it has shown of 1,500 slots was renewed, so openings are not shut for longer than it takes to hear it again", async () => {
  const sim = await Sim.make({ markets: sol, seed: 7 }), w = sim.world as unknown as { answer(k: number, m: string, p: unknown[]): unknown }, real = w.answer.bind(sim.world); sim.cfg.providers[1]!.callsPerSecond = 0.6; let shut = 0;
  try { sim.start(); sim.at(60, () => { const s0 = sim.slot; w.answer = (k, m, p) => { const r = real(k, m, p) as { result: { context: { slot: number } } }; if (k !== 0) return r; if (m === "getSlot") return { result: s0 }; if (m === "getBlockTime") return { result: Math.floor(sim.clock.t / 1_000) - 36_000 }; if (r.result?.context) r.result.context.slot = s0; return r; }; });
    sim.at(530, () => { sim.world.providers[1]!.fault.hang = true; }); sim.at(650, () => { sim.world.providers[1]!.fault.hang = false; }); sim.every(1, () => { if (!(sim.impl.room("A") > 0)) shut++; }, 100.5); await sim.run(850); assert.ok(shut <= 8, `shut for ${shut} s`); } finally { sim.close(); }
});
