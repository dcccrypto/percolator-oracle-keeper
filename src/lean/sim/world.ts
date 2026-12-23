/**
 * lean/sim/world.ts — the world a liquidator lives in: a chain (chain.ts), RPC nodes that each lag by their own amount per method, a network that delays or drops
 * sends, restarts, and the REAL keeper source of any revision (loadRev) running its own run() loop on a virtual clock. Everything measured here is read from the
 * chain, never from the keeper.
 *
 * RPC rules (as the real one): a read, a simulation and a preflight are answered from the node's own bank; when the request carries a minContextSlot above that bank the
 * answer is -32016, always. A status lookup answers from the node's bank and has no floor.
 *
 * Connections: the keeper's requests share a few sockets, and a request that gets no answer keeps its socket. How many there are, who shares them and when a request is ended is read from the
 * keepalive-fetch.ts of the revision that runs (`laneOf`); revisions without it have one pool of 3 for everything, first in first out, with a 30 s timeout.
 */
import * as fs from "node:fs"; import * as os from "node:os"; import * as path from "node:path"; import { pathToFileURL } from "node:url";
import bs58 from "bs58"; import { PublicKey, Transaction } from "@solana/web3.js"; import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { VClock } from "./clock.js";
import { BANK, Chain, DEX, PAYER, PROG, ROW, SIDE, STATUS, encM, encP, exec, liqOf, newKey, payerKey, wants, type PflState, type State, type TxRec } from "./chain.js";
import { evaluatePortfolio, planTakeoverSlice, type CoreRules } from "../vendor/percolator-cli/lean/index.js";

export type Method = "acct" | "read" | "sim" | "pre" | "status" | "gpa" | "blockhash" | "height";
export interface Rev { name: string; LeanLiquidator: any; txDefaults: { pollMs: number; budgetMs: number }; /** the socket pool a JSON-RPC method uses */ laneOf?: (method: string) => Lane }
/** as in ../keepalive-fetch.ts */
interface Lane { name: string; sockets: number; deadlineMs: number | null }
const ONE_POOL: Lane = { name: "all", sockets: 3, deadlineMs: null }, SOCKET_TIMEOUT_MS = 30_000;
const RPC_NAME: Record<Method, string> = { acct: "getAccountInfo", read: "getMultipleAccounts", sim: "simulateTransaction", pre: "sendTransaction", status: "getSignatureStatuses", gpa: "getProgramAccounts", blockhash: "getLatestBlockhash", height: "getEpochInfo" };
const revs = new Map<string, Promise<Rev>>();
/** the keeper source under `dir` (a checkout or an export of one revision); `file` = another module that exports a LeanLiquidator-shaped class */
export function loadRev(name: string, dir: string, file = "liquidation.ts"): Promise<Rev> {
  const k = `${dir}/${file}`; let r = revs.get(k); if (!r) { r = (async () => { const u = (f: string) => pathToFileURL(path.join(dir, "src/lean", f)).href; const m = await import(u(file)), t = await import(u("tx.ts")), ka = path.join(dir, "src/lean/keepalive-fetch.ts"), k = fs.existsSync(ka) ? await import(pathToFileURL(ka).href) : {}; return { name, LeanLiquidator: m.LeanLiquidator, txDefaults: t.txDefaults, laneOf: k.laneOf }; })(); revs.set(k, r); } return r;
}

