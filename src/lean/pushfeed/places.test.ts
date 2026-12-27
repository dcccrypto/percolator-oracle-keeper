/**
 * The rule of the places, the other way round: what must never happen, looked for in every world that is small enough to be searched to its end, and in many large ones. The searches run the real `Places`; only the world around it is made up.
 *   While a token with open positions has a place, nothing that others do, no accounts that come free, no restart and no other start of a robot takes it away; and never more than the tokens and accounts there are.
 *   A robot that starts without its store may see only a part of the markets, as often as it likes: it then gives nobody a place who is not known to have positions, and what it saw then changes nothing later.
 * How the robot knows that it has read all of them is not in `Places`: that search is in user-feeds.test.ts ("whatever one start without a store is told").
 * PLACES_ALL=i/n runs part i of n of everything; without it a part that takes seconds.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Places, type Awake, type Most } from "./places.ts";

/** what a token's pools take: at least, really, at most */
type Kind = readonly [number, number, number];
const KINDS: Kind[] = Array.from({ length: 9 }, (_, i) => { const pools = Math.ceil((i + 1) / 3); return [pools, i + 1, 3 * pools]; });
const [part, parts] = (process.env.PLACES_ALL ?? "0/0").split("/").map(Number) as [number, number], rnd = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };

/** One robot and the chain it looks at. `at`: 0 = asleep, ended or not made yet, 1 = awake without a position, 2 = with one; `order`: who is awake, longest first; `held`: who has a place; `known`: whose cost two providers have told */
interface State { at: number[]; order: number[]; held: number[]; known: boolean[]; fresh: boolean }
const name = (i: number) => `t${i}`, id = (f: string) => Number(f.slice(1)), sum = (l: number[]) => l.reduce((a, b) => a + b, 0);
/**
 * Every state that can be reached by coming, opening, closing, ending, a cost that becomes known, a look, a restart with the store and one without: so all orders of all of them, of any length. It begins with a robot that starts without a store
 * in every world there is, at whatever moment; so losing the store leads nowhere new. Then who has a place stands in front of `order`, by name: how long it has been awake is asked only at a start without a store.
 */
