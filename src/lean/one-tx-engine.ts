/**
 * one-tx-engine.ts — the loops of the one-transaction price (rules and builders: one-tx.ts).
 *  CorePoster: watches Hermes; a new price that moved, or a timer, becomes one transaction: verify, post, crank.
 *  PairPusher: watches its own price and the chain's mark; asks the co-signer; sends at most one transaction a slot.
 * Whether a transaction landed is read from the market accounts themselves (websocket), not by polling its status: about one request a transaction.
 */
import { randomBytes } from "node:crypto";
import { PublicKey, type AccountInfo, type Connection, type Context, type TransactionInstruction } from "@solana/web3.js";
import { encodedVaaAddress, trimVaaSignatures, type PythAccumulatorUpdate, type PythFeedUpdate } from "./vendor/percolator-cli/lean/pyth.js";
import { parseRelayCfg } from "./vendor/companions/feedrelay.js";
import { DEFAULT_RULE, agree, coreOneTx, coreUnits, olderMs, pairDue, pairMessage, pairUnits, refusedLeg, bpsApart, type PairAnswer, type PairAsk, type PairKeys, type PairLeg, type Quote, type RelayLeg, type SendRule } from "./one-tx.ts";
import { ed25519Sign, sigOf, v0Message, v1Message, wire, type Signer } from "./tx-v1.ts";
import { createPublicKey, verify } from "node:crypto";

export type ChainConn = Pick<Connection, "getLatestBlockhash" | "getMultipleAccountsInfo" | "onAccountChange" | "onSlotChange" | "removeAccountChangeListener" | "removeSlotChangeListener" | "getMinimumBalanceForRentExemption" | "getSignatureStatuses">;
/** Where the bytes go: the RPC node, or a faster sender by configuration. All of them get the same bytes; one answer is enough. */
export type Send = (raw: Buffer) => Promise<string>;
export function sendTo(urls: string[], fetch_: typeof fetch = fetch, timeoutMs = 3_000): Send {
  return async (raw) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [raw.toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 0 }] });
    return Promise.any(urls.map(async (u) => { const r = await fetch_(u, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(timeoutMs) }), j: any = await r.json(); if (typeof j?.result !== "string") throw new Error(`send: ${String(j?.error?.message ?? r.status).slice(0, 120)}`); return j.result as string; }))
      .catch((e: AggregateError) => { throw new Error((e.errors ?? [e]).map((x: any) => String(x?.message ?? x).slice(0, 100)).join("; ")); });
  };
}

