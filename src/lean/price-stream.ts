/**
 * price-stream.ts — live USD prices of BTC, ETH and SOL from public exchange websockets (no key, no sign-up), for the pushers of the pair lane.
 * Each pusher keeps its own book; its price is the median of the mid prices of the venues it hears. We sign these, never Pyth's data (Pyth's terms).
 */
import type { Quote } from "./one-tx.ts";

export interface VenueTick { venue: string; name: string; price: bigint; atMs: number }
export interface BookCfg { /** a venue counts while it was heard within this time (ms); its prices stand while the connection talks */ liveMs: number; /** fewer venues than this: no price */ minVenues: number; /** a venue this far from the median is left out (bps) */ outlierBps: number }
export const DEFAULT_BOOK: BookCfg = { liveMs: 1_500, minVenues: 2, outlierBps: 30 };
const med = (xs: bigint[]): bigint => { const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), n = s.length; return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2n; };

export class PriceBook {
  private readonly px = new Map<string, bigint>(); private readonly heard = new Map<string, number>(); private readonly subs: ((name: string) => void)[] = [];
  constructor(private readonly cfg: BookCfg = DEFAULT_BOOK, private readonly now: () => number = Date.now) {}
  /** any message of a venue (a heartbeat too): the prices it gave are still its prices */
  alive(venue: string) { this.heard.set(venue, this.now()); }
  /** the connection is gone: its prices no longer count */
  gone(venue: string) { this.heard.delete(venue); for (const k of [...this.px.keys()]) if (k.startsWith(`${venue}|`)) this.px.delete(k); }
  tick(t: VenueTick) { this.alive(t.venue); if (t.price <= 0n || this.px.get(`${t.venue}|${t.name}`) === t.price) return; this.px.set(`${t.venue}|${t.name}`, t.price); for (const f of this.subs) f(t.name); }
  onChange(f: (name: string) => void) { this.subs.push(f); }
  quote(name: string): Quote | null {
    const t = this.now(), all = [...this.heard].filter(([, at]) => t - at <= this.cfg.liveMs).map(([v, at]) => ({ at, p: this.px.get(`${v}|${name}`) })).filter((x): x is { at: number; p: bigint } => x.p !== undefined);
    if (all.length < this.cfg.minVenues) return null; const m = med(all.map((x) => x.p)), near = all.filter((x) => (x.p > m ? x.p - m : m - x.p) * 10_000n <= m * BigInt(this.cfg.outlierBps));
    // the moment that the price stands for: the newest message of the venues that made it
    return near.length < this.cfg.minVenues ? null : { price: med(near.map((x) => x.p)), seenMs: Math.max(...near.map((x) => x.at)) };
  }
}

/** decimal text to 1e-6 units, without floating point */
export const e6 = (s: string): bigint => { const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(s); return m ? BigInt(m[1]!) * 1_000_000n + BigInt(((m[2] ?? "") + "000000").slice(0, 6)) : 0n; };
const mid = (b: unknown, a: unknown): bigint => { const x = e6(String(b)), y = e6(String(a)); return x > 0n && y >= x ? (x + y) / 2n : 0n; };

export interface Venue { name: string; url: string; /** sent after opening */ hello: (names: string[]) => unknown[]; read: (msg: any) => { name: string; price: bigint }[] }
const COIN = (n: string) => `${n}-USD`, KR = (n: string) => `${n}/USD`, BS = (n: string) => `order_book_${n.toLowerCase()}usd`;
export const VENUES: Venue[] = [
  { name: "coinbase", url: "wss://ws-feed.exchange.coinbase.com", hello: (ns) => [{ type: "subscribe", product_ids: ns.map(COIN), channels: ["ticker", "heartbeat"] }], read: (m) => (m.type === "ticker" ? [{ name: String(m.product_id).split("-")[0]!, price: mid(m.best_bid, m.best_ask) }] : []) },
  { name: "kraken", url: "wss://ws.kraken.com/v2", hello: (ns) => [{ method: "subscribe", params: { channel: "ticker", symbol: ns.map(KR), event_trigger: "bbo" } }], read: (m) => (m.channel === "ticker" ? (m.data ?? []).map((d: any) => ({ name: String(d.symbol).split("/")[0]!, price: mid(d.bid, d.ask) })) : []) },
  { name: "bitstamp", url: "wss://ws.bitstamp.net", hello: (ns) => ns.map((n) => ({ event: "bts:subscribe", data: { channel: BS(n) } })), read: (m) => (m.event === "data" && String(m.channel).startsWith("order_book_") ? [{ name: String(m.channel).slice(11, -3).toUpperCase(), price: mid(m.data?.bids?.[0]?.[0], m.data?.asks?.[0]?.[0]) }] : []) },
];

type Sock = Pick<WebSocket, "send" | "close"> & { onopen: any; onmessage: any; onclose: any; onerror: any };
/** Keeps one connection per venue. A closed or silent one is opened again after 1, 2, 4 .. 30 s. */
export function connectVenues(book: PriceBook, names: string[], o: { venues?: Venue[]; make?: (url: string) => Sock; log?: (l: string) => void; silentMs?: number } = {}): { stop: () => void } {
  let stopped = false; const stops: (() => void)[] = [], make = o.make ?? ((u: string) => new WebSocket(u) as unknown as Sock);
  for (const v of o.venues ?? VENUES) {
    let fails = 0, sock: Sock | null = null, last = Date.now(), timer: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      if (stopped) return; const s = (sock = make(v.url)); last = Date.now(); let over = false;
      const end = () => { if (over) return; over = true; book.gone(v.name); try { s.close(); } catch { /* closed already */ } if (!stopped) { timer = setTimeout(open, Math.min(30_000, 1_000 * 2 ** fails++)); o.log?.(`${v.name}: connection lost, again in ${Math.min(30, 2 ** (fails - 1))} s`); } };
      s.onopen = () => { for (const h of v.hello(names)) s.send(JSON.stringify(h)); }; s.onclose = end; s.onerror = end;
      s.onmessage = (e: { data: unknown }) => { if (over) return; last = Date.now(); let m: any; try { m = JSON.parse(String(e.data)); } catch { return; } book.alive(v.name); try { for (const t of v.read(m)) if (names.includes(t.name) && t.price > 0n) { fails = 0; book.tick({ venue: v.name, ...t, atMs: last }); } } catch { /* a message of another form */ } };
    };
    const watch = setInterval(() => { if (sock && Date.now() - last > (o.silentMs ?? 10_000)) { last = Date.now(); sock.onclose?.(); } }, 1_000);
    open(); stops.push(() => { clearInterval(watch); clearTimeout(timer); const s = sock; if (s) { s.onclose = null; s.close(); } });
  }
  return { stop: () => { stopped = true; for (const f of stops) f(); } };
}