export interface Net {
  /** slots the node that answers this request is behind the tip (called per request: rotate, randomise or change over time in here) */
  lag?: (m: Method, ms: number, n: number) => number;
  /** request latency, ms (from the moment it has a socket) */ latency?: (m: Method, t?: TxRec) => number;
  /** false = every request has a socket of its own, as in the harnesses of the council rounds on #571 (only for reproducing their numbers) */ sockets?: false;
  /** an infrastructure failure instead of an answer */ fail?: (m: Method, ms: number) => string | null;
  /** slots from a send to landing for this attempt, "next" = executes at once and is visible from the next slot, null = dropped */
  land?: (t: TxRec, attempt: number, ms: number) => number | "next" | null;
  /** slots from landing to "confirmed" (default 0): until then a status says "processed" */ confirmAfter?: number;
  /** the block this attempt landed in is dropped: the transaction was never executed on the surviving fork, but a node reports it (ok or failed) at processed level for this many slots */ ghost?: (t: TxRec, attempt: number, ms: number) => { slots: number; err: boolean; level?: "processed" | "confirmed" } | null;
  /** the node refuses a blockhash newer than its bank (BlockhashNotFound) unless it may substitute its own; the council harnesses did not model this */ strictBlockhash?: boolean;
  /** a refusal forced at a stage (what the council injected) */ refuse?: (stage: "sim" | "pre" | "land", t: { victim: string | null }, ms: number) => boolean;
  /** the r5 builder harness flaw: a simulation and a preflight answer whatever floor they are given (only for reproducing the numbers that came out of it) */ floorOnReadsOnly?: boolean;
  /** no node is older than the first slot of the scenario (the r5 risk harness) */ clip?: boolean;
  /** called when a send reaches the node, before its preflight (scenario hook) */ onSend?: (t: TxRec) => void;
  /** NOT a real RPC: portfolios from the lagging bank but markets from the tip, labelled with the lagging slot (the r4 E5 harness did this; only for reproducing it) */ torn?: boolean;
}
export interface WorldOpt { /** a second process on the same chain and clock as this world (its own sockets, network, journal): start() it, then run() the first */ on?: World; /** getProgramAccounts applies the filters it is given, as a node does; off = it answers with every portfolio that has a leg */ filters?: boolean; rev: Rev; st: State; takers: string[]; /** the Core the chain runs (default leg-v1); what the keeper believes is keeper.coreRules */ rules?: CoreRules; sides?: Record<string, "long" | "short">; net?: Net; pollMs?: number; journal?: boolean; keeper?: Record<string, unknown>; served?: string[]; confirmPollMs?: number; sampleMs?: number; onTick?: (w: World, n: number) => void; seed?: number }
export interface Served { victim: string; market: string; side: number; ms: number; mode: 0 | 1; closed: bigint; to: string | null; sig: string }
export interface Wait { key: string; fromMs: number; servableMs: number; maxRunMs: number; run: number }
/** why the keeper says a servable leg is not signed yet, in classes */
const REASONS: [RegExp, string][] = [[/^sending|sent again$/, "being signed"], [/^sent, fate|liquidated by us/, "own transaction on that victim"], [/^queued behind/, "cap of 4 per tick"], [/another leg of the same portfolio/, "own transaction on that victim"], [/^takeover waits/, "rule 3: own transaction into its portfolio"], [/^refused/, "refused leg behind the others"], [/^takeover impossible/, "does not fit by the keeper's read"]];

