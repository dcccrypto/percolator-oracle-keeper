/**
 * lean/fastpath.ts — serve a NEW market within seconds of its launch, not after the next full discover pass.
 *
 * Why: a market is born with maxStaleness 600 slots (about 4 minutes). The full pass (scripts/lean-discover.ts) takes 3-4.5 minutes per cycle, so a market launched just after
 * a pass could be admitted after it had gone stale; while stale, opens are refused and Core Op 14 StartWindDown is permissionless. The fast path closes that window:
 *
 *   every `pollMs` (2 s): ONE getMultipleAccounts of the canonical Launcher cfgs; `marketCount` (offset 240, bumped by every launchMarket) is the level that says "something new exists".
 *   count changed (or first run, or a previous scan came up short): ONE getProgramAccounts(Launcher, memcmp cfg, dataSlice 0) = the record keys; the ones not seen before are read and
 *   classified. An un-activated launch (verified 0) waits in `pending` (one batched record read per tick, capped) until Activate sets verified 1/2 (7-9 slots after the launch on devnet).
 *   An activated record is checked with the SAME predicates as the full pass (lean/discover.ts) and, if it passes, appended to relay.json (under the run lock). The running relay keeper
 *   reloads relay.json in place (LEAN_RELOAD_MS) and serves it.
 *
 * Robust to a missed event by construction: nothing here is edge-triggered. The cursor (fast-state.json: counts + known record keys + pending) is only advanced after a scan found
 * everything the count promised; a failed read leaves it where it was and the next tick retries (with backoff). With no state file (restart, wipe) the first tick rescans everything.
 * The full pass keeps running as the safety net and also merges fast.json, so it never overwrites a fast admission with an older snapshot.
 *
 * It is read-only on chain (getMultipleAccounts / getProgramAccounts) and writes only files of the run directory: relay.json (append), admitted.json (union), fast.json, fast-state.json,
 * fastpath-health.json. It never signs or sends. At the served cap (LEAN_DISCOVER_MAX) it admits nothing: ranking is the full pass's job.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { parseMarket } from "./vendor/percolator-cli/lean/index.js";
import { RELAY_VERSION, parseRelayCfg } from "./vendor/companions/feedrelay.js";
import { parseLauncherCfg, parseMarketRecord } from "./vendor/companions/launcher.js";
import { isEligibleRecord, isServableMarket, isServedRelayCfg, recordBindsRelay, relayEntry, type FastEntry, type RelayEntry } from "./discover.ts";
import { putJson, withDirLock } from "./runlock.ts";
import { readUserCandidates, userFile, type UserEntry, type UserPins, type UserRecord } from "./user-market.ts";

export interface FastConn {
  getMultipleAccountsInfo(keys: PublicKey[], commitment?: "confirmed"): Promise<(AccountInfo<Buffer> | null)[]>;
  getProgramAccounts(program: PublicKey, config: { commitment?: "confirmed"; dataSlice?: { offset: number; length: number }; filters?: ({ dataSize: number } | { memcmp: { offset: number; bytes: string } })[] }): Promise<Readonly<{ pubkey: PublicKey; account: AccountInfo<Buffer> }>[]>;
  getSlot(commitment?: "confirmed"): Promise<number>;
}
export interface FastStack {
  percolator: PublicKey; relayProgram: PublicKey; dex: PublicKey; launcher: PublicKey;
  /** the canonical Launcher cfgs of the stack (singletons.launcherCfg, launcherCfgDelay300) */
  cfgs: PublicKey[]; protocolOwner: string; max: number;
  /** set in a user instance: ONLY user-token markets (oracle class 0, written to adapter.json, their own cap); absent = only relay markets (class 1) */
  user?: { pins: UserPins; max: number };
}
export interface FastOpts {
  conn: FastConn; stack: FastStack; outDir: string; log?: (l: string) => void; now?: () => number;
  /** an un-activated launch is watched this long, then left to the full pass (default 15 min; Activate needs the mark younger than 0.94 x maxStaleness, so a real launch activates in seconds) */
  pendingTtlMs?: number;
  /** most records read per tick while they wait for Activate (a stranger can launch many un-activated markets; default 200) */
  maxPending?: number;
  /** a scan that finds fewer new records than the count promised is repeated at most this often, for at most `rescanForMs` */
  rescanEveryMs?: number; rescanForMs?: number;
  /** fast.json entries are kept this long for the full pass to merge (default 15 min) */
  keepMs?: number;
}
interface State { v: 1; counts: Record<string, string>; known: string[]; pending: Record<string, { since: number; launchSlot?: string }> }
type Admit = { entry: RelayEntry; record: string; launchSlot: bigint };
type UserAdmit = { entry: UserEntry; record: string; launchSlot: bigint };
export interface TickResult { admitted: string[]; scanned: boolean; pending: number; reads: number; skippedAtCap: string[] }

