/**
 * KEEPER_MAINNET_WS=on (default off): serve the mainnet pool reads from a websocket account stream instead of polling
 * `getMultipleAccounts` every cycle.
 *
 * How it stays correct:
 *  - every key the price reader asks for is subscribed (`accountSubscribe`, confirmed) the first time it is read;
 *  - a key is only SEEDED from an RPC read made at least `readyMs` after its subscription was opened, so any change after the
 *    read is guaranteed to arrive as a notification (a change before it is in the read itself);
 *  - the cache is served only while the slot subscription is alive (a slot message within `silenceMs`), because an unchanged account
 *    sends no message, so silence alone cannot be told from "nothing changed";
 *  - the context slot reported is the newest slot message minus `slotLag` (confirmed state trails processed), and the cache is
 *    bypassed when the caller's `minContextSlot` (the price reader's slot watermark) is higher, so the watermark logic keeps working;
 *  - every key is re-verified against RPC at least every `resyncMs` (default 30 s), which also catches a missed notification;
 *  - anything not cached, stale, not live, or at another commitment than "confirmed" goes to RPC exactly as before.
 * Nothing else changes: the price math, smoother, breaker and push path see the same account bytes.
 */
import type { AccountInfo, Commitment, Connection, PublicKey, RpcResponseAndContext } from "@solana/web3.js";

export interface WsLike {
  onAccountChange(pk: PublicKey, cb: (info: AccountInfo<Buffer>, ctx: { slot: number }) => void, commitment?: Commitment): number;
  onSlotChange(cb: (u: { slot: number }) => void): number;
}

export interface StreamOptions {
  now?: () => number;
  silenceMs?: number;
  resyncMs?: number;
  readyMs?: number;
  slotLag?: number;
}

interface Entry {
  info: AccountInfo<Buffer> | null;
  slot: number;
  verifiedAt: number;
}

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
  live: boolean;
  lastSlotAgeMs: number | null;
}

export class MainnetAccountStream {
  private readonly entries = new Map<string, Entry>();
  private readonly subs = new Map<string, number>(); // key -> subscribedAt
  private lastSlot = 0;
  private lastSlotAt = 0;
  private readonly now: () => number;
  private readonly silenceMs: number;
  private readonly resyncMs: number;
  private readonly readyMs: number;
  private readonly slotLag: number;
  private c = { servedReads: 0, rpcReads: 0, notifications: 0, fallbackNotLive: 0, fallbackNotSeeded: 0, fallbackResync: 0, fallbackMinSlot: 0 };

  constructor(private readonly ws: WsLike, o: StreamOptions = {}) {
    this.now = o.now ?? Date.now;
    this.silenceMs = o.silenceMs ?? 2_500;
    this.resyncMs = o.resyncMs ?? 30_000;
    this.readyMs = o.readyMs ?? 1_500;
    this.slotLag = o.slotLag ?? 2;
  }

  start(): void {
    this.ws.onSlotChange((u) => {
      if (u.slot > this.lastSlot) this.lastSlot = u.slot;
      this.lastSlotAt = this.now();
    });
  }

  live(): boolean {
    return this.lastSlot > 0 && this.now() - this.lastSlotAt <= this.silenceMs;
  }

  /** The slot the cached state is claimed to be at. */
  asOfSlot(): number {
    return Math.max(0, this.lastSlot - this.slotLag);
  }

  serve(keys: PublicKey[], minContextSlot?: number): RpcResponseAndContext<Array<AccountInfo<Buffer> | null>> | null {
    if (keys.length === 0) return null;
    if (!this.live()) {
      this.c.fallbackNotLive++;
      return null;
    }
    const t = this.now();
    const value: Array<AccountInfo<Buffer> | null> = [];
    for (const k of keys) {
      const e = this.entries.get(k.toBase58());
      if (!e) {
        this.c.fallbackNotSeeded++;
        return null;
      }
      if (t - e.verifiedAt >= this.resyncMs) {
        this.c.fallbackResync++;
        return null;
      }
      value.push(e.info);
    }
    const slot = this.asOfSlot();
    if (minContextSlot !== undefined && slot < minContextSlot) {
      this.c.fallbackMinSlot++;
      return null;
    }
    this.c.servedReads++;
    return { context: { slot }, value };
  }

  /** Called with the result of every real RPC read: opens subscriptions for new keys and seeds the ready ones. */
  observe(keys: PublicKey[], res: RpcResponseAndContext<Array<AccountInfo<Buffer> | null>>): void {
    this.c.rpcReads++;
    const t = this.now();
    keys.forEach((k, i) => {
      const b = k.toBase58();
      const subAt = this.subs.get(b);
      if (subAt === undefined) {
        this.subs.set(b, t);
        try {
          this.ws.onAccountChange(
            k,
            (info, ctx) => {
              const e = this.entries.get(b);
              if (!e) return; // not seeded yet: the seed read (made after the subscription is open) will include this change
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
      if (t - subAt < this.readyMs) return;
      const info = res.value[i] ?? null;
      const e = this.entries.get(b);
      if (!e) this.entries.set(b, { info, slot: res.context.slot, verifiedAt: t });
      else {
        if (res.context.slot >= e.slot) {
          e.info = info;
          e.slot = res.context.slot;
        }
        e.verifiedAt = t;
      }
    });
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
): MainnetAccountStream | null {
  if ((env.KEEPER_MAINNET_WS ?? "off").toLowerCase() !== "on") return null;
  const num = (v: string | undefined, d: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number(v) || d));
  const s = new MainnetAccountStream(ws, {
    resyncMs: num(env.KEEPER_MAINNET_WS_RESYNC_MS, 30_000, 5_000, 120_000),
    silenceMs: num(env.KEEPER_MAINNET_WS_SILENCE_MS, 2_500, 500, 10_000),
  });
  s.start();
  const rawMulti = conn.getMultipleAccountsInfoAndContext.bind(conn) as (k: PublicKey[], c?: ReadCfg) => Promise<RpcResponseAndContext<Array<AccountInfo<Buffer> | null>>>;
  const rawOne = conn.getAccountInfoAndContext.bind(conn) as (k: PublicKey, c?: ReadCfg) => Promise<RpcResponseAndContext<AccountInfo<Buffer> | null>>;
  (conn as unknown as { getMultipleAccountsInfoAndContext: typeof rawMulti }).getMultipleAccountsInfoAndContext = async (keys, cfg) => {
    if (cfgOk(cfg)) {
      const hit = s.serve(keys, cfgMin(cfg));
      if (hit) return hit;
    }
    const res = await rawMulti(keys, cfg);
    if (cfgOk(cfg)) s.observe(keys, res);
    return res;
  };
  (conn as unknown as { getAccountInfoAndContext: typeof rawOne }).getAccountInfoAndContext = async (key, cfg) => {
    if (cfgOk(cfg)) {
      const hit = s.serve([key], cfgMin(cfg));
      if (hit) return { context: hit.context, value: hit.value[0] ?? null };
    }
    const res = await rawOne(key, cfg);
    if (cfgOk(cfg)) s.observe([key], { context: res.context, value: [res.value] });
    return res;
  };
  installed = s;
  return s;
}
