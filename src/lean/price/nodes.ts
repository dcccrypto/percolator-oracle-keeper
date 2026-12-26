/**
 * The three providers. Everything they say goes through here, and nothing of it but numbers and account bytes goes on: a text of theirs may quote the key that it was asked with, so an error is a code.
 */
export interface Env {
  now(): number; sleep(ms: number): Promise<void>; fetch: typeof fetch; log(line: string): void;
  /** the only disk; a restart may find it empty */ store: { get(): string | undefined; set(v: string): void };
}
export interface ProviderCfg { url: string; headers?: Record<string, string>; /** accounts in a call; 100 when left out */ maxAccounts?: number; /** calls for accounts that the looks may make; no limit when left out. Orders do not wait for it */ callsPerSecond?: number }
export interface Account { owner: string; data: Buffer }
/** one answer: the slot of the state, and the accounts in it (null = not there) */
export interface Picture { slot: number; at: Map<string, Account | null> }

/** a call that has no answer by then has none */
export const CALL_MS = 1_500;
/** after "too many calls" a provider is left alone for this long */
export const REST_MS = 2_000;

class Refused extends Error { constructor(readonly code: number) { super(`code ${code}`); } }

export class Node {
  ok = 0; failed = 0; /** of the last failure: the HTTP status, the number of a JSON-RPC error, 1 = no answer in time, 2 = not an answer */ code = 0;
  private restUntil = -Infinity;
  constructor(readonly name: string, private env: Env, private cfg: ProviderCfg) {}
  get most(): number { return this.cfg.maxAccounts ?? 100; }
  private left = 3; private filledAt = 0;
  /** is there a call left for a look? */
  may(): boolean { const rate = this.cfg.callsPerSecond; if (rate === undefined) return true; const t = this.env.now(); this.left = Math.min(3, this.left + (Math.max(0, t - this.filledAt) / 1_000) * rate); this.filledAt = t; return this.left >= 1; }

  private async call(method: string, params: unknown[]): Promise<unknown> {
    const { env, cfg } = this, stop = new AbortController(); let late = false;
    if (env.now() < this.restUntil) throw new Refused(429);
    try {
      const ask = (async () => {
        const r = await env.fetch(cfg.url, { method: "POST", headers: { "content-type": "application/json", ...cfg.headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: stop.signal });
        if (!r.ok) throw new Refused(r.status);
        const j = (await r.json()) as { result?: unknown; error?: { code?: unknown } } | null;
        if (j?.error) throw new Refused(Number.isSafeInteger(j.error.code) ? (j.error.code as number) : 2);
        return j?.result;
      })();
      const got = await Promise.race([ask, env.sleep(CALL_MS).then(() => { late = true; throw new Refused(1); })]);
      this.ok++; return got;
    } catch (e) {
      this.failed++; this.code = e instanceof Refused ? e.code : 2; if (this.code === 429) this.restUntil = env.now() + REST_MS;
      throw new Refused(this.code);
    } finally { if (late) stop.abort(); }
  }

  /** the newest slot that it knows of */
  async slot(): Promise<number> { const s = await this.call("getSlot", [{ commitment: "processed" }]); return isSlot(s) ? s : this.bad(); }

  /** these accounts, all of one moment */
  async picture(keys: string[]): Promise<Picture> {
    this.left--;
    const r = (await this.call("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }])) as { context?: { slot?: unknown }; value?: unknown } | undefined;
    const slot = r?.context?.slot, v = r?.value; if (!isSlot(slot) || !Array.isArray(v) || v.length !== keys.length) return this.bad();
    return { slot, at: new Map(keys.map((k, i) => { const a = v[i]; if (a === null) return [k, null]; if (typeof a?.owner !== "string" || typeof a?.data?.[0] !== "string") return this.bad(); return [k, { owner: a.owner, data: Buffer.from(a.data[0], "base64") }]; })) };
  }
  private bad(): never { this.failed++; this.code = 2; throw new Refused(2); }
}
const isSlot = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
