/**
 * saver/saver.ts — the process that keeps the pools' money: it moves the marks, closes seats below their line (op 22, Op 12) and does the stop of a pool (ops 21, 16, 23). Nothing else.
 *
 * One Saver listens to one node; there is one for each (lanes.ts), and none knows of the others. Every second or so: read (reader.ts), work out what is due (work.ts), send it. Two rules:
 *   the chain decides    what is due comes from the last answer alone. Whoever is due is sent for in every look that still shows it; nobody is put off for what happened to him or to others (excepted: what has `every`, and a mark that may rest, `Job.pause`)
 *   nobody waits for another    a look does not wait for what is on its way; one seat (or one pair) in a transaction, except op 22, which leaves out who is well, and prices and refreshes, where the
 *                        refusal names the one that is dropped. Who is in one op 22 together is drawn anew each time
 * What it remembers: the newest bytes of each account, since when each thing is due and when it was last sent (for the fee, and to see the effect before it is sent again), one blockhash. A restart loses nothing.
 * When there is more to do than places, they are drawn by lot, each with the chance of the money that stands on it.
 * Launches, fees, records, owners' wishes, tidying: another process (helper.ts). Whether this one does its work is said by a third (outsider.ts), not by itself.
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, Transaction, VersionedTransaction, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { refusal, type Fired } from "../rewrite/answers.js";
import { TX_MAX, errText, txSize } from "../rewrite/core.js";
import { closeUnder } from "../rewrite/vendor/companions/orders.js";
import type { Nodes } from "./nodes.js";
import type { Purse } from "./purse.js";
import { EXTRA, LOOK_MS, Reader, type Pins } from "./reader.js";
import { UNDER_MOST, due, standing, type Job, type Kind } from "./work.js";

/** the time between two looks */ const LEAST_MS = 1_000, MOST_MS = 5_000; const SEND_MS = 4_000; /** so many requests at once: nodes refuse more, or a second's worth */ const BURST = 20;
/** The compute units that a transaction may use, by what is in it: a higher fee is paid for each unit asked for, used or not. The real programs use less than half (`Sim.fullest`): so much for an instruction, and for each seat of ops 22 and 23. What is not in the list may use OTHER_UNITS */
const UNITS = 25_000, LEAST_UNITS = 50_000, OTHER_UNITS = 400_000, MOST_UNITS = 1_400_000, KNOWN: ReadonlySet<Kind> = new Set(<const>["mark", "ask", "fill", "refresh", "clear", "under", "two"]);
/** work of one kind on one market has a clock of its own; a mark that may rest (`Job.pause`) is another kind than one that may not */ const sort = (j: Job): string => `${j.pause === undefined ? j.kind : "rest"}:${j.market}`;
/** what was sent is sent again when a look so many slots later still shows it */ export const SEEN_SLOTS = 5; /** what has not landed after so many more hardly does */ const LANDS = 10; /** while other work is due, what comes after it (`Job.after`) has a place in one look of so many */ const TURNS = 4;
/** a whole turn of the two ways that work.ts takes with a mark that does not move */ const TURN = 48;
/** a blockhash serves for this long, and for OLD_MS when no new one is to be had (it lives for 150 slots, 30 s at the fastest) */ const HASH_MS = 10_000, OLD_MS = 20_000;
/** The fee a unit in micro-lamports: at first, and four times as much for every STEP_SLOTS that this very thing waits since it was sent first (not when it may be that the program leaves him alone: that would be paid for ever). Nothing else raises it, and the next thing begins at the bottom.
 * Marks are due all day; what is about a seat is rare and has money on it, so that is offered at the top when it is sent again */ const FEE = 5_000, STEP_SLOTS = 12, SEAT_STEP_SLOTS = 1;
interface Due { since: number; /** when it was sent first: what waits for its place is not late, only what does not work is */ first: number | null; sent: number; tries: number; /** of a market's mark: where it stood then */ of?: bigint; /** and when a node last refused a transaction of ours for it */ no?: number }

/** one transaction: its parts */ type Load = Job[][];

