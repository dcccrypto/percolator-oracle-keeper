/**
 * KEEPER_MAINNET_WS=on (default off): serve the mainnet pool reads from a websocket account stream instead of polling
 * `getMultipleAccounts` every cycle.
 *
 * Safety rules (each one answers a way a stream can silently go stale):
 *  - Seeding: a key is seeded only from an RPC read ISSUED at least `readyMs` (2 s) after its subscription was opened, so any change
 *    after that read arrives as a notification, and any change before it is in the read.
 *  - Reconnects: on any websocket close/open every cached entry is dropped and every key must re-seed (web3.js re-subscribes but
 *    delivers no snapshot, so changes during the gap would otherwise be missed).
 *  - Liveness: the cache is served only while the slot subscription ticked within `silenceMs` and the socket is up.
 *  - Bounded staleness: every key is re-verified against RPC at least every `resyncMs` (default 10 s). If that RPC read DIFFERS from the
 *    cached value although the key had been silent for > MISSED_NOTIFICATION_SLOTS slots, a notification was missed (for example an
 *    account subscription that failed while the slot subscription kept working): the whole stream is distrusted for `distrustMs`.
 *  - Torn reads: a multi-account read (the PumpSwap vault pair) is served only when its newest change is old enough that the sibling
 *    notification of the same slot has arrived, so two vaults can never be mixed across a swap. Single-account reads are atomic.
 *  - Context slot: the slot reported is min(newest slot message - slotLag, newest slot a REAL RPC read returned). It never runs ahead of
 *    the RPC endpoint, so the price reader's per-endpoint slot watermark (`minContextSlot`) keeps working, and RPC fallbacks are not
 *    rejected as "behind watermark". The stream is bypassed when the watermark is higher.
 *  - Anything not cached, stale, not live, or at another commitment than "confirmed" goes to RPC exactly as before.
 *  - Keys not read for 6 resync intervals are unsubscribed and dropped.
 */
import type { AccountInfo, Commitment, Connection, PublicKey, RpcResponseAndContext } from "@solana/web3.js";

export interface WsLike {
  onAccountChange(pk: PublicKey, cb: (info: AccountInfo<Buffer>, ctx: { slot: number }) => void, commitment?: Commitment): number;
  onSlotChange(cb: (u: { slot: number }) => void): number;
  removeAccountChangeListener?(id: number): Promise<void> | void;
  /** Socket open/close events (a reconnect is a close then an open). Optional: without it only slot-silence detects an outage. */
  onConnectionEvent?(cb: (ev: "open" | "close") => void): void;
}

export interface StreamOptions {
  now?: () => number;
  silenceMs?: number;
  resyncMs?: number;
  readyMs?: number;
  slotLag?: number;
  distrustMs?: number;
}

interface Entry {
  info: AccountInfo<Buffer> | null;
  slot: number;
  verifiedAt: number;
}
interface Sub {
  at: number;
  id: number | null;
  lastReadAt: number;
}

/** A confirmed notification trails the processed slot by 1-2 slots; a changed value older than this many silent slots was missed. */
export const MISSED_NOTIFICATION_SLOTS = 8;

export interface StreamStats {
  servedReads: number;
  rpcReads: number;
  notifications: number;
  subscribed: number;
  seeded: number;
  fallbackNotLive: number;
  fallbackNotSeeded: number;
  fallbackResync: number;
  fallbackMinSlot: number;
  fallbackSettling: number;
  fallbackDistrust: number;
  missedNotifications: number;
  reconnects: number;
  pruned: number;
  live: boolean;
  lastSlotAgeMs: number | null;
}

const sameAccount = (a: AccountInfo<Buffer> | null, b: AccountInfo<Buffer> | null): boolean =>
  a === null || b === null ? a === b : a.lamports === b.lamports && Buffer.from(a.data).equals(Buffer.from(b.data));

export class MainnetAccountStream {
  private readonly entries = new Map<string, Entry>();
  private readonly subs = new Map<string, Sub>();
  private lastSlot = 0;
  private lastSlotAt = 0;
  private maxRpcSlot = 0;
  private wsUp = true;
  private distrustUntil = 0;
  private lastPruneAt = 0;
  private readonly now: () => number;
  private readonly silenceMs: number;
  private readonly resyncMs: number;
  private readonly readyMs: number;
  private readonly slotLag: number;
  private readonly distrustMs: number;
  private c = {
    servedReads: 0, rpcReads: 0, notifications: 0, fallbackNotLive: 0, fallbackNotSeeded: 0, fallbackResync: 0,
    fallbackMinSlot: 0, fallbackSettling: 0, fallbackDistrust: 0, missedNotifications: 0, reconnects: 0, pruned: 0,
  };