function explore(kinds: Kind[], most: Most, launch: number): { states: number; looks: number } {
  let s!: State; const n = kinds.length, first = kinds.slice(0, launch).map((_, i) => name(i)), real = (l: number[]) => sum(l.map((i) => kinds[i]![1]));
  const robot = new Places({ most, first, cost: (f) => { const i = id(f), [lo, now, hi] = kinds[i]!; return s.known[i] ? [now, now] : [lo, hi]; } }, 9), load = (x: State) => { s = x; robot.held = x.held.map(name); robot.fresh = x.fresh; };
  const key = (x: State) => `${x.at.join("")}${x.order.join("")}|${x.held.join("")}|${x.known.map(Number).join("")}${x.fresh ? "f" : ""}`;
  const unknown = kinds.map(() => false), seen = new Set<string>(), todo: State[] = []; let looks = 0;
  const to = (x: State) => {
    // while all that have a place fit together, their order says nothing
    if (!x.fresh) { let h = x.held; if (real(h) <= most.accounts) h = x.held = [...h].sort(); x.order = [...h.filter((i) => x.order.includes(i)), ...x.order.filter((i) => !h.includes(i))]; }
    const k = key(x); if (!seen.has(k)) { seen.add(k); todo.push(x); }
  }, set = <T>(l: T[], i: number, v: T) => l.map((y, j) => (j === i ? v : y));
  const world = (at: number[], order: number[]) => { to({ at, order, held: [], known: unknown, fresh: true }); at.forEach((v, i) => { if (!v) for (const w of [1, 2]) world(set(at, i, w), [...order, i]); }); }; world(kinds.map(() => 0), []);
  for (let x = todo.pop(); x; x = todo.pop()) {
    const c = x; if (!c.fresh) for (let i = 0; i < n; i++) {
      if (c.at[i] === 0) to({ ...c, at: set(c.at, i, 1), order: [...c.order, i] }); else { to({ ...c, at: set(c.at, i, c.at[i] === 1 ? 2 : 1) }); to({ ...c, at: set(c.at, i, 0), order: c.order.filter((j) => j !== i) }); }
      if (!c.known[i] && kinds[i]![0] !== kinds[i]![2]) to({ ...c, known: set(c.known, i, true) });
    }
    if (c.known.some(Boolean)) to({ ...c, known: unknown });
    // a start without a store that sees only a part: each token as it is, not at all, or without its positions. In any order and number of such looks: the next one begins with nothing, which is asked here too
    if (c.fresh) {
      load(c); const whole = c.order.map((i, k): Awake => ({ f: name(i), pos: c.at[i] === 2, since: k })), end = () => { robot.give(whole, true); return robot.held.join(); }, right = end();
      for (let w = 1; w < 3 ** c.order.length; w++) {
        looks++; load(c); const seen = whole.flatMap((a, k): Awake[] => { const how = Math.floor(w / 3 ** k) % 3; return how === 1 ? [] : [{ ...a, pos: a.pos && !how }]; }), has = new Set([...first, ...seen.filter((a) => a.pos).map((a) => a.f)]), say = () => JSON.stringify({ kinds, most, launch, before: c, seen, after: robot.held });
        robot.give(seen, false, robot.fit(whole.map((a) => a.f))); const now = robot.seats(); assert.ok(robot.fresh && now.served.length <= most.tokens && now.accounts <= most.accounts && first.every((f) => now.served.includes(f)), say());
        if (!now.served.every((f) => has.has(f))) assert.ok(robot.fit(whole.map((a) => a.f)) && whole.every((a) => real([...new Set([...now.served.map(id), id(a.f)])]) <= most.accounts), `a place for nobody's positions while somebody's may be missing: ${say()}`);
        if (w % 3 === 0) robot.give(whole, false, true); assert.equal(end(), right, `what a part showed changed the list: ${say()}`);
      }
    }
    // a look
    looks++; load(c); const say = () => `${JSON.stringify({ kinds, most, launch, before: c, after: robot.held })}`, had = c.held, fitted = real([...new Set([...had, ...first.map(id)])]) <= most.accounts, all = robot.seats().served.map(id);
    if (!c.fresh && fitted) assert.ok(had.every((i) => all.includes(i)), `not served though it has a place: ${say()}`);
    robot.give(c.order.map((i, k): Awake => ({ f: name(i), pos: c.at[i] === 2, since: k })), true); const seats = robot.seats(), now = seats.served.map(id), paid = first.map(id), pos = c.order.filter((i) => c.at[i] === 2 && !paid.includes(i));
    assert.ok(paid.every((i) => now.includes(i)) && now.length === new Set(now).size && now.length <= most.tokens && seats.accounts <= most.accounts, say());
    if (c.fresh) { if (real([...paid, ...pos]) <= most.accounts && launch + pos.length <= most.tokens) { assert.ok(pos.every((i) => now.includes(i)), `a start without a store: ${say()}`); assert.ok(real(now) <= most.accounts, say()); } }
    else if (fitted) { assert.ok(had.every((i) => c.at[i] === 0 || now.includes(i)), `lost its place: ${say()}`); assert.ok(real(now) <= most.accounts, `more accounts than there are: ${say()}`); }
    if (now.every((i) => c.known[i])) assert.ok(real(now) <= most.accounts, say());
    if (!c.fresh && now.length < most.tokens) for (const i of c.order) if (!now.includes(i)) assert.ok(seats.accounts + (c.known[i] ? kinds[i]![1] : kinds[i]![2]) > most.accounts, `a free place is not given out: ${say()}`);
    to({ ...c, held: robot.held.map(id), fresh: false });
  }
  return { states: seen.size, looks };
}
test("places: whoever has positions keeps its place: every state of every small world, 4 tokens of all costs from 1 to 9 accounts, with and without a launch market", () => {
  const worlds = new Map<string, () => { states: number; looks: number }>();
  for (const [most, launch] of [[{ tokens: 3, accounts: 12 }, 0], [{ tokens: 4, accounts: 16 }, 0], [{ tokens: 3, accounts: 14 }, 1]] as [Most, number][]) for (let a = 0; a < KINDS.length; a++) for (let b = launch ? 0 : a; b < KINDS.length; b++) for (let c = b; c < KINDS.length; c++) for (let d = c; d < KINDS.length; d++) {
    // two worlds in which the same sums fit are one: the rule asks nothing else of a cost
    const kinds = [a, b, c, d].map((i) => KINDS[i]!); let fits = ""; for (let i = 0; i < 256; i++) { let n = 0; for (let j = 0; j < 4; j++) { const w = (i >> (2 * j)) & 3; if (w) n += kinds[j]![w - 1]!; } fits += n <= most.accounts ? 1 : 0; }
    const k = `${most.tokens} ${launch} ${kinds.map((x) => Number(x[0] === x[2])).join("")} ${fits}`; if (!worlds.has(k)) worlds.set(k, () => explore(kinds, most, launch));
  }
  const all = [...worlds.values()], mine = parts ? all.filter((_, i) => i % parts === part) : all.filter((_, i) => i % 397 === 0); let states = 0, looks = 0; const t = Date.now(); for (const f of mine) { const r = f(); states += r.states; looks += r.looks; }
  console.log(`${mine.length} of ${all.length} worlds, ${states} states, ${looks} looks, ${Date.now() - t} ms`); assert.ok(states > 10_000);
});

