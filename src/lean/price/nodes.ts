/**
 * The three providers. Everything they say goes through here, and nothing of it but numbers and account bytes goes on: a text of theirs may quote the key that it was asked with, so an error is a code.
 */
export interface Env {
  now(): number; sleep(ms: number): Promise<void>; fetch: typeof fetch; log(line: string): void;
  /** the only disk; a restart may find it empty */ store: { get(): string | undefined; set(v: string): void };
}
export interface ProviderCfg { url: string; headers?: Record<string, string>; /** accounts in a call; 100 when left out */ maxAccounts?: number; /** calls that this process may make, whoever waits; no limit when left out */ callsPerSecond?: number }
export interface Account { owner: string; data: Buffer }
/** one answer: the slot of the state, and the accounts in it (null = not there) */
export interface Picture { slot: number; at: Map<string, Account | null> }

/** a call that has no answer by then has none */
const CALL_MS = 1_500;
/** after "too many calls" a provider is left alone for as long as it says, but for no less and no more than this: api.mainnet-beta says 10 s, and stays shut for whoever asks it in them (26 Dec 2026) */
export const REST_MS = 700, MOST_REST_MS = 10_000;
/** unused calls are kept, but no more than these */
export const BURST = 3;
/** the most text that is read for an account (the largest that is asked for has 10,240 bytes, in base64 and with its frame), and for what is around them */
const ACCOUNT_CHARS = 16_000, FRAME_CHARS = 1_000;

/**
 * After a stop of the chain the pools have the prices of before it until somebody trades in them (SOL 20 % up: $725.80 of a $10,000 pool, scripts/halt-figures.ts). So a provider whose newest slot has risen by less than one in SLOW_MS
 * over WATCH_MS or more shows a chain that stands, and what it says of prices does not count until QUIET_MS after the first answer that shows it going again. A slow chain
 * (2 s a slot) and a stop of less than some 28 s change nothing; from there to a minute it can count as one, by how fast the slots are and how often it was asked.
 *
 * A stop that nobody saw counts too. A higher slot than any before says only that the chain went on at some time since the answer before it. So the longest that it can have stood is from the last answer but the newest that
 * showed nothing new, and if that is WATCH_MS or more, it is as after a stop. So it does not matter why nothing was heard: ours was not running, the provider was silent or not asked, nothing is remembered.
 *
 * What is new. A node that was started again in the stop, or was away or behind, shows old slots and climbs. So a number at or below the newest that this provider ever named is nothing new, however long ago that was. And one that is not above a slot
 * at which another provider stands, or stood and has named nothing less since, is from before that stop, new to this one or not (but for a slot that the other one reached by a leap that nobody has confirmed, as that can be an error): while that is so it does not count, and for QUIET_MS after. (It takes from nobody who is above it, and all are as soon as the chain goes on.)
 *
 * What is an error. A provider that names far too high a number and is right again would have nothing new for as long as that number is ahead. By its own answers that is the same as a node that was behind, caught up and starts again in a stop. The others tell
 * them apart: all that were heard in the last minute name far less now, and one of them that counts, and is above where the third stood, never named as much. Then the number is struck out, and it goes on from those of before it.
 */
export const WATCH_MS = 60_000, SLOW_MS = 4_000, QUIET_MS = 60_000;
/** no chain makes its slots faster: a number that is higher than that allows, and SOME, is a leap: of the chain, of a node that was behind, or an error */
const FASTEST_MS = 150, SOME = 30;
/** nobody is held to a slot at which another one stood when it is so many ahead or more: no node that catches up is so far behind, it is an error */
const DEEP = 10_000;
/** what is kept of a provider over a restart of ours: slots that it named and when, the newest of them, and when it stood last */
export interface Memory { seen: [t: number, top: number][]; /** the same, from before a leap that no other provider has confirmed */ before?: [t: number, top: number][]; /** the newest slot at which it was seen to stand */ on?: number; stoodAt: number | null; stands: boolean; /** when it answered last, and up to when its chain surely went on */ heardAt: number | null; wentAt: number | null }