export class World {
  readonly clk: VClock; readonly c: Chain; readonly o: WorldOpt; readonly net: Net; l: any; gen = 0; lines: string[] = [];
  readonly served: Served[] = []; readonly sent: { sig: string; victim: string; ms: number; market: string; mode: number; to: string | null; why?: string }[] = [];
  readonly cnt = { sims: 0, simRefused: 0, preRefused: 0, landRefused: 0, behindRead: 0, behindSim: 0, behindPre: 0, reads: 0, refusedWhy: {} as Record<string, number>, calls: {} as Record<string, number> };
  /** a second signature for a leg while an earlier one for it could still land */ doubleLive = 0;
  /** signatures signed for a leg whose earlier signature had already landed and closed it */ signedAfterLanding = 0;
  readonly health: { ms: number; code: number; reasons: string[] }[] = []; readonly ticks: { ms: number; dur: number }[] = [];
  private ac: AbortController | null = null; private hashes = new Map<string, number>(); private ghosts = new Map<string, { from: number; to: number; err: boolean; level: string }>(); private nreq = 0; readonly dir: string | null; readonly buf0: bigint; private tick0 = 0;
  /** at-risk accounting, sampled from the chain every sampleMs */ readonly waits = new Map<string, Wait>(); readonly doneWaits: Wait[] = []; silentMs = 0; maxSilentMs = 0; private silentRun = 0; private unnamed = new Map<string, number>(); riskMs = 0; /** servable seconds by the keeper's own reason (revisions that name legs) */ readonly waitWhy: Record<string, number> = {};
  constructor(o: WorldOpt) {
    this.o = o; this.net = o.net ?? {}; this.clk = o.on?.clk ?? new VClock(); this.c = o.on?.c ?? new Chain(o.st); if (!o.on) this.c.rules = o.rules ?? "leg-v1"; const land = this.c.onLand; if (o.on) o.on.shared = true; this.dir = o.journal === false ? null : fs.mkdtempSync(path.join(os.tmpdir(), "liqsim-")); this.buf0 = this.buffers();
    this.c.onLand = (r, before) => { land(r, before); if (!r.liq || (this.multi && !this.mine.has(r.sig))) return; if (r.err) { this.cnt.landRefused++; this.why(`land: ${r.err}`); return; } const leg = before.p.get(r.liq.victim)!.legs.find((x) => x.market === r.liq!.market)!; this.served.push({ victim: r.liq.victim, market: r.liq.market, side: leg.side, ms: (r.slot! - this.c.slot0) * 400, mode: r.liq.mode, closed: r.closed, to: r.liq.to, sig: r.sig }); };
  }
  /** several processes on this chain: each counts its own transactions only */ private get multi() { return !!this.o.on || this.shared; } private shared = false; private readonly mine = new Set<string>();
  private why(k: string) { this.cnt.refusedWhy[k] = (this.cnt.refusedWhy[k] ?? 0) + 1; }
  tip() { return this.c.slot0 + Math.floor(this.clk.ms / 400); }
  slotAt(ms: number) { return this.c.slot0 + Math.round(ms / 400); }
  /** schedule a change of the chain at virtual time `ms` */
  op(ms: number, fn: (s: State) => void) { this.c.op(this.slotAt(ms), fn); }
  buffers() { return [...this.c.st.m.values()].reduce((a, m) => a + m.buffer, 0n); }
  /** RPC requests per second of virtual time */
  rps() { return Object.values(this.cnt.calls).reduce((a, b) => a + b, 0) / Math.max(1, this.clk.ms / 1000); }
  bufferPaid() { return Number(this.buf0 - this.buffers()) / 1e6; }
  private roll() { this.c.to(this.tip()); }
  private node(m: Method) { this.roll(); const at = this.tip() - Math.floor(this.net.lag?.(m, this.clk.ms, this.nreq++) ?? 0); return this.net.clip ? Math.max(this.c.slot0, at) : at; }
  /** the sockets of the process that runs now */ private pools = new Map<string, { busy: number; line: { go: () => void; dead: boolean }[] }>(); /** longest a request waited for a socket, ms */ maxSocketWaitMs = 0;
  private async wire(m: Method, t0?: TxRec): Promise<void> {
    const need = () => this.net.latency?.(m, t0) ?? 0; if (this.net.sockets === false) return this.clk.sleep(need());
    const lane = (this.o.rev.laneOf ?? (() => ONE_POOL))(RPC_NAME[m]), t = this.clk.ms, end = lane.deadlineMs === null ? Infinity : t + lane.deadlineMs, late = () => new Error("request timed out"); let p = this.pools.get(lane.name); if (!p) this.pools.set(lane.name, (p = { busy: 0, line: [] }));
    if (p.busy < lane.sockets) p.busy++;
    else if (!(await new Promise<boolean>((res) => { const x = { go: () => res(true), dead: false }; p.line.push(x); if (end < Infinity) this.clk.at(this.clk.t0 + end, () => { x.dead = true; res(false); }); }))) throw late();
    this.maxSocketWaitMs = Math.max(this.maxSocketWaitMs, this.clk.ms - t);
    const ms = need(), max = Math.min(SOCKET_TIMEOUT_MS, end - this.clk.ms);
    try { await this.clk.sleep(Math.min(ms, max)); if (ms > max) throw late(); } finally { let x = p.line.shift(); while (x?.dead) x = p.line.shift(); if (x) { x.dead = true; x.go(); } else p.busy--; }
  }
  private async rpc(m: Method, t?: TxRec) { this.cnt.calls[m] = (this.cnt.calls[m] ?? 0) + 1; await this.wire(m, t); const f = this.net.fail?.(m, this.clk.ms); if (f) throw new Error(f); this.roll(); }
  private behind(k: "behindRead" | "behindSim" | "behindPre", at: number, cfg: any) { const f = cfg && typeof cfg === "object" ? cfg.minContextSlot : undefined; if (typeof f === "number" && f > at) { this.cnt[k]++; throw Object.assign(new Error("failed: Minimum context slot has not been reached"), { code: -32016, data: { contextSlot: at } }); } }
  private legKey(st: State, l: { victim: string; market: string }) { const x = st.p.get(l.victim)?.legs.find((y) => y.market === l.market); return x ? `${l.victim}:${l.market}:${x.index}` : `${l.victim}:${l.market}:-`; }

