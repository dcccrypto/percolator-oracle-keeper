/**
 * lean/sim/clock.ts — a virtual clock (test tooling, never imported by the keeper). While installed, Date.now / setTimeout / clearTimeout run on virtual
 * milliseconds: the keeper's own sleeps, budgets and run() loop execute unchanged and deterministically. Time only moves when every pending promise has run.
 */
type Ev = { at: number; seq: number; fn: () => void; dead?: boolean; /** set through setTimeout, so by the keeper process */ own?: boolean };
const realImmediate = setImmediate, realNow = Date.now, realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
export class VClock {
  t: number; private q: Ev[] = []; private seq = 0; readonly t0: number;
  constructor(t0 = 1_700_000_000_000) { this.t = t0; this.t0 = t0; }
  /** virtual ms since the start */
  get ms() { return this.t - this.t0; }
  at(ms: number, fn: () => void): Ev { const e = { at: Math.max(this.t, ms), seq: this.seq++, fn }; this.q.push(e); return e; }
  sleep(ms: number) { return ms <= 0 ? Promise.resolve() : new Promise<void>((r) => { this.at(this.t + ms, r); }); }
  install() {
    Date.now = () => this.t;
    (globalThis as any).setTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) => Object.assign(this.at(this.t + Math.max(0, ms), () => fn(...a)), { own: true });
    (globalThis as any).clearTimeout = (e: Ev | undefined) => { if (e && typeof e === "object") e.dead = true; };
  }
  /** the keeper process is killed: none of its timers fires any more */
  killTimers() { for (const e of this.q) if (e.own) e.dead = true; }
  uninstall() { Date.now = realNow; globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; }
  /** run events until virtual time `untilMs` (since start) or until `stop()` */
  async run(untilMs: number, stop: () => boolean = () => false): Promise<void> {
    const end = this.t0 + untilMs;
    for (;;) {
      await new Promise<void>((r) => realImmediate(r)); // every microtask chain has run: the world is quiescent at this instant
      if (stop()) return;
      let b = -1; for (let i = 0; i < this.q.length; i++) { const e = this.q[i]; if (b < 0 || e.at < this.q[b].at || (e.at === this.q[b].at && e.seq < this.q[b].seq)) b = i; }
      if (b < 0 || this.q[b].at > end) { this.t = Math.max(this.t, end); return; }
      const e = this.q.splice(b, 1)[0]; if (e.dead) continue;
      this.t = Math.max(this.t, e.at); e.fn();
    }
  }
}