// ---------------------------------------------------------------- what the chain says now
/** The mark in a market account of either Core: 464 bytes (on devnet today, vendored client) or 424 bytes (the rewritten Core, `markPrice @ 280`). */
export function markOf(d: Buffer): bigint { if (d.length === 464) return d.readBigUInt64LE(80); if (d.length === 424) return d.readBigUInt64LE(280); throw new Error(`a market of ${d.length} bytes`); }
export interface LegView { mark: bigint; fastMs: bigint; fastPx: bigint; fastSlot: bigint; crankCount: bigint; slot: number }
/** The marks and the relays' last fast prices by subscription, read once at the start and again every `resyncMs`, because a websocket can go quiet without closing. */
export class ChainView {
  readonly legs = new Map<string, LegView>(); slot = 0; slotAt = 0; private ids: number[] = []; private slotId = -1; private timer: ReturnType<typeof setInterval> | undefined; private readonly on: ((name: string, v: LegView) => void)[] = []; private readonly onS: ((slot: number) => void)[] = [];
  private bh: { blockhash: string; at: number } | null = null;
  constructor(readonly conn: ChainConn, readonly list: RelayLeg[], private readonly o: { now?: () => number; resyncMs?: number; blockhashMs?: number; log?: (l: string) => void } = {}) {}
  private now() { return (this.o.now ?? Date.now)(); }
  onLeg(f: (name: string, v: LegView) => void) { this.on.push(f); } onSlot(f: (slot: number) => void) { this.onS.push(f); }
  private put(l: RelayLeg, slot: number, x: Partial<LegView>) { const v = this.legs.get(l.name) ?? { mark: 0n, fastMs: 0n, fastPx: 0n, fastSlot: 0n, crankCount: 0n, slot: 0 }, n = { ...v, ...x, slot: Math.max(v.slot, slot) }; this.legs.set(l.name, n); for (const f of this.on) f(l.name, n); }
  private market(l: RelayLeg, d: Buffer, slot: number) { this.put(l, slot, { mark: markOf(d) }); }
  private relay(l: RelayLeg, d: Buffer, slot: number) { const c = parseRelayCfg(d); this.put(l, slot, { fastMs: d.readBigUInt64LE(40), fastPx: d.readBigUInt64LE(48), fastSlot: d.readBigUInt64LE(56), crankCount: c.crankCount }); }
  async read() { const ks = this.list.flatMap((l) => [l.market, l.cfg]), a = await this.conn.getMultipleAccountsInfo(ks, "processed"); this.list.forEach((l, i) => { const m = a[2 * i], c = a[2 * i + 1]; if (m) this.market(l, m.data, 0); if (c) this.relay(l, c.data, 0); }); }
  async start() {
    await this.read(); const sub = (k: PublicKey, f: (d: Buffer, slot: number) => void) => this.ids.push(this.conn.onAccountChange(k, (i: AccountInfo<Buffer>, c: Context) => { try { f(i.data, c.slot); } catch (e) { this.o.log?.(`unreadable account ${k.toBase58().slice(0, 8)}: ${(e as Error).message}`); } }, "processed" as any));
    for (const l of this.list) { sub(l.market, (d, s) => this.market(l, d, s)); sub(l.cfg, (d, s) => this.relay(l, d, s)); }
    this.slotId = this.conn.onSlotChange((s) => { if (s.slot <= this.slot) return; this.slot = s.slot; this.slotAt = this.now(); for (const f of this.onS) f(s.slot); });
    this.timer = setInterval(() => { this.read().catch((e) => this.o.log?.(`resync failed: ${String(e?.message ?? e).slice(0, 80)}`)); }, this.o.resyncMs ?? 15_000); this.timer.unref?.(); await this.blockhash();
  }
  /** a blockhash lives 150 slots (32 s at 216 ms); a new one every 8 s, fetched ahead so that no transaction waits for it */
  async blockhash(): Promise<string> {
    const age = this.bh ? this.now() - this.bh.at : Infinity, max = this.o.blockhashMs ?? 8_000;
    if (age > max) { const get = this.conn.getLatestBlockhash("processed").then((b) => { this.bh = { blockhash: b.blockhash, at: this.now() }; }); if (age > 2.5 * max) await get; else { this.bh!.at = this.now() - max / 2; get.catch(() => {}); } }
    return this.bh!.blockhash;
  }
  async stop() { clearInterval(this.timer); for (const i of this.ids) await this.conn.removeAccountChangeListener(i).catch(() => {}); if (this.slotId >= 0) await this.conn.removeSlotChangeListener(this.slotId).catch(() => {}); }
}