export class Saver extends Reader {
  readonly due = new Map<string, Due>(); private hash: { is: string; ms: number } | null = null; readonly sends = { sent: 0, refused: 0, lost: 0 };
  constructor(readonly o: { nodes: Nodes; pins: Pins; payer: Keypair; live: boolean; /** requests a minute that we may make */ perMin: number; feeMost?: number; /** what it may pay above the lowest fee (none: nothing) */ purse?: Purse; dice?: () => number; log: (l: string) => void }) { super(o); }

  /** halves of what was refused that this look has sent: never more than it had places, and the next one counts them as its own requests */ private halves = 0; private halvesMost = 0;
  /** what was due at the last look */ private jobs: Job[] = [];
  /** more is due than there were places for: then a second look at who waits is worth less than a place */ private short = false;
  protected override get apart(): number { return 30_000 / this.o.perMin; }
  /** a fifth of the requests */ protected override get most(): number { return this.short ? 1 : Math.max(1, Math.min(4, Math.floor((this.o.perMin * MOST_MS) / 60_000 / 5))); }

  async run(stop: AbortSignal): Promise<void> { while (!stop.aborted) await this.o.nodes.clock.sleep(await this.round().catch((e) => { this.say("round", `ROUND failed: ${errText(e).slice(0, 200)}`); return LEAST_MS; })); }
  /** one look and what follows from it; gives back the pause until the next one */
  async round(): Promise<number> {
    const t = this.now, { nodes, perMin } = this.o, from = nodes.asked, sent = new Map<string, 1 | 2>(), well = new Map<string, number>(); for (const j of this.jobs) if ((this.due.get(j.id)?.sent ?? -Infinity) > -Infinity) for (const k of j.who) if (j.after) well.set(k, this.due.get(j.id)!.sent); else if (sent.get(k) !== 2) sent.set(k, j.kind === "ask" || j.kind === "fill" ? 2 : 1);
    // (who is well and was asked for after the last day of his pool is read until that close would be seen, beside all others and not in their place: a market whose seats do not add up is asked for again)
    // (read is for whom something was sent, with his owner when it was about his mark; and who is near his line. So what has to be read is never more than what was sent, however many win from a pool)
    await this.see((r, pool) => (!pool ? 2 : sent.get(r.p.key) ?? ((standing(r.p, pool.m, pool.feed) ?? 1e9) < 1_100 ? 1 : r.slot < (well.get(r.p.key) ?? -Infinity) + LANDS ? EXTRA : 0)));
    const asked = nodes.asked - from + this.halves, n = this.send(this.plan(), Math.max(3, Math.floor(Math.min(Math.max(BURST, perMin / 60), (perMin * MOST_MS) / 60_000)) - asked));
    return Math.max(50, Math.min(MOST_MS, Math.max(LEAST_MS, ((asked + n) * 60_000) / perMin)) - (this.now - t));
  }

