/**
 * The most that may be open on one side of a market: so little that to push the token's pools costs more than it brings (pm-cost-0126, Pack A). Nothing else protects a token whose pools somebody can push.
 * It follows the LEAST depth of the last hour that two providers confirmed: it falls at once and rises by a tenth an hour, so money that is only there for a while makes no room.
 */
import type { Env } from "./nodes.ts";
import type { MarketCfg, Says } from "./pools.ts";

/** how often the depth is read */
export const ROOM_MS = 60_000;
export const MOST_USD = 20_000, DEPTH_SHARE = 0.0011, VOLUME_SHARE = 0.0005, FULL_FEE_BP = 25;
/** where the money is not real a market can always be tried out */
export const DEVNET_LEAST_USD = 200;
const HOUR = 3_600_000, RISE = 0.1, /** two providers read a moment apart */ NEAR = 1.05;

/** `depthUsd`: both sides of the pools, within a quarter of the price. `feeBp`: the lowest fee of them; more than 25 bp does not count for more */
export function capOf(depthUsd: number, feeBp: number, dexVol24hUsd: number): number {
  const n = DEPTH_SHARE * Math.min(1, feeBp / FULL_FEE_BP) * depthUsd + VOLUME_SHARE * dexVol24hUsd; return n > 0 && Number.isFinite(n) ? Math.min(MOST_USD, n) : 0;
}

interface Room { /** what may be open */ v: number; /** until when it has risen */ t: number; /** the least cap of each minute of the last hour */ low: [minute: number, cap: number][] }
export class Rooms {
  private of = new Map<string, Room>();
  constructor(private env: Env, private devnet: boolean) {
    // what is not of this form is as if it were not there: the room starts from nothing
    try { const j = JSON.parse(env.store.get() ?? "{}") as Record<string, Room>; for (const [k, r] of Object.entries(j)) if (num(r?.v) && num(r.t) && r.t <= env.now() && Array.isArray(r.low) && r.low.every((x) => num(x?.[0]) && num(x[1]))) this.of.set(k, { v: r.v, t: env.now(), low: r.low }); } catch { /* the same */ }
  }
  private low(r: Room): number | undefined { const from = this.env.now() / ROOM_MS - 60; r.low = r.low.filter(([m]) => m >= from); return r.low.length ? Math.min(...r.low.map(([, c]) => c)) : undefined; }
  /** what the providers say of the depth now. true = two of them agree on it, or nothing more can be known; an answer that nobody confirms changes nothing */
  read(m: MarketCfg, got: (Says | undefined)[]): boolean {
    const caps = got.filter((x): x is Says => !!x).map((x) => capOf(x.depth, x.feeBp, m.dexVol24hUsd)).sort((a, b) => a - b), n = caps.length;
    const cap = n === 3 ? caps[1] : n === 2 && caps[1]! <= caps[0]! * NEAR ? caps[0] : undefined; if (cap === undefined) return got.length === 3;
    let r = this.of.get(m.id); if (!r) this.of.set(m.id, (r = { v: 0, t: this.env.now(), low: [] }));
    const minute = Math.floor(this.env.now() / ROOM_MS), l = r.low.at(-1); if (l?.[0] === minute) l[1] = Math.min(l[1], cap); else r.low.push([minute, cap]);
    r.v = Math.min(r.v, this.low(r)!); return true; // (it falls here; it rises in `now`)
  }
  /** what it is by now: a tenth of what it may be, an hour. Time in which nobody looked does not count */
  private now(r: Room): number { const low = this.low(r); return low === undefined ? 0 : Math.min(low, r.v + (RISE * low * Math.min(this.env.now() - r.t, 2 * ROOM_MS)) / HOUR); }
  /** once in ROOM_MS */
  tick(m: MarketCfg): void { const r = this.of.get(m.id); if (r) { r.v = this.now(r); r.t = this.env.now(); } }
  save(): void { try { this.env.store.set(JSON.stringify(Object.fromEntries(this.of))); } catch { this.env.log("room: not written"); } }
  room(id: string): number { const r = this.of.get(id), v = r ? this.now(r) : 0; return this.devnet ? Math.max(DEVNET_LEAST_USD, v) : v; }
}
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
