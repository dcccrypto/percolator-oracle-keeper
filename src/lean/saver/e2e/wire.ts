/** saver/e2e/wire.ts — the subscriptions of the nodes of sim.ts, as the JSON that a real node sends, so that wishes/ears.ts is under test too; and closes asked for on the chain, with what became of each */
import { createHash } from "node:crypto";
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import type { Socket } from "../wishes/ears.js";
import type { Sim } from "./sim.js";

/** what a node does with its subscriptions */
export interface EarHabit { /** ms from the block until it tells: from, to */ late?: [number, number]; /** no connection at this time (ms) */ shut?: (t: number) => boolean; /** the slot that it names is so much further */ ahead?: number; /** says nothing of: */ mute?: readonly ("seats" | "logs" | "hash")[]; /** refuses this subscription */ refuses?: string; /** what it tells beside the truth, after each slot */ lies?: (slot: number, tell: (kind: "seats" | "logs" | "hash", value: unknown, slot: number) => void) => void }
interface Open { socket: Socket; h: EarHabit; subs: Map<string, number>; shut: boolean }
const KIND = { accountSubscribe: "hash", programSubscribe: "seats", logsSubscribe: "logs" } as const, HASHES = (n: number) => createHash("sha256").update(`hash ${n}`).digest();
export interface Asked { x: Seat; at: number; /** the first slot with a price that the program takes for it */ can: number | null; /** the slot in which the wish was over: filled (then the position is closed), ended or replaced */ done: number | null }

export class Wire {
  readonly seats: Seat[] = []; readonly asked: Asked[] = []; private readonly was = new Map<string, string>(); private readonly open_: Open[] = []; private seen = 0; private n = 0; /** connections that were opened, subscriptions that were made */ readonly count = { opened: 0, subs: 0 };
  constructor(readonly s: Sim) { this.seen = s.w.landed.length; s.each.push((slot) => this.after(slot)); }

  /** opens connections to nodes that behave like these; the address is `sim:<number>` */
  open(habits: readonly EarHabit[]): (url: string) => Socket {
    return (url) => {
      const h = habits[Number(url.split(":")[1])], { clock } = this.s; this.count.opened++;
      const o: Open = { h, subs: new Map(), shut: false, socket: { onopen: null, onmessage: null, onclose: null, onerror: null, close: () => { o.shut = true; }, send: (x) => { const m = JSON.parse(x), kind = KIND[m.method as keyof typeof KIND]; this.count.subs++; void clock.sleep(60).then(() => { if (o.shut) return; if (h.refuses === m.method) return o.socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } }) }); o.subs.set(kind, 1_000 + this.n); o.socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: m.id, result: 1_000 + this.n++ }) }); }); } } };
      this.open_.push(o); void clock.sleep(80).then(() => { if (o.shut) return; if (h.shut?.(this.s.t)) { o.shut = true; o.socket.onclose?.(); } else o.socket.onopen?.(); }); return o.socket;
    };
  }
  private tell(o: Open, kind: "seats" | "logs" | "hash", value: unknown, slot: number): void {
    if (o.h.mute?.includes(kind)) return; const [a, b] = o.h.late ?? [400, 900]; void this.s.clock.sleep(a + (b - a) * this.s.dice()).then(() => { const sub = o.subs.get(kind); if (o.shut || sub === undefined) return; o.socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method: `${kind}Notification`, params: { subscription: sub, result: { context: { slot: slot + (o.h.ahead ?? 0) }, value } } }) }); });
  }
  private all(kind: "seats" | "logs" | "hash", value: unknown, slot: number): void { for (const o of this.open_) if (!o.shut) this.tell(o, kind, value, slot); }
  static seat(key: string, program: PublicKey, data: Buffer): unknown { return { pubkey: key, account: { data: [data.toString("base64"), "base64"], owner: program.toBase58(), lamports: 1, executable: false, rentEpoch: 0 } }; }
  private after(slot: number): void {
    const { w } = this.s, rc = w.ids.risk_controller; for (let i = this.open_.length - 1; i >= 0; i--) { const o = this.open_[i]; if (!o.shut && o.h.shut?.(this.s.t)) { o.shut = true; o.socket.onclose?.(); } if (o.shut) this.open_.splice(i, 1); }
    const h = Buffer.alloc(48); h.writeUInt32LE(150, 0); HASHES(slot).copy(h, 8); this.all("hash", { data: [h.toString("base64"), "base64"], owner: "", lamports: 1 }, slot);
    for (const x of this.seats) { const k = x.seat.toBase58(), d = w.get(x.seat)?.data, t = d ? d.toString("base64") : ""; if (this.was.get(k) === t) continue; this.was.set(k, t); if (d && d[6] === 1) this.all("seats", Wire.seat(k, rc, d), slot); }
    for (const x of w.landed.slice(this.seen)) if (x.ops.some((o) => o.startsWith("risk_controller:"))) { const e = x.err?.split(":"); this.all("logs", { signature: x.sig, err: e ? { InstructionError: [Number(e[0]), { Custom: Number(e[1]) }] } : null, logs: x.logs }, x.slot); } this.seen = w.landed.length;
    for (const o of this.open_) o.h.lies?.(slot, (kind, value, at) => this.tell(o, kind, value, at));
    for (const a of this.asked) { if (a.done !== null) continue; if (a.can === null && Number(w.feedOf(a.x.pool.l.feed as PushFeed).publishSlot) >= a.at + 15) a.can = slot; const d = w.get(a.x.seat)?.data; if (!d || d[6] === 0 || Number(d.readBigUInt64LE(128)) !== a.at) a.done = slot; }
  }

  sit(p: Pool, usd: number, buys: boolean, marginBps = 9_000): Seat { const x = this.s.sit(p, usd, buys, marginBps); this.seats.push(x); return x; }
  /** the accounts that our page adds to its transaction: market, pool, portfolio, relay, price */
  static more(x: Seat): PublicKey[] { const { keys, l } = x.pool; return [keys.market, keys.lpPortfolio, x.pfl, l.relay, l.feed.key]; }
  /** the owner asks for a close (all of it, at any price). `more`: accounts behind the three of the program; none: not from our page */
  ask(x: Seat, o: { qty?: bigint; worst?: bigint; more?: readonly PublicKey[] } = {}): boolean {
    const { w } = this.s, k = x.pool.keys, own = { seat: x.seat, signer: x.kp.publicKey }, ix = ord.askClose(k, { ...own, qty: o.qty ?? ord.ALL, ...(o.worst ? { worst: o.worst } : {}) }); ix.keys.push(...(o.more ?? Wire.more(x)).map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })));
    const ixs = [...(w.get(x.seat)!.data[6] === 1 ? [ord.dropClose(k, own)] : []), ix], r = w.send(ixs, [x.kp]); if (!r.ok) return false; const sig = bs58.encode(createHash("sha512").update(`ask ${this.n++}`).digest());
    this.s.named.set(sig, ixs.flatMap((i) => [...i.keys.map((y) => y.pubkey), i.programId])); this.all("logs", { signature: sig, err: null, logs: r.logs }, w.slot); this.asked.push({ x, at: w.slot, can: null, done: null }); return true;
  }
  /** slots from the first price that the program takes until it was filled; Infinity: it was not */
  took(l: readonly Asked[] = this.asked): number[] { return l.map((a) => (a.done === null || a.done > a.at + 151 || this.s.open(a.x) ? Infinity : a.done - (a.can ?? a.done))).sort((a, b) => a - b); }
}
