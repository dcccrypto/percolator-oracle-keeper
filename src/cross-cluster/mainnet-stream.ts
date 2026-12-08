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
 *    cached value, the difference may be a notification still in flight (lag) or a missed one. The RPC value is adopted and the key is
 *    SUSPECT for `suspectGraceMs` (2 s), and is not served from the stream while suspect. A notification for that key arriving within the
 *    grace clears it, whatever slot it is stamped with (it was lag). A matching RPC read does not clear it: only a notification proves
 *    the subscription delivers.
 *  - Missed notification: a suspect that no notification clears within the grace is a confirmed miss. That key is dropped and its
 *    subscription is re-opened (remove, subscribe again). After the first miss the key is RPC-only for 60 s; a second consecutive miss
 *    doubles that, up to 30 min. When the back-off ends the key may be re-seeded from RPC, but a re-seeded key is HELD (not served from
 *    the stream) until a notification arrives on its new subscription; RPC keeps serving it meanwhile. So, after its first confirmed miss, neither a dead subscription nor
 *    a web3.js re-subscribe that reuses a dead server id can cause a window of stale streamed data.
 *  - Torn reads: a multi-account read (the PumpSwap vault pair) is served only when a slot message has arrived AFTER the newest
 *    notification of any of its keys was received (local arrival order), and at least `settleMs` (150 ms) has passed since it. The sibling
 *    notification of the same slot has then arrived, so two vaults are never mixed across a swap. Single-account reads are atomic.
 *  - Dead-sibling pair guard: a read is also refused when, within a declared sibling group (a PumpSwap pool's base/quote vaults, declared by
 *    the price reader via declareStreamPair), one vault received a notification after the sibling's last confirmation point and the
 *    sibling did not. The confirmation point is the later of the sibling's newest notification and the ISSUE time of its newest RPC verify. A swap moves both vaults, so one vault changing while its sibling stays silent can mean the sibling subscription is dead.
 *  - Context slot: the slot reported is min(newest slot message - slotLag, newest slot a REAL RPC read returned). It never runs ahead of
 *    the RPC endpoint, so the price reader's per-endpoint slot watermark (`minContextSlot`) keeps working, and RPC fallbacks are not
 *    rejected as "behind watermark". The stream is bypassed when the watermark is higher.
 *  - Anything not cached, stale, not live, or at another commitment than "confirmed" goes to RPC exactly as before.
 *  - Keys not read for 6 resync intervals are unsubscribed and dropped.
 */
import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, Commitment, Connection, RpcResponseAndContext } from "@solana/web3.js";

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
  suspectGraceMs?: number;
  settleMs?: number;
}

