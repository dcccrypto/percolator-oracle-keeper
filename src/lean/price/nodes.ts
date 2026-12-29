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
/** a provider that has shown nothing for so long says nothing of now */
const SILENT_MS = 20_000;
/** a newest slot that is older than this: its chain stands, or we did not hear it. A price asks for STEADY.slots since then, or within STEADY.ms */
const BREAK_MS = 30_000;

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
  /** slots of its chain, and when they were: one a second, and only from when we saw them come (while the chain stands none is added, so a slot number that leaps at the end of a stop is no progress); before these, what it says of single blocks */
  private seen: { t: number; slot: number }[] = []; private dating = new Map<Going, Promise<void>>(); private datedAt = new Map<Going, number>(); private says = false;
  /** its newest slot, and when we saw that first */ private newest = { t: -Infinity, slot: 0 }; /** the first that we saw come after the last break */ private from = Infinity; private heardAt: number;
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

  /** has its chain made its last `slots` within `ms`, as of `slot`? (either way: our clock may jump.) For a price a slower chain will do, when it has made them without a break */
  private going(g: Going, slot: number, ms = g.ms): boolean { const t = this.env.now(); return this.seen.some((x) => x.slot <= slot - g.slots && Math.abs(t - x.t) <= ms) || (g === STEADY && slot - this.from >= g.slots); }
  /** until when that is true of the slots that it has shown, if we hear no more of it: a silent one loses it by itself, and one that we have not heard never had it */
  until(g: Going): number { return Math.max(-Infinity, ...this.seen.filter((x) => x.slot <= this.newest.slot - g.slots).map((x) => x.t + g.ms)); }
  /** it has just shown that its chain has not (who shows nothing says nothing): for the health text */
  stood(g: Going): boolean { return this.newest.slot > 0 && Math.abs(this.env.now() - this.heardAt) <= SILENT_MS && !this.going(g, this.newest.slot); }
  /** nobody else has asked it for a while: which slot is it at? */
  async hear(): Promise<void> { const t = this.env.now(); if (Math.abs(t - this.heardAt) < SILENT_MS / 2 || !this.may()) return; const s = await this.call("getSlot", [{ commitment: "confirmed" }], FRAME_CHARS).catch(() => undefined); if (isSlot(s)) await this.steady(s); }
  /** What we have not seen ourselves (we have just started) the time of that block says, or of one of the two before it: a slot may have no block, and a call may be refused. Who does not say it is not believed until we have seen it */
  private date(g: Going, slot: number): Promise<void> | undefined {
    const t = this.env.now(); if (this.dating.has(g) || Math.abs(t - (this.datedAt.get(g) ?? -Infinity)) < g.again) return this.dating.get(g); this.datedAt.set(g, t);
    const asked = (async () => {
      for (let i = 0; i < 3; i++) {
        // (a limited one: it has the next call, as before it is known there is no price, or no opening)
        for (; !this.may(); await this.env.sleep(100)) if (this.env.now() - t > MOST_REST_MS) return;
        const of = slot - g.slots - i, x = await this.call("getBlockTime", [of], FRAME_CHARS).catch(() => undefined); if (isSlot(x)) { this.says = true; this.seen.unshift({ t: x * 1_000, slot: of }); return; }
      }
    })().finally(() => { this.dating.delete(g); }); this.dating.set(g, asked); return asked;
  }
  private async steady(slot: number): Promise<boolean> {
    const t = this.env.now(), last = this.seen.at(-1), broken = Math.abs(t - this.newest.t) > BREAK_MS; this.heardAt = t; if (broken) this.from = Infinity;
    if (slot > this.newest.slot || slot < this.newest.slot - SETTLED.slots) {
      this.newest = { t, slot }; // (the first one after a start or a break may be an old one: how long it has been there is not known)
      if (!broken) { this.from = Math.min(this.from, slot); if (!last || Math.abs(t - last.t) >= 1_000) this.seen = [...this.seen.filter((x) => Math.abs(t - x.t) <= SETTLED.ms), { t, slot }]; }
    }
    // (what a block said wears off before we have seen as many slots ourselves: it is asked again before that, and nobody waits for it)
    // (STEADY first: who does not say when that block was does not say it of an older one, and is not asked)
    for (const g of this.rules) if ((g === STEADY || this.says) && !this.going(g, slot, g.ms - 6 * g.again)) { const asked = this.date(g, slot); if (!this.going(g, slot)) await asked; }
    return this.going(STEADY, slot);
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
