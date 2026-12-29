/**
 * The three providers. Everything they say goes through here, and nothing of it but numbers and account bytes goes on: a text of theirs may quote the key that it was asked with, so an error is a code.
 */
export interface Env {
  now(): number; sleep(ms: number): Promise<void>; fetch: typeof fetch; log(line: string): void;
  /** the only disk; a restart may find it empty */ store: { get(): string | undefined; set(v: string): void };
}
export interface ProviderCfg { url: string; headers?: Record<string, string>; /** accounts in a call; 100 when left out */ maxAccounts?: number; /** calls that this process may make, whoever waits; no limit when left out */ callsPerSecond?: number }
export interface Account { owner: string; data: Buffer }
/** one answer: the slot of the state, and the accounts in it (null = not there). `steady`: its chain has not just stood still (STEADY), so prices may be made of it */
export interface Picture { slot: number; at: Map<string, Account | null>; steady: boolean }

/**
 * After a stop of the chain the pools still have the prices of before it, for as long as nobody has traded in them. So what a provider shows counts by how long its chain has been going again: STEADY for a price at all, SETTLED for
 * openings (README, "After a stop of the chain"). `slots`: so many it must have made, within `ms`: a short stop changes nothing, and after a longer one the wait ends with the slots, whatever the pools do.
 * Each provider is judged by its own slots alone, so a wrong one can neither free nor stop another; for openings two must have made them, and silence is no vote. `again`: how often we ask when a block was, where we have not seen it ourselves
 */
export interface Going { slots: number; ms: number; again: number }
export const STEADY: Going = { slots: 150, ms: 130_000, again: 1_000 }, SETTLED: Going = { slots: 1_500, ms: 1_200_000, again: 10_000 };
/** and so often, while its last answer is good enough: what it says then takes the place of what it said while it was wrong */
const RENEW_MS = 120_000;
/** a chain that is slower than STEADY has prices too, when it made its slots without a break and no longer ago than this (2.2 s a slot): so that everybody can close. Nobody opens at them (index.ts) */
const SLOW: Going = { ...STEADY, ms: 330_000 };
/** a provider that has shown nothing for so long says nothing of now */
const SILENT_MS = 20_000;
/** a chain without a new slot for so long had a break */
const BREAK_MS = 30_000;
/** a slot takes at least this long: numbers that come faster are a leap of the slot number, and no progress. (EARLY: so many more may come, as answers are not equally old) */
const FAST_MS = 180, EARLY = 4;
/** no new slot for so long: the chain may stand, and how long ago it went on we know only as of the last time that we heard the old slot, but no more than this. (After a break, and when we begin, the first new ones do not count at all) */
const QUIET_MS = 5_000;
/** an answer that is so many slots old is late; an older one takes back what was said since */
const LATE = 32;

/** a call that has no answer by then has none */
const CALL_MS = 1_500;
/** after "too many calls" a provider is left alone for as long as it says, but for no less and no more than this: api.mainnet-beta says 10 s, and stays shut for whoever asks it in them (26 Dec 2026) */
export const REST_MS = 700, MOST_REST_MS = 10_000;
/** unused calls are kept, but no more than these */
export const BURST = 3;
/** the most text that is read for an account (the largest that is asked for has 10,240 bytes, in base64 and with its frame), and for what is around them */
const ACCOUNT_CHARS = 16_000, FRAME_CHARS = 1_000;

class Refused extends Error { constructor(readonly code: number, readonly restMs = 0) { super(`code ${code}`); } }
/** the text of an answer, unpacked no further than it may be long: a small packed one can be of any size */
async function text(r: Response, most: number): Promise<string> {
  const from = r.body?.getReader(), parts: Uint8Array[] = []; let n = 0;
  for (;;) { const x = await from?.read(); if (!x || x.done) return Buffer.concat(parts).toString("utf8"); n += x.value.length; if (n > most) throw new Refused(3); parts.push(x.value); }
}

