/**
 * One way to a price, for the robots that post prices, for the orders feed and for how much may be open. DESIGN: README.md beside this file.
 *
 * Three providers, of which any ONE may do anything (lie, lag, hang, refuse). A question is always the same: ask all three for the newest slot; the second highest plus GAP is the bar; then ask for the token's pools until
 * two providers have answered with a state from the bar on. So the state is from after the question, whoever of the three lies. Two that say the same are right; else the third is asked and the middle one counts.
 * An order is such a question, and so is the look at every market each READ_MS. There is no other clock, no memory of who was late, no choice of a best provider.
 *
 * Outside of that (two providers wrong or away) the answer is: no price.
 */
import { Node, type Env, type Picture, type ProviderCfg } from "./nodes.ts";
import { More, one, Plan, says, type MarketCfg, type Says } from "./pools.ts";
import { Rooms, ROOM_MS } from "./room.ts";
export type { Env, ProviderCfg } from "./nodes.ts";
export type { MarketCfg } from "./pools.ts";
export { capOf } from "./room.ts";

export interface Price { /** USD of one token */ px: number; /** of the state used */ slot: number }
/** one reading of a market. `at`: it serves everybody who came before that; `long` pays the higher, `short` gets the lower */
export interface Reading { at: number; slot: number; px: number; long: number; short: number }
export interface Prices {
  robot(market: string, last?: { px: number; atMs: number } | null): Promise<Price | null>;
  order(market: string, side: "long" | "short"): Promise<Price | null>;
  room(market: string): number; health(): string; stop(): void;
  /** the newest reading, and every one as it comes (orders feed) */ last(market: string): Reading | undefined; onReading?: (market: string, r: Reading) => void;
  /** an order came: a reading of its own, as soon as can be */ want(market: string): void;
  /** the markets from now on */ set(markets: MarketCfg[]): void;
  /** the mean that the robot posts, and from when it is */ mean(market: string): { px: number; at: number; slot: number; low: number; high: number } | undefined;
}

/** so many slots after the second highest one: an honest provider is 0 to 3 behind (26 Dec 2026), and a trader may see a block before any provider does */
export const GAP = 6;
/** shorter than any slot: the bar cannot be reached before GAP of these */
const SLOT_MS = 200;
/** two providers so close to each other are both on the chain's slot, or the one that lies does no harm */
const NEAR = 3;
/** a look at the markets is in no hurry: it asks when the state is surely there, once and not three times */
const LOOK_MS = 2_200;
/** every market is looked at this often. A look gives a price about 2 s later */
export const READ_MS = 3_000;
/** a provider that has not said its slot by then says none */
const WORD_MS = 700;
/** two providers have different prices, and one of them may be the liar: the third has as long to say who is right as an honest one may be behind (NEAR slots of 600 ms, and the call), unless its answer is not an honest one's. Only one has an answer: the third is asked after ALONE_MS */
const THIRD_MS = 2_300, ALONE_MS = 300;
const TICK_MS = 100, /** orders that come faster than this share a question: a stranger who sends many must not use up the calls of a provider that the robots need too */ BATCH_MS = 1_000, /** a question without an answer ends */ GIVE_UP_MS = 9_000, /** a provider with few calls left goes round all markets in this time: one picture then answers all looks that wait for it */ LOOK_GIVE_UP_MS = 15_000;
/** the robots' price is the mean of the readings of 20 s; the newest one is up to 3 s old when it comes */
export const MEAN_MS = 23_000;
/** and of so many moments at least; none when the newest is older than STALE_MS */
const LEAST = 3, STALE_MS = 15_000;

interface Got { px: number; slot: number }
interface Ask { m: MarketCfg; at: number; /** one of the looks at every market, not an order: whoever sends orders must not choose the moments that the mean is made of */ look: boolean; bar?: number; /** the question that it is from */ by?: number[]; from: number; /** of each provider the first answer from the bar on */ got: (Got | undefined)[]; next: number[]; busy: boolean[]; /** when the first answer came, and since when two do not say the same */ first?: number; odd?: number; /** whose last answer cannot be an honest one's: none, not readable, or from long before the other two */ bad: boolean[]; done: (r: Reading | null) => void }

