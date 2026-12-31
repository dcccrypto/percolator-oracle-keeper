/**
 * Which call goes to the node next. The relay has CAP calls a second for everything, and this is the one place that gives them out.
 * Order: a fill's first post (closes before openings, and within each the seat that has had the fewest in the last ten seconds, so that nobody fills the line for the others); then in turns a fill that the node has lost, or another try of an order, and reads and questions; then repeats, and those only while RESERVE calls are left for first posts. Reads get one in four at least, while any wait.
 * A fill is repeated from AGAIN ms after its post, each EVERY ms, until it is known as confirmed or the servers have stopped handing it over. No word of it counts as "not confirmed".
 * The relay believes nobody: a fill is kept under all its bytes, not under its name (its first signature), so nobody's broken copy stands for the whole one, and what carries a wrong signature is not kept at all.
 * No clock and no socket in here: `now` comes from outside, and `next()` says what to send.
 */
import bs58 from "bs58"; import { createPublicKey, verify } from "node:crypto";
export const AGAIN = 1200, EVERY = 400, /** a first post that has waited so long comes too late to land */ STALE = 1200, /** the servers hand a fill over each 150 ms, and each 900 ms after its news */ WANTED = 1000, /** slots that a fill can land in, less the one it needs */ LIFE = 9, RESERVE = 20, /** calls without an answer */ OWED = 20, /** the gateway ends a call by then */ GONE = 12_000, PROBE = 500, ASK = 400, /** without a word for so long, a fill is worth a question. On devnet nine of ten are confirmed by then */ OVERDUE = 1000, /** what the node has lost goes this often while there is room */ SOON = 200, KEEP = 10_000, MOST = 5_000;
const TAG = Buffer.from("PLORDER1");
/** a transaction's name, its bytes in the one way to write them, who signs it, and the seat and number of the order in it; undefined: not a transaction */
export function nameOf(raw) {
  const b = Buffer.from(String(raw), "base64"), n = b[0], at = 1 + 64 * n; if (b.length < 66 || n < 1 || n > 8 || b.length < at) return;
  const head = at + (b[at] >= 128 ? 1 : 0), keys = head + 4, by = []; if (b[head] === n && b[head + 3] >= n && b[head + 3] < 128 && b.length >= keys + 32 * n) for (let k = 0; k < n; k++) by.push(b.subarray(keys + 32 * k, keys + 32 * k + 32).toString("hex"));
  const x = { sig: bs58.encode(b.subarray(1, 65)), raw: b.toString("base64"), by, order: "", seat: "", close: false }, i = b.indexOf(TAG); if (i < 0 || b.length < i + 72) return x;
  return { ...x, order: b.subarray(i + 8, i + 48).toString("hex"), seat: b.subarray(i + 8, i + 40).toString("hex"), close: (b[i + 64] & 2) === 2 };
}
const DER = Buffer.from("302a300506032b6570032100", "hex");
/** has everybody signed who has to? The node refuses it otherwise */
export function signed({ raw, by }) {
  const b = Buffer.from(raw, "base64"), text = b.subarray(1 + 64 * b[0]); if (!by.length) return false;
  try { return by.every((k, i) => verify(null, text, createPublicKey({ key: Buffer.concat([DER, Buffer.from(k, "hex")]), format: "der", type: "spki" }), b.subarray(1 + 64 * i, 65 + 64 * i))); } catch { return false; }
}
export class Posts {
  constructor({ cap = 30, burst = 60, now }) {
    Object.assign(this, { cap, burst, now, room: burst, at: now(), /** by their bytes */ fills: new Map(), /** the same by name: one name can stand on several bytes, for the chain looks at the first signature only */ names: new Map(), /** first posts of a seat that went out, by time */ seats: new Map(), reads: [], owed: new Set(), turn: 0, probed: 0, asked: 0, slot: 0, n: { first: 0, again: 0, lost: 0, stale: 0, confirmed: 0, refused: 0, late: 0, unsigned: 0 } });
  }
  /** a server hands a fill over. Returns its name at once; false: there is no room to keep it; null: somebody's signature in it is wrong */
  hand(raw) {
    const id = nameOf(raw); if (!id) return; const t = this.now(), x = this.fills.get(id.raw); if (x) { x.wanted = t; return id.sig; } if (!signed(id)) { this.n.unsigned++; return null; } if (this.fills.size >= MOST) return false;
    /* a fill of the same order is an earlier try only if somebody signed both (anybody can write an order's seat and number into something of his own), and only while it can still land: after that the number is free, and this is a new order */
    const mine = (y) => y.by.some((k) => id.by.includes(k)), old = id.order ? [...this.fills.values()].find((y) => y.order === id.order && mine(y) && this.alive(y, t)) : undefined;
    this.names.set(id.sig, [...(this.names.get(id.sig) ?? []), id.raw]);
    this.fills.set(id.raw, { sig: id.sig, raw: id.raw, by: id.by, order: id.order, seat: id.seat, close: id.close, /** another fill of this order is here: it goes after every order's first */ second: !!old, born: old ? old.born : t, came: t, slot: this.slot, wanted: t, sent: 0, last: 0, over: false, lost: false, known: false }); return id.sig;
  }
  /** a read or a question; resolves when it may go, and throws after `most` ms. `first`: 1 when a close waits for it, 2 for the one question that is asked for all fills */
  read(most = 5000, first = false) { return new Promise((ok, no) => this.reads.push({ at: this.now(), most, first, ok, no })); }
  /** The question for all, those that a close waits for, then the newest: when more is asked than may go, who asked long ago has given up (a server waits 0.7 s), and a queue would answer nobody in time */
  oneRead() { let k = 0; this.reads.forEach((x, i) => { if (+x.first >= +this.reads[k].first) k = i; }); return this.reads.splice(k, 1)[0]; }
  named(sig) { return (this.names.get(sig) ?? []).map((k) => this.fills.get(k)); }
  /** what the chain says of a fill: confirmed, or refused in a confirmed block */
  confirmed(sig, err) { const v = this.named(sig).filter((x) => !x.over); if (!v.length) return; for (const x of v) x.over = true; if (err) v.forEach((x) => this.refused(x)); this.n[err ? "refused" : "confirmed"]++; }
  /** The chain has refused a fill, so the order's number is free: what its trader has signed next with it is no second try of the old one, and waits behind nobody's first post for it */
  refused({ order, by }) {
    const t = this.now(), v = [...this.fills.values()].filter((x) => x.order === order && this.alive(x, t) && x.by.some((k) => by.includes(k))).sort((a, b) => a.came - b.came); if (!order || !v.length || v.some((x) => x.sent)) return;
    v[0].second = false; v[0].born = t;
  }
  /** the node was asked, at the time `at`: it knows the fill, or it does not (then it has lost it, or never had it) */
  status(sig, s, at = this.now()) { if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return this.confirmed(sig, s.err); for (const x of this.named(sig)) if (x.sent) this.word(x, s, at); }
  word(x, s, at) { x.known = !!s; if (s) x.lost = x.missing = false; else if (at - x.last > 800) x.lost = x.missing = true; /* (a slow node's "no" may be older than the post) stays so over the next posts, until the node knows it: they may fall into the same dropped blocks, and at 0.24 s a slot there is no time to ask first */ }
  /** the post did not reach the node: it goes again soon */
  failed(raw) { const x = this.fills.get(raw); if (!x || x.over) return; x.fails = (x.fails ?? 0) + 1; if (x.fails <= 3) { x.lost = true; x.failed = this.now(); } }
  alive(x, t) { return !x.over && t - x.wanted < WANTED && !(this.slot && x.slot && this.slot > x.slot + LIFE); }
  /** fills that are overdue: one question for all of them, at most each ASK ms. What the node does not know stood in a dropped block, and has about a second left to land */
  question() {
    const t = this.now(); if (t - this.asked < ASK) return []; const v = [...this.fills.values()].filter((x) => x.sent && this.alive(x, t)); if (!v.some((x) => t - x.last >= OVERDUE || t - x.sentAt >= AGAIN)) return [];
    this.asked = t; return [...new Set(v.sort((a, b) => a.sentAt - b.sentAt).map((x) => x.sig))].slice(0, 250);
  }
  /** a call has gone out; the function that it returns says that its answer is here */
  out() { const c = { at: this.now() }; this.owed.add(c); return () => { this.owed.delete(c); /* the node answers: what was asked long before is lost, it holds no place */ for (const y of this.owed) if (c.at - y.at > 2000) this.owed.delete(y); }; }
  /** the next thing to send: { fill, why } or { read }; undefined: nothing now */
  next() {
    const t = this.now(); this.room = Math.min(this.burst, this.room + ((t - this.at) / 1000) * this.cap); this.at = t;
    while (this.reads.length && t - this.reads[0].at > this.reads[0].most) { this.n.late++; this.reads.shift().no(new Error("over the cap")); }
    if (this.room < 1) return; for (const y of this.owed) if (t - y.at > GONE) this.owed.delete(y);
    if (this.owed.size >= OWED) { if (t - this.probed < PROBE) return; } // the node, or the gateway before it, does not answer: now and then one call finds out
    const got = this.pick(t); if (!got) return; if (this.owed.size >= OWED) this.probed = t; this.room -= 1; return got;
  }
  /** how many first posts the seat has had that one of these has signed. (What somebody else signed with its name in it does not count against it) */
  had({ seat, by }, t) { let n = 0; for (const k of by) { const v = this.seats.get(seat + k); if (!v) continue; while (v.length && t - v[0] > 10_000) v.shift(); n = Math.max(n, v.length); } return n; }
  /** does x go before y? */
  before(x, y, t) { if (x.close !== y.close) return x.close; const a = this.had(x, t), b = this.had(y, t); return a !== b ? a < b : x.born < y.born; }
  pick(t) {
    let first, lost, again; for (const x of this.fills.values()) {
      if (!this.alive(x, t)) continue;
      if (!x.sent) { if (t - x.born > STALE && !x.second) { x.over = true; this.n.stale++; continue; } if (!x.second) { if (!first || this.before(x, first, t)) first = x; } else if (!lost || (x.close && !lost.close) || (x.close === lost.close && x.came < lost.at)) { lost = x; lost.at = x.came; } continue; }
      if (x.lost && t - x.last >= (x.failed === undefined && this.room <= RESERVE ? EVERY : SOON)) { if (!lost || (x.close && !lost.close) || (x.close === lost.close && x.last < lost.at)) { lost = x; lost.at = x.last; } continue; }
      if (t - (x.sent === 1 ? x.sentAt : x.last) >= (x.sent === 1 ? AGAIN : EVERY) && (!again || x.sent < again.sent || (x.sent === again.sent && x.last < again.last))) again = x;
    }
    /* a node that is slow to answer (half of the places are taken) may well have the lost one: then the reads that first posts wait for go before it */
    if (this.reads.length && (first ? this.turn % 4 === 3 : !lost || this.turn % 2 === 1 || this.owed.size >= OWED / 2)) { this.turn++; this.oneRead().ok(); return { read: true }; }
    const go = (x, why) => { this.turn++; x.sent++; x.last = t; x.sentAt ??= t; x.lost = !!x.missing; x.failed = undefined; this.n[why]++; return { fill: x, why }; };
    if (first) { if (first.seat) for (const k of first.by) this.seats.set(first.seat + k, [...(this.seats.get(first.seat + k) ?? []), t]); return go(first, "first"); } if (lost) return go(lost, "lost"); if (again && this.room > RESERVE) return go(again, "again");
  }
  clean() {
    const t = this.now(); for (const [k, x] of this.fills) if (t - x.wanted > KEEP) { this.fills.delete(k); const v = this.names.get(x.sig).filter((y) => y !== k); if (v.length) this.names.set(x.sig, v); else this.names.delete(x.sig); }
    for (const [k, v] of this.seats) if (t - v.at(-1) > 10_000) this.seats.delete(k);
  }
}