export class Node {
  ok = 0; failed = 0; /** of the last failure: the HTTP status, the number of a JSON-RPC error, 1 = no answer in time, 2 = not an answer, 3 = too long */ code = 0;
  /** what we have seen of its chain, once a second: its newest slot, and how many it has made since we began (a leap of the number adds none). When it stands, the first and the last moment of that */
  private seen: { t: number; slot: number; made: number }[] = []; /** the same now */ private made = 0; /** when it had its last new slot */ private moved = -Infinity; /** `made` at the end of the last break */ private from = 0;
  /** and what it says of the time before: when it had made so many. Its next answer takes the place of this one */ private dated = new Map<Going, { t: number; made: number }>();
  private dating = new Map<Going, Promise<void>>(); private datedAt = new Map<Going, number>(); private says = false; private heardAt: number;
  private restUntil = -Infinity; private left = 0; private filledAt: number; private full = false;
  /** (it starts with none kept and asks only when they are all there: a process that starts again and again makes no more calls than one that runs) */
  constructor(readonly name: string, private env: Env, private cfg: ProviderCfg, /** which of the two anybody asks for here */ private rules: Going[] = [STEADY, SETTLED]) { this.filledAt = this.heardAt = env.now(); }
  get most(): number { return this.cfg.maxAccounts ?? 100; }
  get limited(): boolean { return this.cfg.callsPerSecond !== undefined; }
  /** may it be asked `n` times now? Whoever asks looks here first: the limit holds for orders too */
  may(n = 1): boolean {
    const t = this.env.now(), rate = this.cfg.callsPerSecond; if (t < this.restUntil) return false; if (rate === undefined) return true;
    this.left = Math.min(BURST, this.left + (Math.max(0, t - this.filledAt) / 1_000) * rate); this.filledAt = t; this.full ||= this.left >= BURST; return this.full && this.left >= n;
  }