  constructor(private readonly ws: WsLike, o: StreamOptions = {}) {
    this.now = o.now ?? Date.now;
    this.silenceMs = o.silenceMs ?? 2_500;
    this.resyncMs = o.resyncMs ?? 10_000;
    this.readyMs = o.readyMs ?? 2_000;
    this.slotLag = o.slotLag ?? 2;
    this.distrustMs = o.distrustMs ?? 60_000;
  }

  start(): void {
    this.ws.onSlotChange((u) => {
      if (u.slot > this.lastSlot) this.lastSlot = u.slot;
      this.lastSlotAt = this.now();
    });
    this.ws.onConnectionEvent?.((ev) => {
      if (ev === "close") this.wsUp = false;
      else this.wsUp = true;
      this.invalidate();
    });
  }

  /** Forget every cached value; keys must re-seed from an RPC read issued >= readyMs from now (the subscriptions are being re-opened). */
  invalidate(): void {
    this.c.reconnects++;
    this.entries.clear();
    const t = this.now();
    for (const s of this.subs.values()) s.at = t;
  }

  live(): boolean {
    return this.wsUp && this.lastSlot > 0 && this.now() - this.lastSlotAt <= this.silenceMs;
  }

  /** The slot the cached state is claimed to be at: never ahead of a slot the RPC endpoint itself has served. */
  asOfSlot(): number {
    return Math.max(0, Math.min(this.lastSlot - this.slotLag, this.maxRpcSlot));
  }

  serve(keys: PublicKey[], minContextSlot?: number): RpcResponseAndContext<Array<AccountInfo<Buffer> | null>> | null {
    if (keys.length === 0) return null;
    const t = this.now();
    if (t < this.distrustUntil) {
      this.c.fallbackDistrust++;
      return null;
    }
    if (!this.live()) {
      this.c.fallbackNotLive++;
      return null;
    }
    const value: Array<AccountInfo<Buffer> | null> = [];
    let newest = 0;
    for (const k of keys) {
      const b = k.toBase58();
      const e = this.entries.get(b);
      if (!e) {
        this.c.fallbackNotSeeded++;
        return null;
      }
      if (t - e.verifiedAt >= this.resyncMs) {
        this.c.fallbackResync++;
        return null;
      }
      const s = this.subs.get(b);
      if (s) s.lastReadAt = t;
      if (e.slot > newest) newest = e.slot;
      value.push(e.info);
    }
    // Torn-read guard: two accounts changed by one swap notify as two messages; do not read between them.
    if (keys.length > 1 && newest > this.lastSlot - this.slotLag - 1) {
      this.c.fallbackSettling++;
      return null;
    }
    const slot = this.asOfSlot();
    if (minContextSlot !== undefined && slot < minContextSlot) {
      this.c.fallbackMinSlot++;
      return null;
    }
    this.c.servedReads++;
    return { context: { slot }, value };
  }

  /**
   * Called with the result of every real RPC read (`issuedAt` = when the request was sent): opens subscriptions for new keys, seeds the
   * ready ones, re-verifies the cached ones, and notices a missed notification.
   */
  observe(keys: PublicKey[], res: RpcResponseAndContext<Array<AccountInfo<Buffer> | null>>, issuedAt: number = this.now()): void {
    this.c.rpcReads++;
    const t = this.now();
    if (res.context.slot > this.maxRpcSlot) this.maxRpcSlot = res.context.slot;
    keys.forEach((k, i) => {
      const b = k.toBase58();
      let sub = this.subs.get(b);
      if (!sub) {
        sub = { at: t, id: null, lastReadAt: t };
        this.subs.set(b, sub);
        try {
          sub.id = this.ws.onAccountChange(
            k,
            (info, ctx) => {
              const e = this.entries.get(b);
              if (!e) return; // not seeded yet: the seed read (issued after the subscription is open) includes this change
              this.c.notifications++;
              if (ctx.slot >= e.slot) {
                e.info = info;
                e.slot = ctx.slot;
              }
            },
            "confirmed",
          );
        } catch {
          this.subs.delete(b);
        }
        return;
      }
      sub.lastReadAt = t;
      if (issuedAt - sub.at < this.readyMs) return;
      const info = res.value[i] ?? null;
      const e = this.entries.get(b);
      if (!e) {
        this.entries.set(b, { info, slot: res.context.slot, verifiedAt: t });
        return;
      }
      if (res.context.slot >= e.slot) {
        if (!sameAccount(e.info, info) && res.context.slot - e.slot > MISSED_NOTIFICATION_SLOTS) {
          // The value changed on chain, the key was silent for many slots, and no notification told us: the stream is not delivering.
          this.c.missedNotifications++;
          this.distrustUntil = t + this.distrustMs;
          this.entries.clear();
          return;
        }
        e.info = info;
        e.slot = res.context.slot;
      }
      e.verifiedAt = t;
    });
    this.prune(t);
  }