// ---------------------------------------------------------------- Core lane
export interface CoreCfg { moveBps: number; /** at least this often (ms) */ maxGapMs: number; /** a market whose crank was refused is left out of the transactions for this long (ms); its price is still posted */ benchMs: number; version: 0 | 1; keepSigs: number; priorityLamports: bigint; confirmMs: number; /** a market whose pair lane spoke within this time (ms) is posted without its crank: the pair's price is the newer one */ pairQuietMs: number }
export const DEFAULT_CORE: CoreCfg = { moveBps: 1, maxGapMs: 5_000, benchMs: 30_000, version: 1, keepSigs: 3, priorityLamports: 0n, confirmMs: 12_000, pairQuietMs: 3_000 };
export interface CoreFeed { feedId: string; leg: RelayLeg }
export interface SentInfo { lane: "core" | "pair"; sig: string; bytes: number; signatures: number; legs: string[]; atMs: number; prices: Record<string, string>; seenMs: Record<string, number> }
export class CorePoster {
  private readonly last = new Map<string, { publish: bigint; price: bigint; at: number }>(); private readonly bench = new Map<string, number>(); private rent = new Map<number, number>(); readonly counts = { sent: 0, landed: 0, refused: 0, lost: 0 };
  readonly cfg: CoreCfg;
  constructor(private readonly o: { view: ChainView; payer: Signer; feeds: CoreFeed[]; shardId: number; send: Send; cfg?: Partial<CoreCfg>; now?: () => number; log?: (l: string) => void; onSent?: (s: SentInfo) => void; sleep?: (ms: number) => Promise<void> }) { this.cfg = { ...DEFAULT_CORE, ...o.cfg }; }
  private now() { return (this.o.now ?? Date.now)(); }
  /** Pure choice: the feeds of an update that are worth a transaction now, and the markets that are cranked with them. */
  plan(u: PythAccumulatorUpdate): { feeds: PythFeedUpdate[]; legs: RelayLeg[]; names: string[] } {
    const t = this.now(), pick = this.o.feeds.map((f) => ({ f, u: u.updates.find((x) => x.feedId.toString("hex") === f.feedId)! })).filter((x) => { if (!x.u) return false; const l = this.last.get(x.f.leg.name); return !l || x.u.publishTime > l.publish; });
    if (!pick.some(({ f, u: x }) => { const l = this.last.get(f.leg.name); return !l || t - l.at >= this.cfg.maxGapMs || bpsApart(x.price, l.price) >= this.cfg.moveBps; })) return { feeds: [], legs: [], names: [] };
    // the program refuses a Pyth price that is older than the last price of the pair lane (984), so such a market is posted without its crank
    const legs = pick.filter(({ f, u: x }) => { const fast = this.o.view.legs.get(f.leg.name)?.fastMs ?? 0n; return (this.bench.get(f.leg.name) ?? 0) <= t && x.publishTime * 1000n >= fast && t - Number(fast) > this.cfg.pairQuietMs; }).map((x) => x.f.leg);
    return { feeds: pick.map((x) => x.u), legs, names: pick.map((x) => x.f.leg.name) };
  }
  async post(u: PythAccumulatorUpdate): Promise<string | null> {
    const p = this.plan(u); if (!p.feeds.length) return null; const vaa = u.numSignatures > this.cfg.keepSigs ? trimVaaSignatures(u.vaa, this.cfg.keepSigs) : u.vaa, sigs = Math.min(u.numSignatures, this.cfg.keepSigs), t = this.now();
    for (const [i, n] of p.names.entries()) this.last.set(n, { publish: p.feeds[i]!.publishTime, price: p.feeds[i]!.price, at: t });
    return this.go({ ...u, vaa, numSignatures: sigs }, p.feeds, p.legs, p.names, t, 0);
  }
  private async go(u: PythAccumulatorUpdate, feeds: PythFeedUpdate[], legs: RelayLeg[], names: string[], t: number, again: number): Promise<string | null> {
    const payer = this.o.payer.publicKey, space = 46 + u.vaa.length; let rent = this.rent.get(space); if (rent === undefined) this.rent.set(space, (rent = await this.o.view.conn.getMinimumBalanceForRentExemption(space)));
    const seed = `p1-${randomBytes(8).toString("hex")}`, ixs = coreOneTx({ payer, seed, encodedVaa: await encodedVaaAddress(payer, seed), update: u, feeds, legs, rentLamports: rent, shardId: this.o.shardId });
    const f = { payer, blockhash: await this.o.view.blockhash(), units: coreUnits(u.numSignatures, feeds.length, legs.length), priorityLamports: this.cfg.priorityLamports }, m = this.cfg.version === 1 ? v1Message(ixs, f) : v0Message(ixs, f), raw = wire(this.cfg.version, m.bytes, [ed25519Sign(m.bytes, this.o.payer)]);
    this.counts.sent++; const sig = await this.o.send(raw); this.o.onSent?.({ lane: "core", sig, bytes: raw.length, signatures: 1, legs: legs.map((l) => l.name), atMs: t, prices: Object.fromEntries(names.map((n, i) => [n, feeds[i]!.price.toString()])), seenMs: Object.fromEntries(names.map((n) => [n, t])) });
    const err = await this.outcome(sig); if (err === null) { this.counts.landed++; return sig; }
    if (err === "lost") { this.counts.lost++; for (const n of names) this.last.delete(n); return null; }
    this.counts.refused++; const bad = refusedLeg(err, ixs, legs, this.cfg.version === 1 ? 0 : f.priorityLamports > 0n ? 2 : 1);
    if (bad && again < 8) { this.bench.set(bad.leg.name, this.now() + (bad.code === 984 ? 2_000 : this.cfg.benchMs)); this.o.log?.(`${bad.leg.name}: the crank was refused with ${bad.code}; the other prices go out without it`); return this.go(u, feeds, legs.filter((l) => l !== bad.leg), names, t, again + 1); }
    for (const n of names) this.last.delete(n); this.o.log?.(`Core transaction refused: ${JSON.stringify(err).slice(0, 160)}`); return null;
  }
  /** the only place where a status is asked for: one transaction a second at most */
  private async outcome(sig: string): Promise<null | "lost" | unknown> {
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), end = this.now() + this.cfg.confirmMs;
    while (this.now() < end) { await sleep(400); try { const s = (await this.o.view.conn.getSignatureStatuses([sig])).value[0]; if (s) return s.err ?? null; } catch { /* asked again */ } } return "lost";
  }
}