  private async call(method: string, params: unknown[], most: number): Promise<unknown> {
    const { env, cfg } = this, stop = new AbortController(); this.left--;
    try {
      const ask = (async () => {
        const r = await env.fetch(cfg.url, { method: "POST", headers: { "content-type": "application/json", ...cfg.headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: stop.signal });
        if (!r.ok) throw new Refused(r.status, 1_000 * (Number(r.headers.get("retry-after")) || 0));
        const j = JSON.parse(await text(r, most)) as { result?: unknown; error?: { code?: unknown } } | null;
        if (j?.error) throw new Refused(Number.isSafeInteger(j.error.code) ? (j.error.code as number) : 2);
        return j?.result;
      })();
      const got = await Promise.race([ask, env.sleep(CALL_MS).then(() => { throw new Refused(1); })]);
      this.ok++; return got;
    } catch (e) {
      stop.abort(); // nothing more of it is read
      this.failed++; this.code = e instanceof Refused ? e.code : 2; if (this.code === 429) this.restUntil = env.now() + Math.min(MOST_REST_MS, Math.max(REST_MS, e instanceof Refused ? e.restMs : 0));
      throw new Refused(this.code);
    }
  }

  /** the newest slot that it knows of */
  async slot(): Promise<number> { const s = await this.call("getSlot", [{ commitment: "processed" }], FRAME_CHARS); return isSlot(s) ? s : this.bad(); }

  /** the last moment at which we saw it have so many or fewer, and the first at which it had more */
  private around(made: number) { const i = this.seen.findIndex((x) => x.made > made); return [i < 0 ? this.seen.at(-1) : this.seen[i - 1], this.seen[i]] as const; }
  /** when did its chain have all but its last `slots`? What it says itself counts only where it fits between what we have seen */
  private since(g: Going): number { const made = this.made - g.slots, [lo, hi] = this.around(made), own = lo?.t ?? -Infinity, said = this.dated.get(g); return said && hi && said.made <= made && said.t >= own && said.t <= hi.t ? said.t : own; }
  /** has it made them within `ms`? (either way: our clock may jump) */
  going(g: Going, ms = g.ms): boolean { return Math.abs(this.env.now() - this.since(g)) <= ms; }
  /** until when that is true, if we hear no more of it: a silent one loses it by itself, and one that we have not heard never had it */
  until(g: Going): number { return this.since(g) + g.ms; }
  /** a price of it is only one of a slow chain, or of one that stands again and again */
  slow(): boolean { return !this.going(STEADY) && this.made - this.from >= SLOW.slots && Math.abs(this.env.now() - this.moved) <= BREAK_MS && this.going(SLOW); }
  /** we hear it, and soon it will be no more than slow: then two others are needed for openings (at up to 600 ms a slot 40 s are left all the time) */
  ebbs(): boolean { return Math.abs(this.env.now() - this.heardAt) <= SILENT_MS && this.until(STEADY) - this.env.now() < BREAK_MS; }
  /** it has just shown that its chain has not (who shows nothing says nothing): for the health text */
  stood(g: Going): boolean { return this.seen.length > 0 && Math.abs(this.env.now() - this.heardAt) <= SILENT_MS && !this.going(g) && !(g === STEADY && this.slow()); }
  /** nobody else has asked it for a while (or we have only begun, and its next slot is the first that counts): which slot is it at? */
  async hear(): Promise<void> { const t = this.env.now(); if ((this.made && Math.abs(t - this.heardAt) < SILENT_MS / 2) || !this.may()) return; const s = await this.call("getSlot", [{ commitment: "confirmed" }], FRAME_CHARS).catch(() => undefined); if (isSlot(s)) await this.steady(s); }
  /** What we have not seen ourselves (we have just started) the time of that block says, or of one of the two before it: a slot may have no block, and a call may be refused. Who does not say it is not believed until we have seen it */
  private date(g: Going): Promise<void> | undefined {
    const t = this.env.now(); if (this.dating.has(g) || Math.abs(t - (this.datedAt.get(g) ?? -Infinity)) < (this.going(g, g.ms - 6 * g.again) ? RENEW_MS : g.again)) return this.dating.get(g); this.datedAt.set(g, t);
    const asked = (async () => {
      for (let i = 0; i < 3; i++) {
        // (a limited one: it has the next call, as before it is known there is no price, or no opening)
        for (; !this.may(); await this.env.sleep(100)) if (this.env.now() - t > MOST_REST_MS) return;
        const made = this.made - g.slots - i, hi = this.around(made)[1]; if (!hi) return; const before = hi.made - made;
        const x = await this.call("getBlockTime", [hi.slot - before], FRAME_CHARS).catch(() => undefined); if (!isSlot(x)) continue;
        // (so many slots take their time: else the number leapt while we did not look)
        this.says = true; if (this.seen.includes(hi) && hi.t - x * 1_000 >= before * FAST_MS) this.dated.set(g, { t: x * 1_000, made }); else this.dated.delete(g); return;
      }
    })().finally(() => { this.dating.delete(g); }); this.dating.set(g, asked); return asked;
  }
  private async steady(slot: number): Promise<boolean> {
    const t = this.env.now(); this.heardAt = t; if (slot < (this.seen.at(-1)?.slot ?? 0) - LATE) this.seen = this.seen.filter((x) => x.slot <= slot);
    const last = this.seen.at(-1), ago = last ? Math.abs(t - last.t) : Infinity;
    if (!last || ago > STEADY.ms) { this.seen = [{ t, slot, made: 0 }]; this.dated.clear(); this.moved = -Infinity; this.made = this.from = 0; } // we begin, or have not heard it for too long; how long this slot has been there is not known
    else if (slot >= last.slot) {
      const n = slot - last.slot, stands = last.t - this.moved, leap = stands > BREAK_MS || n > (stands > QUIET_MS ? Math.min(ago, QUIET_MS) : ago) / FAST_MS + EARLY; this.made = last.made + (leap ? 0 : n);
      if (n) { if (Math.abs(t - this.moved) > BREAK_MS) this.from = this.made; this.moved = t; }
      if (!n && this.seen.at(-2)?.slot === slot) last.t = t; else if ((n && leap) || ago >= 1_000) this.seen = [...this.seen.filter((_, i, all) => Math.abs(t - (all[i + 1]?.t ?? t)) <= SETTLED.ms), { t, slot, made: this.made }];
    }
    // STEADY first: who does not say when that block was does not say it of an older one, and is not asked. Nor is anybody asked what we have seen ourselves, to 10 s. While the last answer is good enough nobody waits for the next
    for (const g of this.rules) { const [lo, hi] = this.around(this.made - g.slots), own = lo?.t ?? -Infinity; if ((g === STEADY || this.says) && hi && Math.abs(t - hi.t) <= g.ms && Math.abs(t - own) > g.ms && Math.abs(hi.t - own) > 10_000) { const asked = this.date(g); if (!this.going(g)) await asked; } }
    return this.going(STEADY) || this.slow();
  }

  /** these accounts, all of one moment */
  async picture(keys: string[]): Promise<Picture> {
    const r = (await this.call("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }], FRAME_CHARS + keys.length * ACCOUNT_CHARS)) as { context?: { slot?: unknown }; value?: unknown } | undefined;
    const slot = r?.context?.slot, v = r?.value; if (!isSlot(slot) || !Array.isArray(v) || v.length !== keys.length) return this.bad();
    const steady = await this.steady(slot);
    return { slot, steady, at: new Map(keys.map((k, i) => { const a = v[i]; if (a === null) return [k, null]; if (typeof a?.owner !== "string" || typeof a?.data?.[0] !== "string") return this.bad(); return [k, { owner: a.owner, data: Buffer.from(a.data[0], "base64") }]; })) };
  }
  private bad(): never { this.failed++; this.code = 2; throw new Refused(2); }
}
const isSlot = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