  private prune(t: number): void {
    if (t - this.lastPruneAt < this.resyncMs) return;
    this.lastPruneAt = t;
    for (const [b, s] of [...this.subs]) {
      if (t - s.lastReadAt < this.resyncMs * 6) continue;
      this.subs.delete(b);
      this.entries.delete(b);
      this.c.pruned++;
      if (s.id !== null) {
        try {
          void Promise.resolve(this.ws.removeAccountChangeListener?.(s.id)).catch(() => undefined);
        } catch {
          /* best effort */
        }
      }
    }
  }

  stats(): StreamStats {
    return {
      ...this.c,
      subscribed: this.subs.size,
      seeded: this.entries.size,
      live: this.live(),
      lastSlotAgeMs: this.lastSlotAt ? this.now() - this.lastSlotAt : null,
    };
  }
}

let installed: MainnetAccountStream | null = null;
/** For /health: present only when the stream is on. */
export function mainnetStreamStats(): StreamStats | null {
  return installed ? installed.stats() : null;
}

type ReadCfg = Commitment | { commitment?: Commitment; minContextSlot?: number } | undefined;
const cfgMin = (c: ReadCfg): number | undefined => (c && typeof c === "object" ? c.minContextSlot : undefined);
const cfgOk = (c: ReadCfg): boolean => {
  const commitment = typeof c === "string" ? c : c?.commitment;
  return commitment === undefined || commitment === "confirmed";
};

/** Wrap the two read methods the price reader uses. Returns null (and changes nothing) unless KEEPER_MAINNET_WS=on. */
export function installMainnetStream(
  conn: Connection,
  ws: WsLike,
  env: { KEEPER_MAINNET_WS?: string; KEEPER_MAINNET_WS_RESYNC_MS?: string; KEEPER_MAINNET_WS_SILENCE_MS?: string } = process.env,
  opts: StreamOptions = {},
): MainnetAccountStream | null {
  if ((env.KEEPER_MAINNET_WS ?? "off").toLowerCase() !== "on") return null;
  const num = (v: string | undefined, d: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number(v) || d));
  const s = new MainnetAccountStream(ws, {
    resyncMs: num(env.KEEPER_MAINNET_WS_RESYNC_MS, 10_000, 2_000, 60_000),
    silenceMs: num(env.KEEPER_MAINNET_WS_SILENCE_MS, 2_500, 500, 10_000),
    ...opts,
  });
  s.start();
  const now = opts.now ?? Date.now;
  const rawMulti = conn.getMultipleAccountsInfoAndContext.bind(conn) as (k: PublicKey[], c?: ReadCfg) => Promise<RpcResponseAndContext<Array<AccountInfo<Buffer> | null>>>;
  const rawOne = conn.getAccountInfoAndContext.bind(conn) as (k: PublicKey, c?: ReadCfg) => Promise<RpcResponseAndContext<AccountInfo<Buffer> | null>>;
  (conn as unknown as { getMultipleAccountsInfoAndContext: typeof rawMulti }).getMultipleAccountsInfoAndContext = async (keys, cfg) => {
    if (cfgOk(cfg)) {
      const hit = s.serve(keys, cfgMin(cfg));
      if (hit) return hit;
    }
    const issuedAt = now();
    const res = await rawMulti(keys, cfg);
    if (cfgOk(cfg)) s.observe(keys, res, issuedAt);
    return res;
  };
  (conn as unknown as { getAccountInfoAndContext: typeof rawOne }).getAccountInfoAndContext = async (key, cfg) => {
    if (cfgOk(cfg)) {
      const hit = s.serve([key], cfgMin(cfg));
      if (hit) return { context: hit.context, value: hit.value[0] ?? null };
    }
    const issuedAt = now();
    const res = await rawOne(key, cfg);
    if (cfgOk(cfg)) s.observe([key], { context: res.context, value: [res.value] }, issuedAt);
    return res;
  };
  installed = s;
  return s;
}
