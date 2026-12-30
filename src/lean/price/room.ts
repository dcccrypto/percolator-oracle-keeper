/**
 * What may be open on one side of a market when somebody opens there. A position from before is not bound by it, and it is no bound on what somebody wins who pushes the price in the token's pools: README, "What it does not bind".
 * It follows the LEAST depth of the last hour that holds whichever provider is struck out: it falls at once and rises by a tenth an hour, so money that is only there for a while makes no room. Not known: no room.
 */
import type { Env } from "./nodes.ts";
import type { MarketCfg, Says } from "./pools.ts";
import { strike } from "./strike.ts";

/** how often the depth is read */
export const ROOM_MS = 60_000;
export const MOST_USD = 20_000, DEPTH_SHARE = 0.0011, VOLUME_SHARE = 0.0005, FULL_FEE_BP = 25;
/** where the money is not real a market can always be tried out */
export const DEVNET_LEAST_USD = 200;
const HOUR = 3_600_000, RISE = 0.1, /** two providers read a moment apart */ NEAR = 1.05;

/**
 * The four numbers that money which is not real may set otherwise: `share` of the depth, the ceiling `most`, the floor `least`, and the warm-up `rise` (of the limit, an hour; Infinity: none, the limit is what is seen now).
 * `fullFeeBp`: a pool with a lower fee counts for less; 0: it counts in full. On mainnet they are the reviewed ones and nothing changes them (`limitsOf`).
 */
export interface Limits { share: number; most: number; least: number; rise: number; fullFeeBp: number }
export const REVIEWED: Readonly<Limits> = Object.freeze({ share: DEPTH_SHARE, most: MOST_USD, least: 0, rise: RISE, fullFeeBp: FULL_FEE_BP });
/** what money that is not real gets when nothing is set: the room of before lean/price */
export const DEVNET_ROOM: Readonly<Limits> = Object.freeze({ share: 0.1, most: Infinity, least: DEVNET_LEAST_USD, rise: Infinity, fullFeeBp: 0 });
export const limitsOf = (devnet: boolean, set: Partial<Limits> = {}): Readonly<Limits> => (devnet ? { ...REVIEWED, least: DEVNET_LEAST_USD, ...set } : REVIEWED);

/**
 * What was traded in 24 hours adds this many times what the depth that is THERE gives, at the most. It is a sign that others would trade against a push, but it stays for a day when the money has left, and anybody can make it with himself.
 * 1, not more: then no room grows when the deepest of three pools is emptied (what counts halves at the least), and of the recorded tokens hardly one has less for it. When it is made only as small as the two others, more of the
 * volume counts for them, and the room can grow: to twice what the depth of the two gives, never past it, as with volume that somebody makes himself.
 */
export const VOLUME_MOST = 1;
/** `depthUsd`: both sides of the pools, within a quarter of the price. `feeBp`: the lowest fee of them; more than 25 bp does not count for more. Volume counts by the fee that it paid too: a dollar of fees makes 20 cents of room (where no fee is weighed, `fullFeeBp` 0, more) */
export function capOf(depthUsd: number, feeBp: number, dexVol24hUsd: number, l: Readonly<Limits> = REVIEWED): number {
  const fee = l.fullFeeBp > 0 ? Math.min(1, feeBp / l.fullFeeBp) : 1, own = l.share * fee * depthUsd, n = own + Math.min(VOLUME_MOST * own, VOLUME_SHARE * fee * dexVol24hUsd); return n > 0 && Number.isFinite(n) ? Math.min(l.most, n) : 0;
}

