/**
 * Wake on the feed log (PFP_WS_WAKE=1). A websocket logsSubscribe on the log address is ONLY a trigger for the existing poll: nothing in a notification is parsed,
 * because anyone can write to that address. A newly accepted feed gets its pools read at once and again WARM_GAP_MS later, then one extra tick, so its first
 * post does not wait for two 20 s ticks. The timed poll stays as the fallback. Price rules are untouched: this only changes when pools are read and ticks run.
 * The websocket URL holds a key: no log line or error here carries the URL, an event, an error object or a close reason.
 */
import { PublicKey } from "@solana/web3.js";
import { pfp, type Log } from "./log.ts";
import type { LoadedPolicy } from "./policy.ts";

/** polls start at least this far apart when a notification asks for one */
export const POLL_GAP_MS = 1_000;
/** a triggered poll that accepted nothing is tried again this many times (the HTTP node may lag behind the websocket node) */
export const POLL_RETRIES = 2;
/** from the first pool read of a new feed to the second: more than half the 20 s TWAP window */
export const WARM_GAP_MS = 10_500;
/** most warm-ups (each at most one extra tick) a minute; feeds beyond it are served by the normal ticks, as before */
export const WARMS_PER_MIN = 6;
export const WS_PING_MS = 15_000, WS_TIMEOUT_MS = 10_000, WS_BACKOFF_MIN_MS = 1_000, WS_BACKOFF_MAX_MS = 30_000;
/** a subscription that lasted this long starts the back-off from the beginning again */
export const WS_STABLE_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); });

/**
 * The one place poll() is called from after start: calls never overlap (poll() is not re-entrant). It runs `everyMs` after the last one ended, or earlier when
 * triggered: any number of triggers before a poll starts are that one poll, and triggers during it give one more.
 */
export function pollRunner(o: { poll: () => Promise<number>; everyMs: number; gapMs?: number; now?: () => number }) {
  const now = () => (o.now ?? Date.now)(), gap = o.gapMs ?? POLL_GAP_MS;
  let wanted = false, retries = 0, stopped = false, kick: (() => void) | null = null;
  const nap = (ms: number) => new Promise<void>((r) => {
    const t = setTimeout(done, ms); t.unref?.();
    function done() { clearTimeout(t); kick = null; r(); }
    kick = done;
  });
  return {
    trigger() { wanted = true; retries = POLL_RETRIES; kick?.(); },
    stop() { stopped = true; kick?.(); },
    /** `poll` resolves to the number of feeds it added; a throw is the caller's to log inside `poll` */
    async run() {
      let lastStart = -Infinity, lastEnd = now();
      while (!stopped) {
        const fallback = lastEnd + o.everyMs, due = wanted ? Math.min(fallback, Math.max(now(), lastStart + gap)) : fallback;
        if (due > now()) { await nap(due - now()); continue; }
        wanted = false; lastStart = now();
        let added = 0;
        try { added = await o.poll(); } catch { /* the next one tries again */ }
        lastEnd = now();
        if (added) retries = 0; else if (retries > 0) { retries--; wanted = true; }
      }
    },
  };
}

export interface WsLike {
  onopen: ((e: unknown) => void) | null; onmessage: ((e: { data: unknown }) => void) | null; onclose: ((e: { code?: number }) => void) | null; onerror: ((e: unknown) => void) | null;
  send(data: string): void; close(): void;
}
export interface LogSocketOpts {
  url: string; address: PublicKey; onNotify: () => void; log: Log; make?: (url: string) => WsLike;
  pingMs?: number; timeoutMs?: number; backoffMinMs?: number; backoffMaxMs?: number; stableMs?: number; now?: () => number;
}
const NOTIFICATION = /"method"\s*:\s*"logsNotification"/;
/** a subscription id no server hands out: unsubscribing it changes nothing and is always answered (with an error) */
const PING_SUB = Number.MAX_SAFE_INTEGER;

/**
 * logsSubscribe {mentions:[address]} "confirmed", kept up: reconnects with a doubling back-off, and a connection that stops answering is dropped. The global
 * WebSocket cannot send ping frames, so the ping is a JSON-RPC request whose answer is the pong. `onNotify` is also called on every (re)subscription.
 */