/**
 * Large ones: up to 100 places and 300 accounts, launch markets, three robots that start at different moments, look at different moments, start again with their store or, one at a time, without it; everything else in any order. Positions are opened
 * where somebody can: in a token that two robots served not more than 18 minutes ago. What the orders feed serves (two of three lists) and somebody has positions in, it goes on serving.
 * A robot without its store sees a part at first, once or several times, and everything goes on meanwhile. Then the feed serves what is on the lists of both others; what is on one of them only comes back when the robot has read all.
 * Lists may differ, so the feed can serve more than one robot: `over` = the most, as a share of the limits. Each token is on two lists of three, so it is never above a half more.
 */
function large(seed: number): { looks: number; full: number; held: number; parts: number; over: number } {
  const r = rnd(seed), pick = (n: number) => Math.floor(r() * n), big = r() < 0.7, most: Most = big ? { tokens: 20 + pick(81), accounts: 60 + pick(241) } : { tokens: 2 + pick(6), accounts: 9 + pick(20) }, launch = pick(1 + Math.min(big ? 10 : 2, Math.floor(most.accounts / 9)));
  const first = Array.from({ length: launch }, (_, i) => name(i)), kinds: Kind[] = [], at: number[] = [], since: number[] = [], priced: number[] = []; let t = 1, looks = 0, full = 0, heldPos = 0, parts = 0, over = 0;
  const make = () => { const pools = 1 + (r() < 0.4 ? pick(3) : 0), fine = r() < 0.5 ? pick(pools + 1) : 0; kinds.push([pools, pools + 2 * fine, 3 * pools]); at.push(1); since.push(t); priced.push(-Infinity); };
  for (let i = 0; i < launch; i++) { make(); if (r() < 0.3) at[i] = 0; }
  const robots = [0, 1, 2].map(() => { const me = { known: new Set<number>(), on: false, /** without its store: 1 = has read nothing whole yet, 2 = once */ stage: 1, places: undefined as unknown as Places, lists: [] as number[] }; me.places = new Places({ most, first, cost: (f) => { const i = id(f), [lo, now, hi] = kinds[i]!; return me.known.has(i) ? [now, now] : [lo, hi]; } }, 9); return me; }), real = (l: number[]) => sum(l.map((i) => kinds[i]![1]));
  // without its store only while all with positions fit, one robot at a time: more than fit, or what one robot alone knows, is lost with its store
  const fit = () => real([...new Set([...first.map(id), ...at.flatMap((v, i) => (v === 2 ? [i] : []))])]) <= most.accounts && launch + at.filter((v, i) => v === 2 && i >= launch).length <= most.tokens;
  const feed = () => { const n = new Map<number, number>(); for (const m of robots) for (const i of m.lists) n.set(i, (n.get(i) ?? 0) + 1); return new Set([...n].filter(([, k]) => k >= 2).map(([i]) => i)); };
  const look = (m: (typeof robots)[number]) => {
    looks++; const fresh = m.places.fresh, had = m.places.held.map(id), all = at.flatMap((v, i): Awake[] => (v ? [{ f: name(i), pos: v === 2, since: since[i]! }] : []));
    if (fresh && r() < 0.5) {
      parts++; const few = r(); m.places.give(all.flatMap((a) => (r() < few ? [] : [{ ...a, pos: a.pos && r() < 0.8 }])), false, m.stage > 1 || m.places.fit(at.map((_, i) => name(i)))); const s = m.places.seats(); m.lists = s.served.map(id); m.on = true;
      assert.ok(s.taken <= most.tokens && s.accounts <= most.accounts && real(m.lists) <= most.accounts, `too many: ${JSON.stringify({ seed, looks })}`); return;
    }
    m.places.give(all, !fresh || m.stage > 1, true); m.stage++;
    const s = m.places.seats(), now = new Set(s.served.map(id)), say = () => JSON.stringify({ seed, looks, most, launch, fresh }); assert.ok(now.size <= most.tokens && s.accounts <= most.accounts && real([...now]) <= most.accounts, `too many: ${say()}`);
    if (fresh) assert.ok(at.every((v, i) => v !== 2 || now.has(i)), `a start without a store: ${say()}`); else assert.ok(had.every((i) => !at[i] || now.has(i)), `lost its place: ${say()}`);
    heldPos += at.filter((v, i) => v === 2 && now.has(i)).length; if (at.some((v, i) => v && !now.has(i))) full++; m.lists = [...now]; m.on = true;
  };
  for (let step = 0; step < (big ? 60 : 200); step++) {
    t += 60 * (1 + pick(3)); const k = r(), rate = big ? 12 : 1;
    for (let j = 0; j < rate; j++) { const live = at.length, i = pick(live || 1), q = r(); if (!live || (q < 0.35 && live < 400)) { t++; make(); } else if (q < 0.75) { if (at[i] === 2) { if (r() < 0.3) at[i] = 1; } else if (t - priced[i]! <= 18 * 60) { const was = at[i]!; at[i] = 2; if (!robots.some((x) => x.places.fresh) || fit()) { if (!was) since[i] = t; } else at[i] = was; } } else if (q < 0.85) { if (at[i] === 0) { at[i] = 1; since[i] = ++t; } } else at[i] = 0; }
    const m = robots[pick(3)]!, before = feed(), runs = robots.filter((x) => x.on && x.places.fresh), loses = k >= 0.06 && k < 0.09 && m.on && !runs.length && robots.every((x) => x.on) && fit(), begins = loses ? [m] : runs, safe = new Set([...before].filter((i) => at[i] === 2 && begins.every((b) => robots.every((x) => x === b || x.lists.includes(i)))));
    if (k < 0.06) m.known.clear(); else if (loses) { m.places.held = []; m.places.fresh = true; m.stage = 1; m.known.clear(); look(m); }
    else if (k < 0.8 && (m.on || (step > pick(40) && !begins.length))) { if (m.on || fit()) look(m); } else if (m.on) for (const i of m.lists) if (r() < 0.5) m.known.add(i);
    const after = feed(); for (const i of safe) assert.ok(after.has(i), `the orders feed no longer serves it: ${JSON.stringify({ seed, step, i })}`); for (const i of after) priced[i] = t;
    over = Math.max(over, after.size / most.tokens, real([...after]) / most.accounts); assert.ok(over <= 1.5, `the feed serves more than half as many again: ${JSON.stringify({ seed, step })}`);
  }
  return { looks, full, held: heldPos, parts, over };
}
test("places: whoever has positions keeps its place, in three robots and in the orders feed: random large worlds, up to 100 tokens and 300 accounts", () => {
  const from = parts ? 1 + Math.floor((100_000 * part) / parts) : 1, to = parts ? Math.floor((100_000 * (part + 1)) / parts) : 1_500, n = { looks: 0, full: 0, held: 0, parts: 0, over: 0 }, t = Date.now(); for (let seed = from; seed <= to; seed++) { const r = large(seed); n.looks += r.looks; n.full += r.full; n.held += r.held; n.parts += r.parts; n.over = Math.max(n.over, r.over); }
  console.log(`seeds ${from} to ${to}: ${n.looks} looks, ${n.full} of them with somebody waiting, ${n.parts} without a store that saw only a part, ${n.held} times a token with positions had its place, the feed at most at ${Math.round(100 * n.over)} % of the limits of one robot, ${Date.now() - t} ms`); assert.ok(n.full > n.looks / 10 && n.held > n.looks && n.parts > 1_000);
});
test("places: only the operator takes one away: with fewer places, or a new launch market in a full house, who got theirs last leaves, with positions or not, and no launch market", () => {
  const cost = (f: string): [number, number] | undefined => (f === "t9" ? undefined : [3, 3]), awake: Awake[] = [0, 1, 2, 3].map((i) => ({ f: name(i), pos: i === 3, since: i })), start = (o: { tokens?: number; accounts?: number; first?: string[] }, held?: string[]) => { const p = new Places({ most: { tokens: o.tokens ?? 4, accounts: o.accounts ?? 12 }, first: o.first ?? [], cost }, 9); if (held) { p.held = [...held]; p.fresh = false; } p.give(awake, true); return p; };
  const before = start({}).held; assert.deepEqual(before, ["t3", "t0", "t1", "t2"]); assert.deepEqual(start({ tokens: 3 }, before).seats().served, ["t3", "t0", "t1"]); assert.deepEqual(start({ accounts: 8 }, before).seats().served, ["t3", "t0"]); assert.deepEqual(start({ first: ["t9"], accounts: 18 }, before).seats(), { served: ["t9", "t3", "t0", "t1"], taken: 4, accounts: 18 });
});