class Refused extends Error { constructor(readonly code: number, readonly restMs = 0) { super(`code ${code}`); } }
/** the text of an answer, unpacked no further than it may be long: a small packed one can be of any size */
async function text(r: Response, most: number): Promise<string> {
  const from = r.body?.getReader(), parts: Uint8Array[] = []; let n = 0;
  for (;;) { const x = await from?.read(); if (!x || x.done) return Buffer.concat(parts).toString("utf8"); n += x.value.length; if (n > most) throw new Refused(3); parts.push(x.value); }
}

export class Node {
  ok = 0; failed = 0; /** of the last failure: the HTTP status, the number of a JSON-RPC error, 1 = no answer in time, 2 = not an answer, 3 = too long */ code = 0;
  private restUntil = -Infinity; private left = 0; private filledAt: number; private full = false;
  /** (it starts with none kept and asks only when they are all there: a process that starts again and again makes no more calls than one that runs) */
  constructor(readonly name: string, private env: Env, private cfg: ProviderCfg, /** the other providers */ private others: () => readonly Node[] = () => []) { this.filledAt = env.now(); }
  /** the highest slot that it had named by then, every few seconds; the first is WATCH_MS old, when there is one so old */ private seen: Memory["seen"] = []; private before?: Memory["seen"]; private stoodAt = -Infinity; /** by what it said last */ stands = false; private on = 0; /** the last slot that it named */ private said = 0; /** its last answer */ heardAt = -Infinity; /** the answer before the last one that named a higher slot than all before: its chain has gone on since then */ private wentAt = -Infinity;
  private hear(slot: number): number {
    const t = this.env.now(), others = this.others(), near = others.filter((o) => t - o.heardAt < WATCH_MS), last = this.seen.at(-1);
    /** the most that a chain can have by now that was at `n` then */ const reach = (n: number, at: number) => n + Math.max(0, t - at) / FASTEST_MS + SOME, leaps = (x: [number, number]) => slot > reach(x[1], x[0]);
    if (last && t < last[0] - 3_000) { this.seen = [[t, last[1]]]; this.before = undefined; this.heardAt = this.wentAt = -Infinity; } // our clock was set back: when anything was is not known, but what was named is
    else if (last) {
      if (this.before && near.some((o) => reach(o.top, o.heardAt) >= last[1])) this.before = undefined; // another one has named as much: no error
      const low = this.before?.at(-1), error = (n: number) => (others.length ? near.some((o) => !o.stood && reach(o.top, o.heardAt) < n && others.every((p) => p === o || !p.stands || !!p.before || p.top <= o.top)) && near.every((o) => reach(o.said, o.heardAt) < n) : !!this.before); // (with no others at all its own leap must do)
      if (leaps(last)) { if (!low || this.seen[0]![0] > low[0]) this.before = this.seen.map((x) => [...x]); }
      else if (!low || !leaps(low)) while (slot < this.top - SOME && error(this.top)) { this.seen = this.before ?? []; this.before = undefined; }
    }
    const was = this.top, top = Math.max(slot, was); this.on = Math.min(this.on, was);
    while (this.seen.length > 1 && t - this.seen[1]![0] >= WATCH_MS) this.seen.shift();
    const from = this.seen[0], age = from ? t - from[0] : 0, rise = (from ? top - from[1] : 0) * SLOW_MS, same = this.seen.filter((x) => x[1] === top);
    // it stands: too few new slots for that time, or none since a minute. It goes on: as many new ones as a minute must have, however long ago the last was
    if (this.stands ? rise >= WATCH_MS : age >= WATCH_MS && rise < age || slot <= was && t - this.wentAt >= WATCH_MS) { this.stands = !this.stands; this.stoodAt = t; this.seen = this.stands ? same : []; }
    if (this.stands && !this.before && slot >= top - SOME && same[0] && t - same[0][0] >= WATCH_MS / 2) this.on = top; // (seen to repeat it, not only unknown since when it has it)
    if (others.some((o) => o.on > 0 && o.on >= was && o.on - was < DEEP && o.said >= o.on - SOME)) this.stoodAt = t; // (`was`: also at the first answer that is above)
    if (slot > was) { if (!this.stands && t - this.wentAt >= WATCH_MS) { this.stoodAt = t; this.seen = []; } this.wentAt = this.heardAt; } this.heardAt = t;
    const n = this.seen.at(-1); if (!n || t - n[0] >= 3_000) this.seen.push([t, top]); else n[1] = top;
    this.said = slot; return slot;
  }
  /** the newest slot that it named */
  private get top(): number { return this.seen.at(-1)?.[1] ?? 0; }
  /** its chain stands, or has not been going for long enough: no price of it counts */
  get stood(): boolean { const t = this.env.now(); return this.stands || t >= this.stoodAt && t - this.stoodAt < QUIET_MS; }
  /** what it says counts, and its chain cannot have stood for a minute by now (so it was heard in the last minute) */
  get goes(): boolean { return !this.stood && this.env.now() - this.wentAt < WATCH_MS; }
  get memory(): Memory { const when = (x: number) => (Number.isFinite(x) ? x : null), ends = (l: Memory["seen"]) => l.filter((x, i) => !i || i === l.length - 1 || l[i - 1]![1] < x[1] && x[1] === l.at(-1)![1]); /* the first, the last, and the first with the newest slot */ return { seen: ends(this.seen), ...(this.before ? { before: ends(this.before) } : {}), ...(this.on ? { on: this.on } : {}), stoodAt: when(this.stoodAt), stands: this.stands, heardAt: when(this.heardAt), wentAt: when(this.wentAt) }; }
  /** what is not of this form is as if it were not there */
  recall(x: unknown): void {
    const m = x as Partial<Memory> | null | undefined, ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= this.env.now(); const seen = (l: unknown): l is Memory["seen"] => Array.isArray(l) && l.every((s) => Array.isArray(s) && ok(s[0]) && isSlot(s[1])); if (!m || !seen(m.seen)) return;
    this.seen = m.seen.map((s) => [s[0], s[1]]); if (seen(m.before) && m.before.length) this.before = m.before.map((s) => [s[0], s[1]]); this.said = this.top; if (isSlot(m.on)) this.on = m.on; if (ok(m.stoodAt)) this.stoodAt = m.stoodAt; if (ok(m.heardAt)) this.heardAt = m.heardAt; if (ok(m.wentAt)) this.wentAt = m.wentAt; this.stands = m.stands === true;
  }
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
  async slot(): Promise<number> { const s = await this.call("getSlot", [{ commitment: "processed" }], FRAME_CHARS); return isSlot(s) ? this.hear(s) : this.bad(); }

  /** these accounts, all of one moment */
  async picture(keys: string[]): Promise<Picture> {
    const r = (await this.call("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }], FRAME_CHARS + keys.length * ACCOUNT_CHARS)) as { context?: { slot?: unknown }; value?: unknown } | undefined;
    const slot = r?.context?.slot, v = r?.value; if (!isSlot(slot) || !Array.isArray(v) || v.length !== keys.length) return this.bad(); this.hear(slot);
    return { slot, at: new Map(keys.map((k, i) => { const a = v[i]; if (a === null) return [k, null]; if (typeof a?.owner !== "string" || typeof a?.data?.[0] !== "string") return this.bad(); return [k, { owner: a.owner, data: Buffer.from(a.data[0], "base64") }]; })) };
  }
  private bad(): never { this.failed++; this.code = 2; throw new Refused(2); }
}
const isSlot = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