interface Entry {
  info: AccountInfo<Buffer> | null;
  slot: number;
  verifiedAt: number;
  /** Local time the newest notification for this key was received, and how many slot messages had arrived by then. */
  notifAt: number;
  slotSeqAtNotif: number;
  /** E2: slot of the newest RPC read that verified this key, and the local time that read was ISSUED (its request left before its response). */
  rpcSlot: number;
  rpcIssuedAt: number;
  /** E1: slot stamped on the newest notification for this key (0 = none). Both vaults of one swap carry the same slot. */
  notifSlot: number;
}
interface Sub {
  at: number;
  id: number | null;
  lastReadAt: number;
  /** Bumped on every (re)subscribe so callbacks of a removed subscription are ignored. */
  gen: number;
  suspect: { since: number; rpcSlot: number } | null;
  misses: number;
  rpcOnlyUntil: number;
  /** R4: set by a confirmed miss; the key is not served from the stream, even after a re-seed, until a notification arrives on the new subscription. */
  holdUntilNotif: boolean;
}

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;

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
  lagCleared: number;
  resubscribes: number;
  rpcOnlyKeys: number;
  heldUntilNotifKeys: number;
  fallbackPairSkew: number;
  fallbackHeld: number;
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
  private slotSeq = 0;
  private maxRpcSlot = 0;
  private wsUp = true;
  private lastPruneAt = 0;
  /** E1: declared sibling groups (PumpSwap base/quote vaults). The dead-sibling guard compares only within a group. */
  private readonly pairs = new Map<string, Set<string>>();
  private readonly now: () => number;
  private readonly silenceMs: number;
  private readonly resyncMs: number;
  private readonly readyMs: number;
  private readonly slotLag: number;
  private readonly suspectGraceMs: number;
  private readonly settleMs: number;
  private c = {
    servedReads: 0, rpcReads: 0, notifications: 0, fallbackNotLive: 0, fallbackNotSeeded: 0, fallbackResync: 0,
    fallbackMinSlot: 0, fallbackSettling: 0, fallbackDistrust: 0, fallbackPairSkew: 0, fallbackHeld: 0, missedNotifications: 0, lagCleared: 0, resubscribes: 0, reconnects: 0, pruned: 0,
  };

  constructor(private readonly ws: WsLike, o: StreamOptions = {}) {
    this.now = o.now ?? Date.now;
    this.silenceMs = o.silenceMs ?? 2_500;
    this.resyncMs = o.resyncMs ?? 10_000;
    this.readyMs = o.readyMs ?? 2_000;
    this.slotLag = o.slotLag ?? 2;
    this.suspectGraceMs = o.suspectGraceMs ?? 2_000;
    this.settleMs = o.settleMs ?? 150;
  }

  start(): void {
    this.ws.onSlotChange((u) => {
      this.slotSeq++;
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
    for (const s of this.subs.values()) {
      s.at = t;
      s.suspect = null;
    }
  }

  live(): boolean {
    return this.wsUp && this.lastSlot > 0 && this.now() - this.lastSlotAt <= this.silenceMs;
  }

  /** The slot the cached state is claimed to be at: never ahead of a slot the RPC endpoint itself has served. */
  asOfSlot(): number {
    return Math.max(0, Math.min(this.lastSlot - this.slotLag, this.maxRpcSlot));
  }

  /** Declare a sibling group: accounts one swap always changes together (a PumpSwap pool's base and quote vaults). */
  declarePair(a: PublicKey | string, b: PublicKey | string): void {
    const x = typeof a === "string" ? a : a.toBase58();
    const y = typeof b === "string" ? b : b.toBase58();
    if (x === y) return;
    for (const [k, o] of [[x, y], [y, x]] as const) {
      let set = this.pairs.get(k);
      if (!set) this.pairs.set(k, (set = new Set()));
      set.add(o);
    }
  }

  serve(keys: PublicKey[], minContextSlot?: number): RpcResponseAndContext<Array<AccountInfo<Buffer> | null>> | null {
    if (keys.length === 0) return null;
    const t = this.now();
    this.checkSuspects(t);
    if (!this.live()) {
      this.c.fallbackNotLive++;
      return null;
    }
    const value: Array<AccountInfo<Buffer> | null> = [];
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
      if (s) {
        s.lastReadAt = t;
        if (t < s.rpcOnlyUntil) {
          this.c.fallbackDistrust++;
          return null;
        }
        // A suspect key may be missing a change that no notification delivered yet: do not serve it from the stream.
        if (s.suspect) {
          this.c.fallbackDistrust++;
          return null;
        }
        // R4: after a confirmed miss, a re-seeded key waits for a notification on its new subscription before it is served again.
        if (s.holdUntilNotif) {
          this.c.fallbackHeld++;
          return null;
        }
      }
      value.push(e.info);
    }
    // Torn-read guard by ARRIVAL: two accounts changed by one swap notify as two messages. Serve a multi-key read only once a slot message
    // has arrived after the newest notification was received, and settleMs has passed since it.
    if (keys.length > 1) {
      // R1 dead-sibling pair guard, per declared sibling group (E1): a swap moves both vaults of a pool. Within one declared pair, if one
      // vault received a notification after the sibling's last confirmation point and the sibling did not, the silent sibling's subscription
      // may be dead: read from RPC. The comparison is by SLOT (notification ctx.slot vs the sibling's newest notification slot and newest RPC-verify slot), so it
      // does not depend on arrival times, and an RPC read issued before a notification cannot hide it (E2).
      const inRead = new Set(keys.map((k) => k.toBase58()));
      let skewed = false;
      for (const b of inRead) {
        const sibs = this.pairs.get(b);
        if (!sibs) continue;
        for (const o of sibs) {
          if (!inRead.has(o) || o <= b) continue;
          const eb = this.entries.get(b)!;
          const eo = this.entries.get(o)!;
          // Slot-based (E1): a vault "changed" if its newest notification slot is above everything the sibling has been confirmed at.
          if (eb.notifSlot > Math.max(eo.notifSlot, eo.rpcSlot) || eo.notifSlot > Math.max(eb.notifSlot, eb.rpcSlot)) skewed = true;
        }
      }
      if (skewed) {
        this.c.fallbackPairSkew++;
        return null;
      }
      for (const k of keys) {
        const e = this.entries.get(k.toBase58())!;
        if (e.notifAt > 0 && (this.slotSeq <= e.slotSeqAtNotif || t - e.notifAt < this.settleMs)) {
          this.c.fallbackSettling++;
          return null;
        }
      }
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
   * ready ones, re-verifies the cached ones, and notices a possible missed notification.
   */
  observe(keys: PublicKey[], res: RpcResponseAndContext<Array<AccountInfo<Buffer> | null>>, issuedAt: number = this.now()): void {
    this.c.rpcReads++;
    const t = this.now();
    if (res.context.slot > this.maxRpcSlot) this.maxRpcSlot = res.context.slot;
    keys.forEach((k, i) => {
      const b = k.toBase58();
      let sub = this.subs.get(b);
      if (!sub) {
        sub = { at: t, id: null, lastReadAt: t, gen: 0, suspect: null, misses: 0, rpcOnlyUntil: 0, holdUntilNotif: false };
        this.subs.set(b, sub);
        this.subscribe(b, k, sub);
        return;
      }
      sub.lastReadAt = t;
      if (issuedAt - sub.at < this.readyMs) return;
      if (t < sub.rpcOnlyUntil) return; // backing off after a confirmed miss: RPC only, do not seed
      const info = res.value[i] ?? null;
      const e = this.entries.get(b);
      if (!e) {
        this.entries.set(b, { info, slot: res.context.slot, verifiedAt: t, notifAt: 0, slotSeqAtNotif: 0, rpcSlot: res.context.slot, rpcIssuedAt: issuedAt, notifSlot: 0 });
        return;
      }
      if (res.context.slot >= e.slot) {
        if (!sameAccount(e.info, info)) { // R2: every mismatch is suspect (the 8-slot exemption hid misses once RPC reads refreshed e.slot)
          // Adopt the RPC value (it is the chain's) and wait suspectGraceMs for a late notification before calling it missed.
          if (!sub.suspect) sub.suspect = { since: t, rpcSlot: res.context.slot };
        }
        // B1: a matching RPC read must NOT clear a suspect. Only a notification proves the subscription delivers (the next ordinary RPC
        // read returns the value already adopted above, so clearing here would hide a dead subscription at fast cycle rates).
        e.info = info;
        e.slot = res.context.slot;
      }
      e.verifiedAt = t;
      if (res.context.slot >= e.rpcSlot) {
        e.rpcSlot = res.context.slot;
        e.rpcIssuedAt = Math.max(e.rpcIssuedAt, issuedAt);
      }
    });
    this.checkSuspects(t);
    this.prune(t);
  }

  private subscribe(b: string, k: PublicKey, sub: Sub): void {
    const gen = ++sub.gen;
    try {
      sub.id = this.ws.onAccountChange(
        k,
        (info, ctx) => {
          if (sub.gen !== gen) return; // callback of a removed subscription
          const sus = sub.suspect;
          // B2: Agave stamps a notification with the confirmed bank slot, which can be ahead of the RPC slot of the read that saw the
          // change, so any notification for this key within the grace clears the suspect: it proves the subscription is alive.
          if (sus) {
            // A notification that explains the earlier RPC/stream difference: it was lag, not a missed notification.
            sub.suspect = null;
            this.c.lagCleared++;
          }
          sub.misses = 0;
          sub.holdUntilNotif = false; // R4: the (new) subscription delivers
          const e = this.entries.get(b);
          if (!e) return; // not seeded yet: the seed read (issued after the subscription is open) includes this change
          this.c.notifications++;
          e.notifAt = this.now();
          if (ctx.slot > e.notifSlot) e.notifSlot = ctx.slot;
          e.slotSeqAtNotif = this.slotSeq;
          if (ctx.slot >= e.slot) {
            e.info = info;
            e.slot = ctx.slot;
          }
        },
        "confirmed",
      );
    } catch {
      sub.id = null;
    }
  }

  /** Suspects older than the grace are confirmed misses: drop the key, re-open its subscription, back off. */
  private checkSuspects(t: number): void {
    for (const [b, sub] of this.subs) {
      const sus = sub.suspect;
      if (!sus || t - sus.since < this.suspectGraceMs) continue;
      sub.suspect = null;
      this.c.missedNotifications++;
      sub.misses++;
      sub.rpcOnlyUntil = t + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (sub.misses - 1));
      sub.holdUntilNotif = true;
      this.entries.delete(b);
      this.resubscribe(b, sub, t);
    }
  }

  private resubscribe(b: string, sub: Sub, t: number): void {
    this.c.resubscribes++;
    if (sub.id !== null) {
      try {
        void Promise.resolve(this.ws.removeAccountChangeListener?.(sub.id)).catch(() => undefined);
      } catch {
        /* best effort */
      }
    }
    sub.at = t; // a seed read must be issued >= readyMs after the new subscription is opened
    this.subscribe(b, new PublicKey(b), sub);
  }

  private prune(t: number): void {
    if (t - this.lastPruneAt < this.resyncMs) return;
    this.lastPruneAt = t;
    for (const [b, s] of [...this.subs]) {
      if (t - s.lastReadAt < this.resyncMs * 6) continue;
      this.subs.delete(b);
      this.entries.delete(b);
      this.c.pruned++;
      s.gen++;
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
    let rpcOnly = 0;
    const t = this.now();
    let held = 0;
    for (const s of this.subs.values()) {
      if (t < s.rpcOnlyUntil) rpcOnly++;
      if (s.holdUntilNotif) held++;
    }
    return {
      ...this.c,
      rpcOnlyKeys: rpcOnly,
      heldUntilNotifKeys: held,
      subscribed: this.subs.size,
      seeded: this.entries.size,
      live: this.live(),
      lastSlotAgeMs: this.lastSlotAt ? this.now() - this.lastSlotAt : null,
    };
  }
}

let installed: MainnetAccountStream | null = null;
/** Declare a sibling group for the dead-sibling pair guard. A no-op (nothing retained) while the stream is not installed, i.e. KEEPER_MAINNET_WS off.
 * The price reader calls this every cycle; the stream is installed at module load before the loop starts, so no pair is lost. */
export function declareStreamPair(a: PublicKey, b: PublicKey): void {
  if (installed) installed.declarePair(a, b);
}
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