// ---------------------------------------------------------------- pair lane
export type AskCoSigner = (q: PairAsk) => Promise<PairAnswer>;
export interface PairCfg { rule: SendRule; version: 0 | 1; priorityLamports: bigint; maxQuoteAgeMs: number; /** budget: the most transactions in an hour (0 = no limit) */ maxPerHour: number; /** the co-signer or the sender failed this often in a row: pause */ failsToPause: number; pauseMs: number }
export const DEFAULT_PAIR: PairCfg = { rule: DEFAULT_RULE, version: 0, priorityLamports: 0n, maxQuoteAgeMs: 1_500, maxPerHour: 0, failsToPause: 5, pauseMs: 5_000 };
export class PairPusher {
  private lastSlot = -1; private busy = false; private again = false; private fails = 0; private pausedUntil = 0; private starts: number[] = []; private readonly sentAt = new Map<string, number>(); private readonly lastMs = new Map<string, number>(); readonly counts = { sent: 0, refusedByCoSigner: 0, failed: 0, landed: 0 }; private readonly waiting = new Map<string, number[]>(); stopped = false;
  readonly cfg: PairCfg;
  constructor(private readonly o: { view: ChainView; key: Signer; keys: PairKeys; legs: RelayLeg[]; quote: (name: string) => Quote | null; ask: AskCoSigner; send: Send; cfg?: Partial<PairCfg>; now?: () => number; log?: (l: string) => void; onSent?: (s: SentInfo) => void; onLanded?: (name: string, timeMs: number, slot: number) => void }) {
    this.cfg = { ...DEFAULT_PAIR, ...o.cfg }; if (!o.key.publicKey.equals(o.keys.a.key)) throw new Error("pair pusher: the key is not pusher a");
    o.view.onSlot(() => void this.step()); o.view.onLeg((n, v) => { const w_ = this.waiting.get(n), ms = Number(v.fastMs); if (!w_?.includes(ms)) return; this.waiting.set(n, w_.filter((x) => x > ms)); this.counts.landed++; this.o.onLanded?.(n, ms, Number(v.fastSlot)); });
  }
  private now() { return (this.o.now ?? Date.now)(); }
  /** a new price: call this too, so that a price that comes in the middle of a slot does not wait for the next one */
  poke() { void this.step(); }
  due(): { leg: RelayLeg; a: Quote }[] {
    const t = this.now(); return this.o.legs.flatMap((leg) => { const a = this.o.quote(leg.name), v = this.o.view.legs.get(leg.name); if (!a || t - a.seenMs > this.cfg.maxQuoteAgeMs || a.seenMs <= (this.lastMs.get(leg.name) ?? 0) || BigInt(a.seenMs) <= (v?.fastMs ?? 0n)) return []; return pairDue(this.cfg.rule, { price: a.price, mark: v?.mark || null, sinceSentMs: t - (this.sentAt.get(leg.name) ?? 0) }) ? [{ leg, a }] : []; });
  }
  async step(): Promise<boolean> {
    if (this.stopped || this.now() < this.pausedUntil || this.o.view.slot <= this.lastSlot) return false; if (this.busy) { this.again = true; return false; }
    const due = this.due(); if (!due.length) return false; const t = this.now();
    if (this.cfg.maxPerHour > 0) { this.starts = this.starts.filter((x) => t - x < 3_600_000); if (this.starts.length >= this.cfg.maxPerHour) return false; this.starts.push(t); }
    this.busy = true; const slot = this.o.view.slot; this.lastSlot = slot;
    try {
      const blockhash = await this.o.view.blockhash(), q: PairAsk = { blockhash, slot: String(slot), version: this.cfg.version, priorityLamports: String(this.cfg.priorityLamports), legs: due.map((d) => ({ name: d.leg.name, price: d.a.price.toString(), seenMs: d.a.seenMs })) };
      let r: PairAnswer; try { r = await this.o.ask(q); } catch (e) { this.counts.refusedByCoSigner++; throw e; }
      const legs: PairLeg[] = due.map((d, i) => { const b = r.legs[i]!; if (b.name !== d.leg.name) throw new Error("the co-signer answered for another market"); return { leg: d.leg, a: d.a, b: { price: BigInt(b.price), seenMs: b.seenMs } }; });
      for (const x of legs) { if (!agree(x.a.price, x.b.price)) throw new Error(`${x.leg.name}: the prices differ`); if (olderMs(x) <= (this.lastMs.get(x.leg.name) ?? 0)) throw new Error(`${x.leg.name}: nothing newer`); }
      const m = pairMessage(legs, this.o.keys, BigInt(slot), { payer: this.o.keys.a.key, blockhash, units: pairUnits(due.map((d) => d.leg)), priorityLamports: this.cfg.priorityLamports }, this.cfg.version), sb = Buffer.from(r.sig, "base64");
      if (!verify(null, m.bytes, createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), this.o.keys.b.key.toBuffer()]), format: "der", type: "spki" }), sb)) throw new Error("the co-signer signed something else");
      const sigs = [ed25519Sign(m.bytes, this.o.key), sb], raw = wire(this.cfg.version, m.bytes, sigs);
      for (const x of legs) { const ms = olderMs(x); this.lastMs.set(x.leg.name, ms); this.sentAt.set(x.leg.name, t); this.waiting.set(x.leg.name, [...(this.waiting.get(x.leg.name) ?? []), ms].slice(-50)); }
      this.o.onSent?.({ lane: "pair", sig: sigOf(sigs), bytes: raw.length, signatures: 2, legs: legs.map((x) => x.leg.name), atMs: t, prices: Object.fromEntries(legs.map((x) => [x.leg.name, ((x.a.price + x.b.price) / 2n).toString()])), seenMs: Object.fromEntries(legs.map((x) => [x.leg.name, olderMs(x)])) });
      this.counts.sent++; await this.o.send(raw); this.fails = 0; return true;
    } catch (e) {
      this.counts.failed++; if (++this.fails >= this.cfg.failsToPause) { this.pausedUntil = this.now() + this.cfg.pauseMs; this.fails = 0; this.o.log?.(`pair lane pauses for ${this.cfg.pauseMs} ms: ${String((e as Error).message).slice(0, 160)}`); } return false;
    } finally { this.busy = false; if (this.again) { this.again = false; void this.step(); } }
  }
}
export type { TransactionInstruction };