  /** what is due on each market; one that can not be worked out does not keep the others from it */
  protected wants(late: (id: string) => number): Job[] { const { percolator, dex } = this.o.pins; return [...this.pools.values()].flatMap(({ pool }) => { try { return due(pool, percolator, dex, BigInt(this.slot), late); } catch (e) { this.say(`due:${pool.m.key}`, `DUE ${pool.name}: ${errText(e).slice(0, 160)}`); return []; } }); }
  /** the same, and since when */
  plan(): Job[] {
    // (how long a mark was tried in vain starts anew when a look sees another price. Not while ours was refused within a whole turn of work.ts: then it can be the other way that moved it, and that says nothing about the usual one)
    for (const [k, { pool: { m } }] of this.pools) { const d = this.due.get(`mark:${k}`); if (d && d.of !== m.markPrice && this.slot - (d.no ?? -Infinity) >= TURN) this.due.delete(`mark:${k}`); }
    const out: Job[] = [], seen = new Set<string>(), late = (id: string) => { const d = this.due.get(id); return d && d.first !== null ? this.slot - d.first : 0; };
    for (const j of this.wants(late)) { if (j.kind === "mark") j.id += `:${this.pools.get(j.market)!.pool.m.lastOracleSlot}${j.pause === undefined ? "" : ":rest"}`; out.push(j); for (const id of [j.id, sort(j)]) { seen.add(id); if (!this.due.has(id)) this.due.set(id, { since: this.slot, first: null, sent: -Infinity, tries: 0, of: this.pools.get(j.market)!.pool.m.markPrice }); }}
    for (const [id, d] of this.due) if (!seen.has(id) && !(d.first !== null && this.kept(id))) this.due.delete(id); return (this.jobs = out);
  }
  /** the instructions of one part of a transaction: one job, or several seats of one pool in one op 22 */
  private made(l: readonly Job[]): TransactionInstruction[] { if (!l[0].seat) return l[0].ixs(); const { pool } = this.pools.get(l[0].market)!; return [...(l[0].first?.() ?? []), closeUnder(pool.keys, { relayCfg: pool.relay, source: pool.source, seats: l.map((j) => j.seat!) })]; }
  /** Sends what is due as far as there are places; does not wait for the answers. Gives back how many transactions */
  send(jobs: readonly Job[], places: number): number {
    this.halvesMost = places; this.halves = 0;
    const dice = this.o.dice ?? Math.random, is = (j: Job, part: number) => Math.min(this.pools.get(j.market)!.slot, ...j.who.map((k) => this.rows.get(k)?.slot ?? 0)) >= (j.every ? Math.max(this.due.get(j.id)!.sent, this.due.get(j.id)!.since) + j.every : this.due.get(j.id)!.sent + Math.max(SEEN_SLOTS, (j.pause ?? 0) * part)), /** (when the pause of one mark is over, those go along whose half is: so they come to go together, as many as a transaction holds, and not each in its own) */ part = jobs.some((j) => j.pause !== undefined && is(j, 1)) ? 0.5 : 1, ready = jobs.filter((j) => is(j, part)), mix = <T>(l: readonly T[]) => l.map((x) => ({ x, n: dice() })).sort((a, b) => a.n - b.n).map((y) => y.x), loads: Load[] = [];
    // several parts in one transaction as far as it holds them: only what the refusal can name
    const pack = (l: readonly Job[][], most: number) => { let open: Load | null = null, had: TransactionInstruction[] = []; for (const x of l) { const more = this.made(x); if (open && open.length < most && txSize([...had, ...more], this.o.payer.publicKey) + 12 <= TX_MAX) { open.push(x); had.push(...more); } else { loads.push((open = [x])); had = [...more]; } } }, of = (kind: string) => mix(ready.filter((j) => j.kind === kind)).map((j) => [j]);
    pack(of("mark"), 8); pack(of("refresh"), 6); pack(of("ask"), 8);
    // op 22: the more often it did not work, the smaller the company
    const pools = new Map<string, Job[]>(); for (const j of ready) if (j.kind === "under") { const k = `${j.market}/${j.after ? "!" : ""}${j.first ? "+" : j.every ? "~" : ""}${j.sure ? Math.min(2, this.due.get(j.id)!.tries >> 1) : 0}`, l = pools.get(k); if (l) l.push(j); else pools.set(k, [j]); } else if (j.kind !== "mark" && j.kind !== "refresh" && j.kind !== "ask") loads.push([[j]]);
    const full: Job[][] = [], some: Job[][] = [], ago = (...l: Job[]) => Math.max(0, ...l.map((j) => this.due.get(j.id)!.sent)); for (const [k, l] of pools) { const n = Number(k.at(-1)), most = [UNDER_MOST - (l[0].first ? 1 : 0), 3, 1][n], all = l[0].after ? mix(l).sort((a, b) => ago(a) - ago(b)) : mix(l); for (let i = 0; i < all.length; i += most) { const g = all.slice(i, i + most); if (n || g[0].first) loads.push([g]); else (g.length === most ? full : some).push(g); } } for (const g of full) loads.push([g]); /* (who comes after all others shares a transaction with none of them, and those go together whose turn it is) */ const rank = (j: Job) => (j.after ? 2 : j.every ? 1 : 0); for (const r of [0, 1, 2]) pack(some.filter((g) => rank(g[0]) === r).sort((a, b) => (r === 2 ? ago(...a) - ago(...b) : b.length - a.length)), 3);
    const worth = (l: Load) => l.flat().reduce((n, j) => n + Number(j.worth) * (j.kind === "ask" ? 2 : 1), 1), /** what comes after all others (their lot is never below -28) goes in turns, and by lot among those who never had one */ lot = (l: Load) => { const m = Math.log(Math.max(1e-12, dice())) / worth(l); return { l, m, n: idle(l) ? -1_000 - ago(...l.flat()) : m }; }, idle = (l: Load) => l.every((x) => x.every((j) => j.after)), /** (and at most in a quarter of the places, one at least, and while other work is due only in every fourth look: each request puts the next look off, also for those that work has to wait for) */ few = this.stats.looks % TURNS && jobs.some((j) => !j.after && !j.every && !j.pause) ? 0 : Math.max(1, places >> 2), chosen = loads.map(lot).sort((a, b) => b.n - a.n || b.m - a.m).slice(0, places).map((x) => x.l).filter((l, i, all) => !idle(l) || all.slice(0, i).filter(idle).length < few); this.short = loads.filter((l) => !idle(l)).length > places;
    // the heaviest at once, the others one by one, twice as fast as we may ask on average: a node that counts seconds refuses what comes in a heap
    for (const [i, l] of chosen.entries()) void (async () => { if (i) await this.o.nodes.clock.sleep((i * 30_000) / this.o.perMin); await this.fire(i ? this.still(l) : l); })().catch((e) => this.say("fire", `SENDING failed: ${errText(e).slice(0, 200)}`)); return chosen.length;
  }
  /** what of it is still due: a look since then can have shown that some of it is done */
  private still(load: Load): Load { return load.filter((l) => l.every((j) => this.due.has(j.id) && this.pools.has(j.market))); }
  /** this one is about to be replaced: it starts no further transaction */ protected get leaving(): boolean { return false; }
  /** these are about to be sent */ protected tried(_: readonly Job[]): void {}
  /** what is known of the sends of this job stays also while it has no place among the jobs */ protected kept(_: string): boolean { return false; }
  private async fire(load: Load): Promise<void> {
    if (!load.length || this.leaving) return; const at = this.slot, jobs = load.flat(), all = jobs.map((j) => this.due.get(j.id)!); this.tried(jobs); for (const d of [...all, ...jobs.map((j) => this.due.get(sort(j)))]) if (d) { d.sent = at; d.first ??= at; }
    const up = Math.max(...jobs.map((j, i) => (j.sure ? Math.floor((at - all[i].first!) / (j.kind === "mark" ? STEP_SLOTS : SEAT_STEP_SLOTS)) : 0))), tries = Math.max(...all.map((d) => d.tries++)), parts = load.map((l) => this.made(l)), text = `${jobs[0].text}${jobs.length > 1 ? ` and ${jobs.length - 1} more` : ""}`;
    const units = Math.max(LEAST_UNITS, Math.min(MOST_UNITS, load.reduce((n, l, i) => n + (KNOWN.has(l[0].kind) ? UNITS * (parts[i].length + (l[0].seat ? l.length : l[0].kind === "two" ? 2 : 0)) : OTHER_UNITS), 0)));
    // (above the lowest fee only what the purse has. Not enough for this step: the lowest, so that it saves up for it; a step in between would be paid for and not land)
    const { purse, feeMost = 1_000_000 } = this.o, stake = jobs.reduce((n, j) => n + (j.stake ?? 0n), 0n), over = (fee: number) => ((fee - FEE) * units) / 1e6; const wanted = Math.min(feeMost, FEE * 4 ** up), fee = wanted > FEE && !purse?.take(over(wanted), stake) ? Math.min(feeMost, FEE) : wanted;
    const r = await this.hand(parts.flat(), fee, units, tries); if (r.ok) { this.sends.sent++; this.o.log(`SENT ${text} | ${r.sig}`); return; }
    if (!r.refused) { this.sends.lost++; for (const d of all) d.sent = -Infinity; this.say("send", `NOT SENT ${text}: ${r.why}`); return; }
    this.sends.refused++; this.say(`no:${jobs[0].id}`, `REFUSED ${text}: ${r.code ?? ""} ${r.why}`); if (load.length === 1 && jobs.length > 1 && r.index === parts[0].length - 1 && this.halves + 2 <= this.halvesMost) { this.halves += 2; const h = Math.ceil(jobs.length / 2); await Promise.all([jobs.slice(0, h), jobs.slice(h)].map((l) => this.fire(this.still([l])))); return; } /* (op 22 does not say whom it refused: each half goes alone) */ let n = 0; const which = r.index < 0 ? -1 : parts.findIndex((p) => (n += p.length) > r.index); for (const j of load.length < 2 ? jobs : load[which] ?? []) { const d = j.kind === "mark" && this.due.get(`mark:${j.market}`); if (d) d.no = this.slot; } if (load.length < 2 || which < 0) return;
    await this.fire(this.still(load.filter((_, i) => i !== which)));
  }
  private async hand(ixs: readonly TransactionInstruction[], fee: number, units: number, skip: number): Promise<Fired> {
    try {
      const { nodes, payer, live } = this.o, tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: await this.blockhash() }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: units - (this.count = (this.count + 1) % 5_000) }), ...ixs, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee })); if (!live) { /* (nothing is signed; the node says what the programs would) */ const { value: v } = await nodes.ask("simulateTransaction", (c) => c.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, commitment: "confirmed" }), { ms: SEND_MS, skip }); return v.err ? refusal({ message: JSON.stringify(v.err), logs: v.logs ?? [] }) : { ok: true, sig: "DRY" }; } tx.sign(payer); const raw = tx.serialize(), sig = bs58.encode(tx.signature!);
      const give = (skip: number) => nodes.ask<Fired>("sendTransaction", (c) => c.sendRawTransaction(raw, { preflightCommitment: "confirmed" }).then(() => ({ ok: true as const, sig }), (e) => { const r = refusal(e); if (/already been processed/i.test(r.why)) return { ok: true as const, sig }; if (/blockhash not found/i.test(r.why)) this.hash = null; if (r.refused) return r; throw e; }), { ms: SEND_MS, skip }), answer = await give(skip);
      if (answer.ok && skip >= 2) void give(skip + 1).catch(() => undefined); return answer; // (it was sent before and nothing came of it: the same bytes once more, through the next node. They can land only once)
    } catch (e) { return refusal(e); }
  }
  /** (each try has bytes of its own: the same ones do nothing when they have landed already) */ private count = 0;
  private async blockhash(): Promise<string> {
    const t = this.now, had = this.hash; if (had && t - had.ms < HASH_MS) return had.is; const next = (this.asking ??= this.o.nodes.ask("getLatestBlockhash", (c) => c.getLatestBlockhash("confirmed"), { ms: LOOK_MS, skip: 0 }).then((r) => { this.hash = { is: r.blockhash, ms: t }; return r.blockhash; }).finally(() => { this.asking = null; })); if (had && t - had.ms < OLD_MS) { next.catch(() => undefined); return had.is; } return next;
  } private asking: Promise<string> | null = null;

  /** for so long no look has shown anything, or nothing newer. (A market that can not be read is in `unread`: no reason to end a process that saves the others) */ get sinceLookMs(): number { return this.now - Math.min(this.lookMs, this.slotMs); }
  /** facts for whoever judges (outsider.ts): this process does not say of itself that it is well */
  facts(): Record<string, unknown> { return { slot: this.slot, sinceLookMs: this.sinceLookMs, markets: this.pools.size, seats: this.rows.size, open: [...this.live()].length, doesNotAddUp: [...this.pools.keys()].filter((k) => this.hidden(k)), unread: [...this.live()].filter((k) => this.now - (this.read.get(k)?.ms ?? -Infinity) > 60_000), due: [...this.due].filter(([, d]) => this.slot - d.since >= STEP_SLOTS).map(([id, d]) => ({ id, slots: this.slot - d.since, tries: d.tries })).slice(0, 50), requests: this.o.nodes.calls, /** SOL that it may still pay above the lowest fee */ purse: Number(((this.o.purse?.left ?? 0) / 1e9).toFixed(4)), ...this.stats, ...this.sends }; }
}
/** the facts of the one that sees best, and a few of each */
export const factsOf = (l: readonly Saver[]): Record<string, unknown> => { const best = [...l].sort((a, b) => a.sinceLookMs - b.sinceLookMs)[0]; return { ...best.facts(), nodes: l.map((x) => ({ slot: x.slot, sinceLookMs: Math.round(x.sinceLookMs), markets: x.pools.size, failed: x.stats.failed, ...x.sends })) }; };