export function createPrices(env: Env, cfg: { providers: ProviderCfg[]; markets: MarketCfg[]; devnet: boolean; /** false: nobody asks for `room` here, so the depth is not read */ rooms?: boolean }): Prices {
  if (cfg.providers.length !== 3) throw new Error("three providers of three operators are needed");
  const nodes = cfg.providers.map((p, i) => new Node(`node ${i + 1}`, env, p)), plans = nodes.map(() => new Plan()), rooms = new Rooms(env, cfg.devnet);
  let markets = new Map<string, MarketCfg>(), on = true; const newest = new Map<string, Reading>(), looks = new Map<string, Reading[]>(), asks = new Set<Ask>(); let fresh: Ask[] = [], questionAt = -Infinity, turn: Promise<void> | undefined;
  const now = () => env.now();

  /** the accounts of these markets from one provider, each market in one call. `use` gets what each picture says, slot 0 = no answer, -1 = it was not asked, no call is left; a market whose accounts were not all known is asked for once more */
  const look = async (i: number, ms: MarketCfg[], deep: boolean, use: (m: MarketCfg, s: Says | undefined, slot: number) => void, /** so many of the markets, the first ones, do not wait for a call to be left */ first = 0, again = true): Promise<void> => {
    const node = nodes[i]!, plan = plans[i]!, calls: { ms: MarketCfg[]; keys: Set<string>; now: boolean }[] = [], more: MarketCfg[] = [];
    for (const [n, m] of ms.entries()) {
      const keys = plan.keys(m, deep); if (keys.length > node.most) { use(m, undefined, 0); continue; }
      const c = calls.find((x) => new Set([...x.keys, ...keys]).size <= node.most); if (c) { c.ms.push(m); keys.forEach((k) => c.keys.add(k)); } else calls.push({ ms: [m], keys: new Set(keys), now: n < first });
    }
    const make = async (c: (typeof calls)[number]) => {
      if (deep) while (on && !node.may()) await env.sleep(TICK_MS); else if (!c.now && !node.may()) { c.ms.forEach((m) => use(m, undefined, -1)); return; }
      let p: Picture; try { p = await node.picture([...c.keys]); } catch { c.ms.forEach((m) => use(m, undefined, 0)); return; }
      for (const m of c.ms) { let s: Says | undefined; try { s = says(m, p.at, plan, deep); } catch (e) { if (!(e instanceof More)) throw e; if (again) { more.push(m); continue; } } use(m, s, p.slot); }
    };
    // the depth is in no hurry: one call after the other, so that the prices have their turn
    if (deep) for (const c of calls) await make(c); else await Promise.all(calls.map(make));
    if (more.length) await look(i, more, deep, use, more.length, false);
  };

  /**
   * The bar for these asks: the second highest of three words. One is away: then the other two are honest, and it is the later one of them.
   * Looks alone ask the first two. No more than NEAR slots apart, the higher one is no lower than an honest one and hardly higher: it is the bar. Further apart: the third is asked too. One is away: the word of the other one will do.
   */
  const question = (of: Ask[]): void => {
    const said: number[] = []; let all = false, open = 0, late = false, timer = 0;
    const tell = (i: number) => { open++; void nodes[i]!.slot().then((s) => { said.push(s); }, () => {}).then(() => { open--; bar(); }); };
    const wait = () => { const n = ++timer; late = false; void env.sleep(WORD_MS).then(() => { if (n === timer) { late = true; bar(); } }); };
    const bar = () => {
      const [a, b, c] = [...said].sort((x, y) => y - x), over = late || !open; let high: number | undefined;
      if (c !== undefined) high = b; else if (b !== undefined) { if (all ? over : a! - b <= NEAR) high = a; else if (!all) { all = true; tell(2); wait(); } } else if (over && !all) high = a;
      if (high !== undefined) for (const x of of) if (x.bar === undefined || x.by === said) { x.bar = high + GAP; x.by = said; }
    };
    wait(); tell(0); tell(1); if (of.some((a) => !a.look) && nodes[2]!.may()) { all = true; tell(2); }
  };
  const end = (a: Ask, r: Reading | null) => { if (asks.delete(a)) a.done(r); };
  const settle = (a: Ask) => {
    const g = a.got.filter((x): x is Got => !!x), slot = Math.min(...g.map((x) => x.slot)), say = (px: number, long = px, short = px) => end(a, { at: a.at, slot, px, long, short });
    if (g.length === 3) return say([...g].sort((x, y) => x.px - y.px)[1]!.px);
    if (g.length === 2 && g[0]!.px === g[1]!.px) return say(g[0]!.px);
    if (g.length) a.first ??= now(); if (g.length < 2) return; a.odd ??= now(); if (!a.bad[[0, 1, 2].find((i) => !a.got[i])!] && now() - a.odd < THIRD_MS) return;
    const hi = Math.max(g[0]!.px, g[1]!.px), lo = Math.min(g[0]!.px, g[1]!.px), px = one([lo, hi], a.m.maxSpreadBps); if (px !== undefined) return say(px, hi, lo);
    // they stand on two sides of a jump: the older one is asked again
    const old = a.got.findIndex((x) => x?.slot === slot); a.got[old] = undefined; a.next[old] = now(); a.odd = undefined;
  };
  const step = () => {
    const t = now();
    // one question for all that have no bar yet: it holds for those who came earlier too. A provider that refuses now and then is so asked again, and never more than once in BATCH_MS for orders
    const open = [...asks].filter((a) => a.bar === undefined), hurry = [...open, ...fresh].some((a) => !a.look);
    if (hurry ? t - questionAt >= BATCH_MS : fresh.length) { if (hurry) questionAt = t; for (const a of fresh) { a.at = t; a.from = t + (a.look ? LOOK_MS : GAP * SLOT_MS); asks.add(a); } open.push(...fresh); fresh = []; question(open); }
    for (const a of asks) if (t - a.at > (a.look ? LOOK_GIVE_UP_MS : GIVE_UP_MS)) end(a, null); else settle(a);
    nodes.forEach((_, i) => {
      // an order asks all three, it is in a hurry (while the third has calls left). A look asks the third only where the first two do not do: they differ, or one of them has nothing
      const due = [...asks].filter((a) => a.bar !== undefined && t >= a.from && !a.got[i] && !a.busy[i] && (i < 2 || (!a.look && nodes[i]!.may()) || a.odd !== undefined || (a.first !== undefined && t - a.first >= ALONE_MS))); if (!due.some((a) => t >= a.next[i]!)) return; // (one picture serves all that wait)
      for (const a of due) a.busy[i] = true;
      // orders first, then the market that has waited longest
      const age = (a: Ask) => (a.look ? newest.get(a.m.id)?.at ?? 0 : -1), of = [...new Map(due.sort((a, b) => age(a) - age(b)).map((a) => [a.m.id, a.m])).values()], first = new Set(due.filter((a) => !a.look).map((a) => a.m.id)).size;
      void look(i, of, false, (m, s, slot) => {
        for (const a of due) if (a.m.id === m.id) {
          a.busy[i] = false; if (s?.px !== undefined && slot >= a.bar!) { a.got[i] = { px: s.px, slot }; settle(a); continue; }
          const of = a.got.filter((x): x is Got => !!x); if (slot >= 0) a.bad[i] = !s || (of.length === 2 && slot < Math.min(...of.map((x) => x.slot)) - GAP);
          a.next[i] = now() + (slot < 0 ? TICK_MS : Math.min(a.odd === undefined ? 1_000 : 3 * TICK_MS, Math.max(TICK_MS, slot ? (a.bar! - slot) * SLOT_MS : 3 * TICK_MS)));
        }
      }, first);
    });
  };
  const run = () => { turn ??= (async () => { while (on && (asks.size || fresh.length)) { step(); await env.sleep(TICK_MS); } turn = undefined; })(); };
  const ask = (m: MarketCfg, look: boolean) => new Promise<Reading | null>((done) => {
    fresh.push({ m, at: 0, from: 0, look, got: [], next: [0, 0, 0], busy: [], bad: [], done: (r) => {
      const l = newest.get(m.id); if (r && markets.has(m.id) && !(l && l.at >= r.at)) { newest.set(m.id, r); if (look) looks.set(m.id, [...(looks.get(m.id) ?? []).filter((x) => r.at - x.at < MEAN_MS), r]); prices.onReading?.(m.id, r); }
      done(r);
    } }); run();
  });

  const every = (ms: number, f: () => void) => void (async () => { while (on) { f(); await env.sleep(ms); } })();
  let reading = false;
  const depths = () => { for (const m of markets.values()) rooms.tick(m); if (reading) return; reading = true; const got = new Map<string, (Says | undefined)[]>();
    const ms = [...markets.values()], use = (i: number) => (m: MarketCfg, s: Says | undefined) => { let g = got.get(m.id); if (!g) got.set(m.id, (g = [])); g[i] = s; };
    void Promise.all([0, 1].map((i) => look(i, ms, true, use(i)))).then(async () => {
      const odd = ms.filter((m) => !rooms.read(m, got.get(m.id) ?? [])); if (odd.length) { await look(2, odd, true, use(2)); odd.forEach((m) => rooms.read(m, got.get(m.id) ?? [])); } rooms.save();
    }).finally(() => { reading = false; });
  };

  const prices: Prices = {
    set(ms) { markets = new Map(ms.map((m) => [m.id, m])); for (const k of [...newest.keys()]) if (!markets.has(k)) { newest.delete(k); looks.delete(k); } },
    async robot(id) { const r = prices.mean(id); return r ? { px: r.px, slot: r.slot } : null; },
    mean(id) { let was = -Infinity; const all = (looks.get(id) ?? []).filter((x) => now() - x.at <= MEAN_MS), n = all.at(-1), of = all.filter((x) => { const other = x.slot - was >= NEAR; if (other) was = x.slot; return other; }); // (a picture that answered several looks counts once)
      return !n || now() - n.at > STALE_MS || of.length < LEAST ? undefined : { px: of.reduce((s, x) => s + x.px, 0) / of.length, at: n.at, slot: n.slot, low: Math.min(...of.map((x) => x.px)), high: Math.max(...of.map((x) => x.px)) }; },
    async order(id, side) { const m = markets.get(id), r = m ? await ask(m, false) : null; return r ? { px: r[side], slot: r.slot } : null; },
    want(id) { const m = markets.get(id); if (m && !fresh.some((a) => a.m.id === id && !a.look)) void ask(m, false); },
    last: (id) => newest.get(id), room: (id) => rooms.room(id),
    health: () => JSON.stringify({ nodes: nodes.map((n) => ({ name: n.name, ok: n.ok, failed: n.failed, code: n.code })), markets: Object.fromEntries([...markets.keys()].map((k) => { const l = prices.last(k); return [k, { ageMs: l ? Math.round(now() - l.at) : null, room: Math.floor(rooms.room(k)) }]; })) }),
    stop() { on = false; for (const a of [...asks, ...fresh]) { asks.delete(a); a.done(null); } fresh = []; },
  };
  prices.set(cfg.markets);
  every(READ_MS, () => { for (const m of markets.values()) if (!fresh.some((a) => a.m.id === m.id && a.look)) void ask(m, true); });
  if (cfg.rooms !== false) every(ROOM_MS, depths);
  return prices;
}
