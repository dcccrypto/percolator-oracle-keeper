/**
 * saver/saver.ts — the process that keeps the pools' money: it moves the marks, closes seats below their line (op 22, Op 12) and does the stop of a pool (ops 21, 16, 23). Nothing else.
 *
 * Every second or so: read (reader.ts), work out what is due (work.ts), send it. Two rules:
 *   the chain decides    what is due comes from the last answer alone. Whoever is due is sent for in every look that still shows it; nobody is put off for what happened to him or to others
 *   nobody waits for another    a look does not wait for what is on its way; one seat (or one pair) in a transaction, except op 22, which leaves out who is well, and prices and refreshes, where the
 *                        refusal names the one that is dropped. Who is in one op 22 together is drawn anew each time
 * What it remembers: the newest bytes of each account, since when each thing is due and when it was last sent (for the fee, and to see the effect before it is sent again), one blockhash. A restart loses nothing.
 * When there is more to do than places, they are drawn by lot, each with the chance of the money that stands on it.
 * Launches, fees, records, owners' wishes, tidying: another process (rewrite/launch.ts). Whether this one does its work is said by a third (outsider.ts), not by itself.
 */
import bs58 from "bs58";
import { ComputeBudgetProgram, Transaction, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import { refusal, type Fired } from "../rewrite/chain.js";
import { TX_MAX, errText, txSize } from "../rewrite/core.js";
import { closeUnder } from "../rewrite/vendor/companions/orders.js";
import type { Nodes } from "./nodes.js";
import { LOOK_MS, Reader, type Pins } from "./reader.js";
import { LATE, UNDER_MOST, due, pastStop, standing, type Job } from "./work.js";

/** the time between two looks */ const LEAST_MS = 1_000, MOST_MS = 5_000; const SEND_MS = 4_000;
/** what was sent is sent again when a look so many slots later still shows it */ const SEEN_SLOTS = 5;
/** a blockhash serves for this long, and for OLD_MS when no new one is to be had (it lives for 150 slots, 30 s at the fastest) */ const HASH_MS = 10_000, OLD_MS = 20_000;
/** the fee a unit in micro-lamports: at first, and four times as much for every STEP_SLOTS that the thing is due (not when it may be that the program leaves him alone: that would be paid for ever) */ const FEE = 5_000, STEP_SLOTS = 12;
interface Due { since: number; sent: number; tries: number }

export class Saver extends Reader {
  readonly due = new Map<string, Due>(); private hash: { is: string; ms: number } | null = null; readonly sends = { sent: 0, refused: 0, lost: 0 };
  constructor(readonly o: { nodes: Nodes; pins: Pins; payer: Keypair; live: boolean; /** requests a minute that we may make */ perMin: number; feeMost?: number; dice?: () => number; log: (l: string) => void }) { super(o); }
  protected override back(slot: number): void { for (const d of this.due.values()) { d.since = Math.min(d.since, slot); d.sent = -Infinity; } }

  async run(stop: AbortSignal): Promise<void> { while (!stop.aborted) await this.o.nodes.clock.sleep(await this.round().catch((e) => { this.say("round", `ROUND failed: ${errText(e).slice(0, 200)}`); return LEAST_MS; })); }
  /** one look and what follows from it; gives back the pause until the next one */
  async round(): Promise<number> {
    const t = this.now, { nodes, perMin } = this.o, from = nodes.asked, over = new Map<string, boolean>();
    await this.see((r, pool) => { if (!pool) return true; let o = over.get(pool.m.key); if (o === undefined) over.set(pool.m.key, (o = pastStop(pool, BigInt(this.slot)))); return o || this.marks.get(r.p.key)?.state === 2 || (standing(r.p, pool.m, pool.feed) ?? 1e9) < 1_100; });
    const asked = nodes.asked - from, sent = this.send(this.plan(), Math.max(3, Math.floor((perMin * MOST_MS) / 60_000) - asked));
    return Math.max(50, Math.min(MOST_MS, Math.max(LEAST_MS, ((asked + sent) * 60_000) / perMin)) - (this.now - t));
  }

  /** what the last answers show as due, and since when */
  plan(): Job[] {
    const { pins } = this.o, out: Job[] = [], seen = new Set<string>(), late = (id: string) => { const d = this.due.get(id); return d ? this.slot - d.since : 0; };
    for (const { pool } of this.pools.values()) try { for (const j of due(pool, pins.percolator, pins.dex, BigInt(this.slot), late)) { if (j.kind === "mark") j.id += `:${pool.m.lastOracleSlot}`; out.push(j); for (const id of [j.id, `${j.kind}:${j.market}`]) { seen.add(id); if (!this.due.has(id)) this.due.set(id, { since: this.slot, sent: -Infinity, tries: 0 }); } } } catch (e) { this.say(`due:${pool.m.key}`, `DUE ${pool.name}: ${errText(e).slice(0, 160)}`); }
    for (const id of this.due.keys()) if (!seen.has(id)) this.due.delete(id); return out;
  }
  /** Sends what is due as far as there are places; does not wait for the answers. Gives back how many transactions */
  send(jobs: readonly Job[], places: number): number {
    const dice = this.o.dice ?? Math.random, ready = jobs.filter((j) => { const p = this.pools.get(j.market)!; return p.slot >= this.due.get(j.id)!.sent + SEEN_SLOTS; }), mix = <T>(l: readonly T[]) => l.map((x) => ({ x, n: dice() })).sort((a, b) => a.n - b.n).map((y) => y.x), loads: Job[][] = [];
    const pack = (l: readonly Job[], most: number) => { const size = (g: readonly Job[]) => txSize(g.flatMap((j) => j.ixs()), this.o.payer.publicKey) + 12; let open: Job[] | null = null; for (const j of l) { if (open && open.length < most && size([...open, j]) <= TX_MAX) open.push(j); else loads.push((open = [j])); } };
    pack(mix(ready.filter((j) => j.kind === "mark")), 8); const marks = loads.length; pack(mix(ready.filter((j) => j.kind === "refresh")), 6);
    const pools = new Map<string, Job[]>(); for (const j of ready) if (j.kind === "under") pools.set(`${j.market}/${Math.min(2, Math.floor((this.slot - this.due.get(j.id)!.since) / LATE))}`, [...(pools.get(`${j.market}/${Math.min(2, Math.floor((this.slot - this.due.get(j.id)!.since) / LATE))}`) ?? []), j]); else if (j.kind !== "mark" && j.kind !== "refresh") loads.push([j]);
    for (const [k, l] of pools) { const most = [UNDER_MOST, 3, 1][Number(k.slice(k.indexOf("/") + 1))], all = mix(l); for (let i = 0; i < all.length; i += most) loads.push(all.slice(i, i + most)); } // (the longer it takes, the smaller the company)
    const worth = (l: readonly Job[]) => l.reduce((n, j) => n + Number(j.worth) * (j.kind === "ask" ? 2 : 1), 1), chosen = [...loads.slice(0, marks), ...loads.slice(marks).map((l) => ({ l, n: Math.log(Math.max(1e-12, dice())) / worth(l) })).sort((a, b) => b.n - a.n).slice(0, places).map((x) => x.l)];
    for (const l of chosen) void this.fire(l); return chosen.length;
  }
  private async fire(jobs: readonly Job[]): Promise<void> {
    const at = this.slot, all = jobs.map((j) => this.due.get(j.id)!); for (const d of all) d.sent = at;
    const since = Math.min(...all.map((d) => d.since)), tries = Math.max(...all.map((d) => d.tries++)), pool = this.pools.get(jobs[0].market)!.pool, ixs = jobs[0].seat ? [closeUnder(pool.keys, { relayCfg: pool.relay, source: pool.source, seats: jobs.map((j) => j.seat!) })] : jobs.flatMap((j) => j.ixs()), text = `${jobs[0].text}${jobs.length > 1 ? ` and ${jobs.length - 1} more` : ""}`;
    const r = await this.hand(ixs, Math.min(this.o.feeMost ?? 1_000_000, jobs.some((j) => j.sure) ? FEE * 4 ** Math.floor((at - since) / STEP_SLOTS) : FEE), jobs.length > 1 && !jobs[0].seat ? 1_400_000 : 400_000, tries); if (r.ok) { this.sends.sent++; this.o.log(`SENT ${text} | ${r.sig}`); return; }
    if (!r.refused) { this.sends.lost++; for (const d of all) d.sent = -Infinity; this.say("send", `NOT SENT ${text}: ${r.why}`); return; }
    this.sends.refused++; this.say(`no:${jobs[0].id}`, `REFUSED ${text}: ${r.code ?? ""} ${r.why}`); const bad = jobs.length > 1 && !jobs[0].seat && r.index >= 0 && r.index < jobs.length ? r.index : null; if (bad !== null) await this.fire(jobs.filter((_, i) => i !== bad));
  }
  private async hand(ixs: readonly TransactionInstruction[], fee: number, units: number, skip: number): Promise<Fired> {
    try {
      const { nodes, payer, live } = this.o, tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: await this.blockhash() }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: units - (this.count = (this.count + 1) % 5_000) }), ...ixs, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee })); tx.sign(payer); const raw = tx.serialize(), sig = bs58.encode(tx.signature!); if (!live) return { ok: true, sig: "DRY" };
      const answer = await nodes.ask<Fired>("sendTransaction", (c) => c.sendRawTransaction(raw, { preflightCommitment: "confirmed" }).then(() => ({ ok: true as const, sig }), (e) => { const r = refusal(e); if (/already been processed/i.test(r.why)) return { ok: true as const, sig }; if (/blockhash not found/i.test(r.why)) this.hash = null; if (r.refused) return r; throw e; }), { ms: SEND_MS, skip }); return answer;
    } catch (e) { return refusal(e); }
  }
  /** (each try has bytes of its own: the same ones do nothing when they have landed already) */ private count = 0;
  private async blockhash(): Promise<string> {
    const t = this.now, had = this.hash; if (had && t - had.ms < HASH_MS) return had.is; const next = (this.asking ??= this.o.nodes.ask("getLatestBlockhash", (c) => c.getLatestBlockhash("confirmed"), { ms: LOOK_MS }).then((r) => { this.hash = { is: r.blockhash, ms: t }; return r.blockhash; }).finally(() => { this.asking = null; })); if (had && t - had.ms < OLD_MS) { next.catch(() => undefined); return had.is; } return next;
  } private asking: Promise<string> | null = null;

  /** facts for whoever judges (outsider.ts): this process does not say of itself that it is well */
  facts(): Record<string, unknown> { return { slot: this.slot, sinceLookMs: this.now - this.lookMs, markets: this.pools.size, seats: this.rows.size, open: [...this.live()].length, doesNotAddUp: [...this.pools.keys()].filter((k) => this.hidden(k)), due: [...this.due].filter(([, d]) => this.slot - d.since >= STEP_SLOTS).map(([id, d]) => ({ id, slots: this.slot - d.since, tries: d.tries })).slice(0, 50), requests: this.o.nodes.calls, ...this.stats, ...this.sends }; }
}