  /** the transaction on the bank of slot `at` (a simulation or a preflight): its state, with the clock of the next slot */
  private dry(at: number, tx: Transaction) { const st = this.c.view(at); st.slot = at + 1; return exec(st, tx, this.c.rules).err; }

  /** the Connection the keeper gets; a crashed keeper's connection never answers again */
  private conn(gen: number): any {
    const s = this, P = new PublicKey(PROG), mint = ROW.get(BANK.usdc)!, tp = new PublicKey(mint.owner), fee = getAssociatedTokenAddressSync(new PublicKey(BANK.usdc), PAYER.publicKey, false, tp).toBase58();
    const never = () => new Promise<never>(() => {}); const live = <T,>(f: () => Promise<T>): Promise<T> => (gen === s.gen ? f().then((x) => (gen === s.gen ? x : never()), (e) => { if (gen !== s.gen) return never(); throw e; }) : never());
    const blockhashErr = (tx: Transaction, at: number) => s.net.strictBlockhash && (s.hashes.get(tx.recentBlockhash!) ?? 0) > at;
    const account = (st: State, tipSt: State, k: string) => { const m = (s.net.torn ? tipSt : st).m.get(k); if (m) return { data: encM(m), owner: P, lamports: 1, executable: false }; const p = st.p.get(k); if (p) return { data: encP(p), owner: P, lamports: 1, executable: false }; return k === payerKey ? { data: Buffer.alloc(0), owner: tp, lamports: 10_000_000_000, executable: false } : null; };
    return {
      rpcEndpoint: "http://127.0.0.1:1", commitment: "confirmed",
      getSlot: () => live(async () => { await s.rpc("height"); return s.node("height"); }),
      getAccountInfo: (k: PublicKey) => live(async () => { await s.rpc("acct"); const q = k.toBase58(); if (q === fee) return { data: Buffer.alloc(165), owner: tp, lamports: 1, executable: false }; const r = ROW.get(q); return r ? { data: Buffer.from(r.b64, "base64"), owner: new PublicKey(r.owner), lamports: r.lamports, executable: false } : null; }),
      getProgramAccounts: (_p: unknown, cfg?: any) => live(async () => { await s.rpc("gpa"); const at = s.node("gpa"), v = [...s.c.view(at).p.values()].filter((p) => p.legs.length && (!s.o.filters || matches(encP(p), cfg?.filters ?? []))).map((p) => ({ pubkey: new PublicKey(p.key) })); return cfg?.withContext ? { context: { slot: at }, value: v } : v; }),
      getMultipleAccountsInfoAndContext: (ks: PublicKey[], cfg: any) => live(async () => { await s.rpc("read"); s.cnt.reads++; const at = s.node("read"); s.behind("behindRead", at, cfg); const st = s.c.view(at), tip = s.net.torn ? s.c.view(s.tip()) : st; return { context: { slot: at }, value: ks.map((k) => account(st, tip, k.toBase58())) }; }),
      getLatestBlockhash: () => live(async () => { await s.rpc("blockhash"); const at = s.node("blockhash"), h = newKey(); s.hashes.set(h, at); return { blockhash: h, lastValidBlockHeight: at + 150 }; }),
      getEpochInfo: () => live(async () => { await s.rpc("height"); const at = s.node("height"); return { blockHeight: at, absoluteSlot: at }; }),
      simulateTransaction: (t0: any, cfg?: any) => live(async () => {
        await s.rpc("sim"); s.cnt.sims++; const at = s.node("sim"); if (!s.net.floorOnReadsOnly) s.behind("behindSim", at, cfg); const tx: Transaction = t0.message ? Transaction.populate(t0.message) : t0; if (!cfg?.replaceRecentBlockhash && blockhashErr(tx, at)) return { context: { slot: at }, value: { err: "BlockhashNotFound", logs: [] } };
        const l = liqOf(tx), e = s.net.refuse?.("sim", { victim: l?.victim ?? null }, s.clk.ms) ? "forced" : s.dry(at, tx); if (e) { if (l) { s.cnt.simRefused++; s.why(`sim: ${e}`); } s.lines.push(`${(s.clk.ms / 1000).toFixed(2)}s [sim refused] ${e}`); } return { context: { slot: at }, value: { err: e ? { InstructionError: [1, { Custom: s.o.rules === "portfolio-v1" && e.endsWith("positionHealthy") ? 116 : 103 }] } : null, logs: e ? [e] : [] } };
      }),
      sendRawTransaction: (raw: Buffer, cfg?: any) => live(async () => {
        const tx = Transaction.from(raw), sig = bs58.encode(tx.signature!), l = liqOf(tx); let r = s.c.txs.get(sig);
        if (!r) { // a signature is counted when it is first offered to the network
          const k = l ? s.legKey(s.c.st, l) : null; r = { sig, raw: Buffer.from(raw), liq: l, signedMs: s.clk.ms, sends: 0, landAt: null, slot: null, err: null, badDebt: 0n, closed: 0n, lastValid: (s.hashes.get(tx.recentBlockhash!) ?? s.tip()) + 150, gen, leg: k };
          if (l) { s.roll(); for (const o of s.c.txs.values()) if (o.liq && o.liq.victim === l.victim && o.liq.market === l.market) { if (o.slot === null && s.tip() <= o.lastValid) s.doubleLive++; else if (o.slot !== null && !o.err && o.closed > 0n && !s.c.st.p.get(l.victim)?.legs.some((x) => x.market === l.market && x.side !== SIDE.FLAT)) s.signedAfterLanding++; } s.sent.push({ sig, victim: l.victim, ms: s.clk.ms, market: l.market, mode: l.mode, to: l.to }); }
          s.c.txs.set(sig, r); s.mine.add(sig);
        }
        await s.rpc("pre", r); s.net.onSend?.(r);
        if (!cfg?.skipPreflight) { const at = s.node("pre"); if (!s.net.floorOnReadsOnly) s.behind("behindPre", at, cfg); if (blockhashErr(tx, at)) throw new Error("failed to send transaction: Transaction simulation failed: Blockhash not found"); const e = s.net.refuse?.("pre", { victim: l?.victim ?? null }, s.clk.ms) ? "forced" : r.slot === null ? s.dry(at, tx) : null; if (e) { if (l) { s.cnt.preRefused++; s.why(`pre: ${e}`); } throw new Error(`failed to send transaction: Transaction simulation failed: Error processing Instruction 1: custom program error: 0x67 (${e})`); } }
        const n = r.sends++; if (r.slot !== null) return sig; const gh = s.net.ghost?.(r, n, s.clk.ms); if (gh) { s.ghosts.set(sig, { from: s.tip() + 1, to: s.tip() + 1 + gh.slots, err: gh.err, level: gh.level ?? "processed" }); return sig; } const d = s.net.land ? s.net.land(r, n, s.clk.ms) : "next";
        if (s.net.refuse?.("land", { victim: l?.victim ?? null }, s.clk.ms)) { r.slot = s.tip() + 1; r.err = "forced"; s.cnt.landRefused++; return sig; }
        if (d === "next") s.c.landNext(r, s.tip()); else if (d !== null) r.landAt = Math.min(r.landAt ?? Infinity, s.tip() + d); return sig;
      }),
      getSignatureStatuses: (sigs: string[]) => live(async () => { await s.rpc("status"); const at = s.node("status"); return { context: { slot: at }, value: sigs.map((g) => { const r = s.c.txs.get(g), gh = s.ghosts.get(g); if (gh && at >= gh.from && at < gh.to && (!r || r.slot === null)) return { slot: gh.from, err: gh.err ? { InstructionError: [1, { Custom: 103 }] } : null, confirmationStatus: gh.level, confirmations: 0 }; if (!r || r.slot === null || r.slot > at) return null; if (at - r.slot < (s.net.confirmAfter ?? 0)) return { slot: r.slot, err: r.err ? { InstructionError: [1, { Custom: 103 }] } : null, confirmationStatus: "processed", confirmations: 0 }; return { slot: r.slot, err: r.err ? { InstructionError: [1, { Custom: 103 }] } : null, confirmationStatus: at - r.slot >= 31 ? "finalized" : "confirmed", confirmations: null }; }) }; }),
    };
  }
  /** start a keeper process (the first, or one after a crash: the same journal, a new instance) */
  start() {
    const o = this.o; this.gen++; this.pools = new Map(); const g = this.gen; o.rev.txDefaults.pollMs = o.confirmPollMs ?? Number(process.env.POLL ?? 400); o.rev.txDefaults.budgetMs = 12_000;
    const served = o.served ?? [...this.c.st.m.keys()]; this.ac = new AbortController();
    this.l = new o.rev.LeanLiquidator({ conn: this.conn(g), percolator: new PublicKey(PROG), dex: new PublicKey(DEX), targets: served.map((k, i) => ({ symbol: `M${i}`, key: new PublicKey(k) })), payer: PAYER, takeoverPortfolios: o.takers.map((k) => new PublicKey(k)), takeoverSides: new Map(Object.entries(o.sides ?? {})), live: true,
      log: (x: string) => { if (g === this.gen) this.lines.push(`${(this.clk.ms / 1000).toFixed(2)}s ${x}`); }, now: () => this.clk.t, pollMs: o.pollMs ?? 2_000, ...(this.dir ? { inflightFile: path.join(this.dir, "j.json") } : {}), ...(o.keeper ?? {}) });
    const l = this.l; this.tick0 = this.clk.ms;
    void l.run(this.ac.signal, () => { if (g !== this.gen) return; const ms = this.clk.ms, h = l.health(o.pollMs ?? 2_000); this.health.push({ ms, code: h.code, reasons: h.reasons }); this.ticks.push({ ms: this.tick0, dur: ms - this.tick0 }); this.tick0 = ms + Math.max(250, (o.pollMs ?? 2_000) - (ms - this.tick0)); o.onTick?.(this, this.ticks.length); });
    return this;
  }
  /** begin the at-risk accounting of a process that another world's run() drives */
  watch() { const ev = this.o.sampleMs ?? 0; if (ev) { const f = () => { this.sample(ev); this.clk.at(this.clk.t + ev, f); }; this.clk.at(this.clk.t, f); } }
  /** end a process that another world's run() drove */
  end() { this.ac?.abort(); this.gen++; if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true }); }
  /** kill -9 at this instant: nothing the old process awaits ever returns, and none of its timers fires */
  crash() { this.gen++; this.ac?.abort(); this.clk.killTimers(); }
  /** a chain-side look at every at-risk leg of a victim: how long it has been servable (a takeover portfolio of its side could take it now, or it is bankrupt) and whether the keeper says anything */
  private sample(every: number) {
    this.roll(); const st = this.c.view(this.tip()), own = new Set(this.o.takers), now = new Set<string>(), names = this.o.rev.name === "head", late: string[] = []; let any = 0;
    for (const p of st.p.values()) { if (own.has(p.key) || !p.legs.length) continue;
      for (const e of evaluatePortfolio(p, st.m, BigInt(st.slot) + 1n)) { if (!e.liq.ok || !e.liq.liquidatable || e.blocked || st.m.get(e.market)!.status !== STATUS.ACTIVE) continue; const k = `${e.portfolio}:${e.market}`, bankrupt = e.liq.settle.badDebt > 0n; now.add(k);
        const can = bankrupt || this.canServe(st, e.portfolio, e.legIndex, e.side); let x = this.waits.get(k); if (!x) { x = { key: k, fromMs: this.clk.ms, servableMs: 0, maxRunMs: 0, run: 0 }; this.waits.set(k, x); }
        if (can && names) { const y = this.l.risk?.get(k)?.why as string | undefined, c = y === undefined ? "not in the keeper's reads yet" : REASONS.find(([re]) => re.test(y))?.[1] ?? y.slice(0, 60); this.waitWhy[c] = (this.waitWhy[c] ?? 0) + every / 1000; }
        if (this.clk.ms - x.fromMs > ALARM_AFTER_MS) late.push(k);
        if (can) { x.servableMs += every; x.run += every; x.maxRunMs = Math.max(x.maxRunMs, x.run); } else x.run = 0; any = Math.max(any, this.clk.ms - x.fromMs); } }
    for (const [k, x] of this.waits) if (!now.has(k)) { this.waits.delete(k); this.doneWaits.push(x); }
    if (any > 0) this.riskMs += every;
    // silent = a leg has been at risk for longer than ALARM_AFTER and health does not name it (for the older revisions, which never name one: says nothing but a standing condition)
    if (any > ALARM_AFTER_MS) { const h = this.l.health(this.o.pollMs ?? 2_000) as { code: number; reasons: string[] }; if (names) { const mute = late.filter((k) => !h.reasons.some((r) => r.includes(k.slice(0, 6)))); this.unnamed = new Map(mute.map((k) => [k, (this.unnamed.get(k) ?? 0) + every])); if (mute.length) this.silentMs += every; this.maxSilentMs = Math.max(this.maxSilentMs, ...this.unnamed.values()); }
      else if (!h.reasons.some((r) => !STANDING.test(r))) { this.silentMs += every; this.silentRun += every; this.maxSilentMs = Math.max(this.maxSilentMs, this.silentRun); } else this.silentRun = 0; } else this.silentRun = 0;
  }
  canServe(st: State, victim: string, legIndex: number, side: number) { const v = st.p.get(victim)!; return this.o.takers.some((k) => { const p = st.p.get(k)!, role = this.o.sides?.[k]; if (p.dex !== DEX || p.owner !== payerKey || (role && role !== (side === SIDE.LONG ? "long" : "short"))) return false; return planTakeoverSlice(v, legIndex, st.m, p, BigInt(st.slot) + 1n, { slice: true, safetyBps: 100n }).feasible; }); }
  open(k: string) { return this.c.st.p.get(k)?.legs.some((l) => l.side !== SIDE.FLAT) ?? false; }
  /** run to `ms` of virtual time, or until stop() */
  async run(ms: number, stop?: (w: World) => boolean) {
    this.clk.install();
    try {
      if (!this.l) this.start(); this.watch();
      let last = -1, res = false; await this.clk.run(ms, stop ? () => { if (this.clk.t === last) return res; last = this.clk.t; this.roll(); return (res = stop(this)); } : undefined); this.roll();
    } finally { this.ac?.abort(); this.gen++; this.clk.uninstall(); if (this.dir) fs.rmSync(this.dir, { recursive: true, force: true }); }
    return this;
  }
  /** when the transaction that served a victim was sent, seconds */
  sentAt(victim: string): number | null { const x = this.served.find((y) => y.victim === victim); return x ? this.c.txs.get(x.sig)!.signedMs / 1000 : null; }
  /** a send that was swallowed reaches the leader now */
  landNow(r: TxRec) { this.c.landNext(r, this.tip()); }
  /** first landing for a victim, seconds */
  at(victim: string, market?: string): number | null { const x = this.served.find((y) => y.victim === victim && (!market || y.market === market)); return x ? x.ms / 1000 : null; }
  badDebtLeft(own: boolean) { const st = this.c.view(this.tip()), mine = new Set(this.o.takers); let b = 0n; for (const p of st.p.values()) if (mine.has(p.key) === own && p.legs.length) for (const e of evaluatePortfolio(p, st.m, BigInt(st.slot) + 1n)) b += e.liq.settle.badDebt; return Number(b) / 1e6; }
  badDebtBooked() { let b = 0n; for (const t of this.c.txs.values()) b += t.badDebt; return Number(b) / 1e6; }
}
/** the node's side of getProgramAccounts filters */
const matches = (b: Buffer, fs: any[]) => fs.every((f) => { if (!f.memcmp) return b.length === f.dataSize; const w = Buffer.from(f.memcmp.encoding === "base64" ? Buffer.from(f.memcmp.bytes, "base64") : bs58.decode(f.memcmp.bytes)), o = Number(f.memcmp.offset); return b.subarray(o, o + w.length).equals(w); });
const STANDING = /^HOLDING|no free takeover capital|is a (long|short) takeover portfolio but/;
/** how long a leg may be at risk before the health output must say something other than "HOLDING" */
export const ALARM_AFTER_MS = 6_000;
export { exec, wants, type PflState, type State };