export function logSocket(o: LogSocketOpts) {
  const now = () => (o.now ?? Date.now)();
  const pingMs = o.pingMs ?? WS_PING_MS, timeoutMs = o.timeoutMs ?? WS_TIMEOUT_MS, min = o.backoffMinMs ?? WS_BACKOFF_MIN_MS, max = o.backoffMaxMs ?? WS_BACKOFF_MAX_MS;
  let ws: WsLike | null = null, up = false, upAt = 0, stopped = false, delay = min;
  let dead: NodeJS.Timeout | undefined, ping: NodeJS.Timeout | undefined, again: NodeJS.Timeout | undefined;
  const after = (ms: number, f: () => void) => { const t = setTimeout(f, ms); t.unref?.(); return t; };

  function drop(why: string) {
    const old = ws; if (!old) return;
    ws = null; clearTimeout(dead); clearTimeout(ping);
    old.onopen = old.onmessage = old.onclose = null; old.onerror = () => {};
    try { old.close(); } catch { /* already gone */ }
    if (up && now() - upAt >= (o.stableMs ?? WS_STABLE_MS)) delay = min;
    up = false;
    if (stopped) return;
    o.log(pfp("WS", { state: "down", why, retryMs: delay }));
    again = after(delay, connect);
    delay = Math.min(delay * 2, max);
  }
  function send(x: object) { try { ws?.send(JSON.stringify(x)); } catch { drop("send_failed"); } }
  function heartbeat() {
    clearTimeout(dead); clearTimeout(ping);
    ping = after(pingMs, () => { dead = after(timeoutMs, () => drop("silent")); send({ jsonrpc: "2.0", id: 2, method: "logsUnsubscribe", params: [PING_SUB] }); });
  }
  function connect() {
    if (stopped) return;
    let s: WsLike;
    try { s = o.make ? o.make(o.url) : (new WebSocket(o.url) as unknown as WsLike); }
    catch { o.log(pfp("WS", { state: "down", why: "bad_url_or_no_websocket" })); return; } // the thrown message quotes the URL
    ws = s;
    dead = after(timeoutMs, () => drop("no_subscription"));
    s.onerror = () => drop("error");
    s.onclose = (e) => drop(`closed_${Number(e?.code) || 0}`);
    s.onopen = () => send({ jsonrpc: "2.0", id: 1, method: "logsSubscribe", params: [{ mentions: [o.address.toBase58()] }, { commitment: "confirmed" }] });
    s.onmessage = (e) => {
      const text = typeof e.data === "string" ? e.data : "";
      if (up) heartbeat(); // anything received proves the line is alive
      if (NOTIFICATION.test(text)) { if (up) o.onNotify(); return; }
      if (up) return;
      let m: { id?: unknown; result?: unknown; error?: unknown };
      try { m = JSON.parse(text); } catch { return; }
      if (m?.id !== 1) return;
      if (typeof m.result !== "number") return drop("subscribe_refused");
      up = true; upAt = now(); heartbeat();
      o.log(pfp("WS", { state: "up" }));
      o.onNotify(); // whatever was written while there was no subscription
    };
  }
  return {
    start() { connect(); },
    stop() { stopped = true; clearTimeout(again); drop("stop"); },
    connected: () => up,
  };
}

export interface WakeOpts {
  poll: (beforeMarkets: () => void) => Promise<void>;
  /** the policies to serve now; `apply` hands them to the pusher and the lookup table */
  policies: () => LoadedPolicy[]; apply: (next: LoadedPolicy[]) => void; initial: LoadedPolicy[];
  pusher: { tick(before?: () => void): Promise<unknown> };
  hub: { warm(ps: LoadedPolicy["policy"][]): Promise<void>; expirePool(): void; poolResting(): boolean };
  url: string; address: PublicKey; everyMs: number; log: Log; make?: (url: string) => WsLike;
  /** PFP_WARM=1 (warm.ts): for a new feed, the time from which its pools are already sampled, or undefined */
  warm?: { take(lp: LoadedPolicy): number | undefined };
}

/** the poll loop, the subscription and the warm-ups together; `run` resolves after `stop` */
export function wakeService(o: WakeOpts) {
  let stopped = false, served = new Set(o.initial.map((p) => p.policy.feed)), added = 0, capLogged = -Infinity;
  let warms: number[] = [];
  const fail = (stage: string, e: unknown) => o.log(pfp("FAIL", { stage, err: String((e as Error)?.message ?? e).slice(0, 200) }));

  /** `since`: these feeds' pools are already sampled from then on (a warm note), so there is no first read and only the rest of the gap to wait */
  async function warm(fresh: LoadedPolicy[], since?: number) {
    const t = Date.now(); warms = warms.filter((x) => t - x < 60_000);
    if (warms.length >= WARMS_PER_MIN) { if (t - capLogged >= 60_000) { capLogged = t; o.log(pfp("WARM", { capped: WARMS_PER_MIN })); } return; }
    warms.push(t);
    try {
      if (since === undefined) await o.hub.warm(fresh.map((p) => p.policy));
      const gap = since === undefined ? WARM_GAP_MS : Math.max(0, since + WARM_GAP_MS - Date.now());
      if (gap) await sleep(gap);
      for (let i = 0; i < 20 && !stopped && o.hub.poolResting(); i++) await sleep(250);
      // expired at the moment the tick starts, so that it reads the pools itself: that read is the second sample
      if (!stopped) await o.pusher.tick(() => o.hub.expirePool());
    } catch (e) { fail("warm", e); }
  }
  /** `early`: before the market check, when only a new feed is worth handing over (the poll's end hands over in any case, as the timed loop did) */
  function publish(early = false) {
    const next = o.policies(), fresh = next.filter((p) => !served.has(p.policy.feed));
    served = new Set(next.map((p) => p.policy.feed));
    // handed over before the policies are: any tick that sees the feed sees its samples
    const cold: LoadedPolicy[] = [], sampled: LoadedPolicy[] = [];
    let since = -Infinity;
    for (const p of fresh) { const s = o.warm?.take(p); if (s === undefined) cold.push(p); else { sampled.push(p); since = Math.max(since, s); } }
    if (!early || fresh.length) o.apply(next);
    added += fresh.length;
    // without a subscription everything is as it was before
    if (!socket.connected()) return;
    if (sampled.length) void warm(sampled, since);
    if (cold.length) void warm(cold);
  }
  const runner = pollRunner({
    everyMs: o.everyMs,
    poll: async () => {
      added = 0;
      try { await o.poll(() => publish(true)); publish(); } // the first publish is before the market check, which can wait long for the RPC
      catch (e) { fail("userfeeds", e); }
      return added;
    },
  });
  const socket = logSocket({ url: o.url, address: o.address, log: o.log, onNotify: () => runner.trigger(), ...(o.make ? { make: o.make } : {}) });
  return {
    run() { socket.start(); return runner.run(); },
    stop() { stopped = true; socket.stop(); runner.stop(); },
    connected: () => socket.connected(),
  };
}