const B58 = (k: PublicKey) => k.toBase58();
const readJson = <T>(f: string): T | null => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return null; } };
/** admitted.json: absent = []; present but not a list of market keys = THROW (the full pass refuses too: reading it as empty would drop every sticky admission when it is rewritten) */
export function readAdmittedStrict(dir: string): string[] {
  const f = path.join(dir, "admitted.json");
  if (!fs.existsSync(f)) return [];
  let a: unknown;
  try { a = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { throw new Error(`admitted.json is unreadable (${String((e as Error).message).slice(0, 80)}): refusing to continue without it`); }
  if (!Array.isArray(a) || !a.every((x) => typeof x === "string")) throw new Error("admitted.json is not a list of market keys: refusing to continue without it");
  return a;
}
const chunks = <T>(a: readonly T[], n: number): T[][] => { const o: T[][] = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };

export class FastPath {
  readonly o: Required<Pick<FastOpts, "pendingTtlMs" | "maxPending" | "rescanEveryMs" | "rescanForMs" | "keepMs">> & FastOpts;
  private st: State; private readonly stateFile: string; private reads = 0;
  private dirtySince: number | null = null; private lastScanMs = 0; private alarmed = new Set<string>();
  constructor(o: FastOpts) {
    this.o = { pendingTtlMs: 15 * 60_000, maxPending: 200, rescanEveryMs: 5_000, rescanForMs: 2 * 60_000, keepMs: 15 * 60_000, ...o };
    this.stateFile = path.join(o.outDir, "fast-state.json");
    const s = readJson<State>(this.stateFile);
    this.st = s && s.v === 1 && s.counts && Array.isArray(s.known) && s.pending ? s : { v: 1, counts: {}, known: [], pending: {} };
  }
  private now = () => (this.o.now ?? Date.now)();
  private log = (l: string) => (this.o.log ?? ((x: string) => console.log(x)))(l);
  private async rpc<T>(f: () => Promise<T>): Promise<T> { this.reads++; return f(); }

  /** one poll. Throws on RPC trouble (nothing is lost: the cursor only moves after a complete read); the caller backs off and calls again. */
  async tick(): Promise<TickResult> {
    this.reads = 0;
    const res: TickResult = { admitted: [], scanned: false, pending: 0, reads: 0, skippedAtCap: [] };
    const { conn, stack } = this.o;
    const t = this.now();
    // 1. the level: one read of the canonical cfgs
    const cfgInfos = await this.rpc(() => conn.getMultipleAccountsInfo(stack.cfgs, "confirmed"));
    const counts: Record<string, bigint> = {};
    stack.cfgs.forEach((k, i) => { const a = cfgInfos[i]; if (!a || !a.owner.equals(stack.launcher)) return; try { counts[B58(k)] = parseLauncherCfg(Buffer.from(a.data)).marketCount; } catch { if (!this.alarmed.has(`cfg:${B58(k)}`)) { this.alarmed.add(`cfg:${B58(k)}`); this.log(`ALARM FASTPATH launcher cfg ${B58(k).slice(0, 8)} (${a.data.length} B) does not parse: it is NOT watched; new markets of that cfg wait for the full pass`); } } });
    const behind = stack.cfgs.map(B58).filter((k) => counts[k] !== undefined && (this.st.counts[k] === undefined || BigInt(this.st.counts[k]) !== counts[k]));
    // 2. new records: scan when a cfg's count is ahead of the cursor (first sight at once; a scan that came up short is repeated every rescanEveryMs)
    if (behind.length && (this.dirtySince === null || t - this.lastScanMs >= this.o.rescanEveryMs)) {
      res.scanned = true; this.lastScanMs = t;
      const slot = await this.rpc(() => conn.getSlot("confirmed"));
      const served = new Set((readJson<{ markets: { market: string }[] }>(path.join(this.o.outDir, stack.user ? "adapter.json" : "relay.json"))?.markets ?? []).map((m) => m.market));
      let complete = true;
      for (const cfgK of behind) {
        let cfgComplete = true;
        const keys = (await this.rpc(() => conn.getProgramAccounts(stack.launcher, { commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters: [{ memcmp: { offset: 8, bytes: cfgK } }] }))).map((a) => a.pubkey);
        const fresh = keys.filter((k) => !this.knownSet().has(B58(k)) && !(B58(k) in this.st.pending));
        for (const part of chunks(fresh, 100)) {
          const infos = await this.rpc(() => conn.getMultipleAccountsInfo(part, "confirmed"));
          part.forEach((k, i) => { if (!this.classify(k, infos[i], t, BigInt(slot), served)) cfgComplete = false; });
        }
        // the count says how many launches this cfg has seen. The cursor moves ONLY when the node showed at least that many records AND every new one was read and classified: a record that was
        // listed but not readable yet (gPA / gMA on different nodes or slots) stays "behind" and the scan is repeated (rescanEveryMs) until it is read.
        if (BigInt(keys.length) < counts[cfgK]) cfgComplete = false;
        if (cfgComplete) this.st.counts[cfgK] = counts[cfgK].toString(); else complete = false;
      }
      if (complete) this.dirtySince = null;
      else if (this.dirtySince === null) this.dirtySince = t;
      // a count that never matches its records (closed records) must not rescan for ever: give up after rescanForMs, the full pass covers the rest; the next launch changes the count again
      else if (t - this.dirtySince > this.o.rescanForMs) {
        for (const k of behind) this.st.counts[k] = counts[k].toString();
        this.dirtySince = null; this.log(`FASTPATH WARNING record scan stayed short of marketCount for ${Math.round(this.o.rescanForMs / 1000)} s: giving up until the next launch (the full pass decides)`);
      }
    }
    // 3. pending: wait for Activate (relay) or for the adapter (user market), then check the identity rules
    const { relay: admit, user } = await this.evaluatePending(t);
    if (admit.length) {
      const { added, skippedAtCap } = await this.write(admit, t);
      res.admitted = added; res.skippedAtCap = skippedAtCap;
    }
    if (user.length) {
      const { added, skippedAtCap } = await this.writeUser(user, t);
      res.admitted.push(...added); res.skippedAtCap.push(...skippedAtCap);
    }
    res.pending = Object.keys(this.st.pending).length;
    this.save(); res.reads = this.reads; return res;
  }

  private knownCache: Set<string> | null = null;
  private knownSet(): Set<string> { return (this.knownCache ??= new Set(this.st.known)); }
  private addKnown(k: string) { this.knownSet().add(k); this.st.known.push(k); }

  /** first look at a record: ignore what is not ours, park what waits for Activate */
  private classify(key: PublicKey, info: AccountInfo<Buffer> | null, t: number, slot: bigint, served: ReadonlySet<string>): boolean {
    const k = B58(key);
    if (!info) return false; // not visible on this node yet: not known, the scan is repeated
    if (!info.owner.equals(this.o.stack.launcher)) { this.addKnown(k); return true; }
    try {
      const r = parseMarketRecord(Buffer.from(info.data));
      if (!this.o.stack.cfgs.some((c) => c.equals(r.cfg)) || r.oracleClass !== (this.o.stack.user ? 0 : 1)) { this.addKnown(k); return true; }
      // already served, or an un-activated launch older than the watch window: the full pass owns it
      const ttlSlots = BigInt(Math.ceil(this.o.pendingTtlMs / 400));
      if (served.has(B58(r.market)) || (r.verified === 0 && slot > r.launchSlot + ttlSlots)) { this.addKnown(k); return true; }
      this.st.pending[k] = { since: t, launchSlot: r.launchSlot.toString() };
    } catch { this.addKnown(k); }
    return true;
  }

  private async evaluatePending(t: number): Promise<{ relay: Admit[]; user: UserAdmit[] }> {
    const { conn, stack } = this.o;
    for (const [k, v] of Object.entries(this.st.pending)) if (t - v.since > this.o.pendingTtlMs) { delete this.st.pending[k]; this.addKnown(k); this.log(`FASTPATH record ${k.slice(0, 8)} not ${stack.user ? "ready" : "activated"} within ${Math.round(this.o.pendingTtlMs / 60000)} min: left to the full pass`); }
    // newest LAUNCH first (a stranger's un-activated spam found in the same scan must not starve a fresh launch: a record's launchSlot is set by the Launcher, discovery time is not)
    const ls = (k: string) => { try { return BigInt(this.st.pending[k].launchSlot ?? "0"); } catch { return 0n; } };
    const keys = Object.keys(this.st.pending).sort((a, b) => (ls(b) > ls(a) ? 1 : ls(b) < ls(a) ? -1 : this.st.pending[b].since - this.st.pending[a].since)).slice(0, this.o.maxPending);
    if (!keys.length) return { relay: [], user: [] };
    const admittedBefore = new Set(readAdmittedStrict(this.o.outDir));
    const recInfos: (AccountInfo<Buffer> | null)[] = [];
    for (const part of chunks(keys, 100)) recInfos.push(...(await this.rpc(() => conn.getMultipleAccountsInfo(part.map((k) => new PublicKey(k)), "confirmed"))));
    type Cand = { k: string; rec: ReturnType<typeof parseMarketRecord>; relayKey: PublicKey };
    const cands: Cand[] = [], users: { k: string; rec: UserRecord }[] = [];
    keys.forEach((k, i) => {
      const a = recInfos[i];
      if (!a || !a.owner.equals(stack.launcher)) return; // keep waiting
      try {
        const rec = parseMarketRecord(Buffer.from(a.data));
        if (rec.oracleClass === 0 && stack.user) { users.push({ k, rec }); return; } // never activated on chain: the rules of lean/user-market.ts admit it
        if (!isEligibleRecord(rec.verified, B58(rec.market), admittedBefore)) return; // not activated yet
        cands.push({ k, rec, relayKey: rec.adapterCfg });
      } catch { delete this.st.pending[k]; this.addKnown(k); }
    });
    const user = await this.evaluateUsers(users);
    if (!cands.length) return { relay: [], user };
    // activated: read the relay cfg and the Core market (one batched read)
    const flat = cands.flatMap((c) => [c.relayKey, c.rec.market]);
    const infos: (AccountInfo<Buffer> | null)[] = [];
    for (const part of chunks(flat, 100)) infos.push(...(await this.rpc(() => conn.getMultipleAccountsInfo(part, "confirmed"))));
    const out: Admit[] = [];
    cands.forEach((c, i) => {
      const ra = infos[2 * i], ma = infos[2 * i + 1];
      if (!ra || !ma) return; // InitRelay / CreateMarket not visible yet: keep waiting
      try {
        if (!ra.owner.equals(stack.relayProgram) || !ma.owner.equals(stack.percolator)) { delete this.st.pending[c.k]; this.addKnown(c.k); return; }
        const relay = parseRelayCfg(Buffer.from(ra.data)), mkt = parseMarket(Buffer.from(ma.data));
        if (!isServedRelayCfg(relay, stack.percolator, RELAY_VERSION) || !recordBindsRelay(c.rec, c.relayKey, relay, stack.protocolOwner)) { delete this.st.pending[c.k]; this.addKnown(c.k); return; }
        if (!isServableMarket(mkt, stack.dex)) { if (mkt.statusName !== "Active" && mkt.dex.equals(stack.dex)) { delete this.st.pending[c.k]; this.addKnown(c.k); } return; }
        out.push({ entry: relayEntry(c.rec.market, c.relayKey), record: c.k, launchSlot: c.rec.launchSlot });
      } catch { delete this.st.pending[c.k]; this.addKnown(c.k); }
    });
    return { relay: out, user };
  }

  private async evaluateUsers(users: { k: string; rec: UserRecord }[]): Promise<UserAdmit[]> {
    const { conn, stack } = this.o;
    if (!users.length || !stack.user) return [];
    const res = await readUserCandidates((keys) => this.rpc(() => conn.getMultipleAccountsInfo(keys, "confirmed")), users.map((u) => u.rec), stack.user.pins);
    const out: UserAdmit[] = [];
    res.forEach((c, i) => {
      const k = users[i].k;
      if (c.state === "ok") out.push({ entry: c.entry, record: k, launchSlot: c.record.launchSlot });
      else if (c.state === "refused") { delete this.st.pending[k]; this.addKnown(k); this.log(`FASTPATH user market ${B58(c.record.market).slice(0, 8)} not served: ${c.reason}`); }
    });
    return out;
  }

  /** append to adapter.json / fast-user.json under the run lock; its own cap, so user markets and relay markets never displace each other */
  private async writeUser(admit: UserAdmit[], t: number): Promise<{ added: string[]; skippedAtCap: string[] }> {
    const dir = this.o.outDir, u = this.o.stack.user!, added: string[] = [], skippedAtCap: string[] = [];
    await withDirLock(path.join(dir, "relay.lock"), () => {
      const file = path.join(dir, "adapter.json"), want = userFile(u.pins, []);
      const cur = readJson<ReturnType<typeof userFile>>(file);
      // no adapter.json yet (or one of other pins) = the full pass has not run with these pins: it will find the market itself
      if (!cur || !Array.isArray(cur.markets) || cur.program !== want.program || cur.pushfeed !== want.pushfeed || cur.set !== want.set) return;
      const have = new Map(cur.markets.map((m) => [m.market, m] as const));
      const fast = (readJson<{ markets: (UserEntry & { atMs: number })[] }>(path.join(dir, "fast-user.json"))?.markets ?? []).filter((f) => t - f.atMs <= this.o.keepMs);
      for (const a of admit) {
        if (!have.has(a.entry.market)) {
          if (have.size >= u.max) { skippedAtCap.push(a.entry.market); if (!this.alarmed.has(a.entry.market)) { this.alarmed.add(a.entry.market); this.log(`ALARM FASTPATH user markets are at the cap ${u.max}: ${a.entry.market.slice(0, 8)} is NOT admitted by the fast path; the full pass ranks it (raise LEAN_USER_MARKETS_MAX)`); } }
          else { have.set(a.entry.market, a.entry); added.push(a.entry.market); fast.push({ ...a.entry, atMs: t }); }
        }
        delete this.st.pending[a.record]; this.addKnown(a.record);
      }
      if (!added.length) return;
      putJson(path.join(dir, "fast-user.json"), { markets: fast });
      const all = [...have.values()].sort((a, b) => (a.market < b.market ? -1 : a.market > b.market ? 1 : 0));
      // a stack whose first market is a user market: the keeper refuses a manifest with no market
      const mf = path.join(dir, "manifest.json"), man = readJson<Record<string, unknown>>(mf);
      if (man && typeof man === "object" && (!man.markets || Object.keys(man.markets as object).length === 0)) putJson(mf, { ...man, markets: { [all[0].market.toUpperCase()]: { market: all[0].market } } });
      putJson(file, userFile(u.pins, all));
    });
    for (const a of admit) if (added.includes(a.entry.market)) this.log(`FASTPATH admitted ${a.entry.market} (launch slot ${a.launchSlot}): user market added to adapter.json, the keeper reloads it`);
    return { added, skippedAtCap };
  }

  /** append to relay.json / admitted.json / fast.json under the run lock; only markets not already served; never beyond the cap */
  private async write(admit: Array<{ entry: RelayEntry; record: string; launchSlot: bigint }>, t: number): Promise<{ added: string[]; skippedAtCap: string[] }> {
    const dir = this.o.outDir, added: string[] = [], skippedAtCap: string[] = [];
    let slot: number | null = null;
    try { slot = await this.rpc(() => this.o.conn.getSlot("confirmed")); } catch { /* only for the log line */ }
    await withDirLock(path.join(dir, "relay.lock"), () => {
      const relayFile = path.join(dir, "relay.json");
      const cur = readJson<{ program: string; markets: RelayEntry[] }>(relayFile);
      // no relay.json yet = the full pass has not run: it will find the market itself
      if (!cur || !Array.isArray(cur.markets) || cur.program !== B58(this.o.stack.relayProgram)) return;
      const have = new Map(cur.markets.map((m) => [m.market, m] as const));
      const fast = (readJson<{ markets: FastEntry[] }>(path.join(dir, "fast.json"))?.markets ?? []).filter((f) => t - f.atMs <= this.o.keepMs);
      for (const a of admit) {
        if (have.has(a.entry.market)) { delete this.st.pending[a.record]; this.addKnown(a.record); continue; }
        if (have.size >= this.o.stack.max) { skippedAtCap.push(a.entry.market); delete this.st.pending[a.record]; this.addKnown(a.record); if (!this.alarmed.has(a.entry.market)) { this.alarmed.add(a.entry.market); this.log(`ALARM FASTPATH served set is at the cap ${this.o.stack.max}: new market ${a.entry.market.slice(0, 8)} is NOT admitted by the fast path; the full pass ranks it (raise LEAN_DISCOVER_MAX)`); } continue; }
        have.set(a.entry.market, a.entry); added.push(a.entry.market); fast.push({ ...a.entry, atMs: t, recordLaunchSlot: a.launchSlot.toString() });
      }
      if (!added.length) { if (admit.length) putJson(path.join(dir, "fast.json"), { markets: fast }); return; }
      // sticky admission (the full pass reads admitted.json): a market Unverify resets before the pass ever saw it verified must stay served
      const prevAdm = readAdmittedStrict(dir);
      putJson(path.join(dir, "admitted.json"), [...new Set([...prevAdm, ...added])].sort());
      putJson(path.join(dir, "fast.json"), { markets: fast });
      const all = [...have.values()].sort((a, b) => (a.market < b.market ? -1 : a.market > b.market ? 1 : 0));
      // the keeper refuses a manifest with no market (config.ts "manifest has no market"): after a pass that served nothing the manifest's `markets` is empty, so the first fast admission fills it in
      // exactly as the pass does (first served market in market-key order); a manifest that already names a market is the pass's to rewrite
      const mf = path.join(dir, "manifest.json"), man = readJson<Record<string, unknown>>(mf);
      if (man && typeof man === "object" && (!man.markets || Object.keys(man.markets as object).length === 0)) putJson(mf, { ...man, markets: { [all[0].symbol]: { market: all[0].market } } });
      putJson(relayFile, { program: cur.program, markets: all });
      for (const a of admit) if (added.includes(a.entry.market)) { delete this.st.pending[a.record]; this.addKnown(a.record); }
    });
    for (const a of admit) if (added.includes(a.entry.market)) this.log(`FASTPATH admitted ${a.entry.market} (launch slot ${a.launchSlot}${slot !== null ? `, ${BigInt(slot) - a.launchSlot} slots after launch` : ""}): added to relay.json, the keeper reloads it`);
    return { added, skippedAtCap };
  }

  private save() {
    // known is bounded: a record key is 44 chars; 20k keys = under 1 MB
    if (this.st.known.length > 20_000) { this.st.known = this.st.known.slice(-20_000); this.knownCache = null; }
    putJson(this.stateFile, this.st);
  }
  /** records waiting for Activate (health) */
  pendingCount(): number { return Object.keys(this.st.pending).length; }
}