/** a word on the depth counts for this long: a reading may fail once */
const WORD_MS = 2.2 * ROOM_MS;
interface Room {
  /** what may be open, and until when it has risen */ v: number; t: number; /** the least cap of each minute of the last hour */ low: [minute: number, cap: number][];
  /** of each provider the last word on what the depth allows, and when */ words: ({ cap: number; t: number } | null)[];
}
export class Rooms {
  private of = new Map<string, Room>();
  private l: Readonly<Limits>;
  /** what the memory was made under: the chain, whether its money is real, and the limits. A memory with another mark, or with none, is not taken: the room starts from nothing */
  private mark: string;
  /** the rule that the words of the memory were worked out by: those of another one do not count, the room does (it follows the first new words down) */
  private rule = 2;
  constructor(private env: Env, devnet: boolean, set?: Partial<Limits>, chain = "", /** what else is kept on the one disk; it is of the providers, so it does not belong to a mark */ private more?: { get(): unknown; set(x: unknown): void }) {
    this.l = limitsOf(devnet, set); this.mark = [chain, devnet, ...Object.values(this.l)].join(" ");
    // what is not of this form is as if it were not there: the room starts from nothing
    const past = (x: unknown) => num(x) && x <= env.now(); try { const s = JSON.parse(env.store.get() ?? "{}") as { mark?: unknown; rule?: unknown; more?: unknown; rooms?: Record<string, Room> }; more?.set(s.more); for (const [k, r] of Object.entries((s.mark === this.mark && s.rooms) || {})) if (num(r?.v) && past(r.t) && Array.isArray(r.low) && r.low.every((x) => num(x?.[0]) && num(x[1])) && Array.isArray(r.words) && r.words.every((x) => !x || (num(x.cap) && past(x.t)))) this.of.set(k, { ...r, t: env.now(), ...(s.rule === this.rule ? {} : { words: [] }) }); } catch { /* the same */ }
  }
  /** what one picture of provider i says of the depth */
  say(m: MarketCfg, i: number, s: Says | undefined): void {
    if (!s) return; const t = this.env.now(); let r = this.of.get(m.id); if (!r) this.of.set(m.id, (r = { v: 0, t, low: [], words: [] })); r.words[i] = { cap: capOf(s.depth, s.feeBp, m.dexVol24hUsd * s.share, this.l), t };
  }
  /** the most that holds whichever provider is struck out. `sure`: one that is wrong could not have made it so low alone */
  private cap(r: Room, ahead = 0): { cap: number; sure: boolean } | undefined {
    const said = [0, 1, 2].map((i) => { const x = r.words[i]; return x && this.env.now() + ahead - x.t < WORD_MS ? [x.cap] : []; }), s = strike(said); return s && { cap: s.hi, sure: s.lo <= s.hi * NEAR };
  }
  /** will it still be known when the depth is read again, or is one more provider needed? */
  sure(id: string): boolean { const r = this.of.get(id); return !!r && !!this.cap(r, ROOM_MS)?.sure; }
  /** its pools are others now */
  forget(id: string): void { this.of.delete(id); }
  /** once in ROOM_MS. Only a minute that is sure is remembered, and only in one it rises: by a tenth of what it may be, an hour. Not while the chain stands (`goes`): nobody could take his money out then */
  minute(ids: string[], goes = true): void {
    const t = this.env.now(), minute = Math.floor(t / ROOM_MS);
    for (const id of ids) {
      const r = this.of.get(id); if (!r) continue; const c = this.cap(r), since = goes ? Math.min(t - r.t, 2 * ROOM_MS) : 0; r.t = t; if (!c?.sure) continue;
      r.low = r.low.filter(([m]) => m > minute - 60); if (!r.low.length) r.v = 0; /* an hour of not knowing: from nothing again */ r.low.push([minute, c.cap]); const low = Math.min(...r.low.map(([, x]) => x)); r.v = this.l.rise === Infinity ? low : Math.min(low, r.v + (this.l.rise * low * since) / HOUR);
    }
    this.save();
  }
  private written = true;
  save(): void {
    const was = this.written; this.written = true; try { this.env.store.set(JSON.stringify({ mark: this.mark, rule: this.rule, ...(this.more ? { more: this.more.get() } : {}), rooms: Object.fromEntries(this.of) })); } catch { this.written = false; if (was) this.env.log("room: not written"); }
  }
  /** what holds NOW: a word that is too old by then has gone, whenever the last minute was worked out */
  room(id: string): number { const r = this.of.get(id), c = r && this.cap(r), v = c ? (this.l.rise === Infinity ? c.cap : Math.min(r.v, c.cap)) : 0; return Math.max(this.l.least, v); }
}
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
