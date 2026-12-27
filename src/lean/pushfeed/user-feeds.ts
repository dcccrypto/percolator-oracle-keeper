/**
 * User-token feeds found while running (PFP_USER_FEEDS=1). The feed log (user-policy.ts) says which feeds exist; the chain decides which of them are real:
 * a memo is served only when the feed account it names is a PushFeed feed of the pinned set, with its unit, storing the hash of the policy the memo expands to.
 * Anyone can write a memo at the log address, so everything here is bounded and nothing a stranger sends can replace or drop an accepted feed.
 *
 * A feed is awake while it was created or woken less than AWAKE_SEC ago, or an Active Core market reads it through an OracleAdapter
 * (`relayProgram` given: the rewritten Core, through a FeedRelay with source type 4).
 * A failed RPC call never changes an answer: cursors stay, pending work stays, accepted feeds stay, the last market answer stays.
 */
import * as fs from "node:fs";
import { PublicKey, type AccountInfo, type Commitment, type Finality } from "@solana/web3.js";
import { MAGIC, STATUS, ADAPTER_CFG_SIZE, AdapterOff } from "../vendor/percolator-cli/lean/constants.js";
import { deriveOracleAuth } from "../vendor/percolator-cli/lean/instructions.js";
import { parseMarket } from "../vendor/percolator-cli/lean/parsers.js";
import { parseMarket as parseMarket2, STATUS as STATUS2 } from "../rewrite/vendor/core2/index.js";
import { deriveRelayPda, parseRelayCfg, RELAY_CFG_SIZE, RELAY_VERSION, SOURCE_PUSH } from "../rewrite/vendor/companions/feedrelay.js";
import { deriveRoot, parseRoot, ROOT_SIZE } from "./client.ts";
import { parseAnyFeed } from "./feed.ts";
import { accountsOf, DEAREST } from "../price/index.ts";
import { marketOf } from "../price/market.ts";
import { errText, pfp, Said, type Log } from "./log.ts";
import { Places, type Most } from "./places.ts";
import { loadPolicy, type LoadedPolicy } from "./policy.ts";
import { expandUserPolicy, FEED_LOG_SEED, feedEventsInMemo, parseFeedEvent, type FeedEvent } from "./user-policy.ts";

/** a feed nobody has opened a market on stays pushed this long after it was created or asked for again */
export const AWAKE_SEC = 3_600;
export const MARKET_CHECK_MS = 60_000;
/** most markets read in one check: anyone can point an adapter at a feed, so the rest wait for the next one */
export const MARKETS_PER_CHECK = 1_000;
/** a feed whose market a check no longer finds is still pushed for this many checks: one answer that leaves something out is not proof that a market is gone */
export const MISSES_ALLOWED = 10;
/** a robot without a store asks this often for a market that the node refuses, though it answers for others: with 99 more, with nine, then alone */
export const REFUSALS_ALLOWED = 5;
/** and stops after this many refused reads in one look, however many there are to ask for alone: the first look is over before the first price */
export const REFUSED_PER_LOOK = 20;
/** OracleAdapter has two config layouts: the hybrid one has 16 bytes more */
const ADAPTER_SIZES = [ADAPTER_CFG_SIZE, ADAPTER_CFG_SIZE + 16];
/** a feed dropped from a full `pending` may have been a real one: the log is read again from the start, at most this often; after a first reading too, once */
export const REWALK_SEC = 600;
/** and in any case this often: a node that leaves old entries out gives an answer that looks complete (accepted feeds are skipped, so this costs one call per 1,000 entries) */
export const REWALK_ALWAYS_SEC = 3_600;
/** most user feeds pushed at once when nobody says otherwise (the registrar's capacity) */
export const USER_FEEDS_MAX = 200;
export const PAGE = 1_000;
/** getMultipleAccounts takes at most this many keys in one call */
const MAX_KEYS_PER_READ = 100;
/** memos whose feed account is not there yet: how many are remembered, for how long, and how many old ones are looked at again per poll */
export const PENDING_MAX = 1_000, PENDING_TTL_SEC = 900, RETRY_PER_POLL = 200;
/** wake memos waiting for their signer check, and checks (one getTransaction each) per poll */
export const WAKES_MAX = 500, WAKE_CHECKS_PER_POLL = 20;
const PAGES_PER_POLL = 20;

export const feedLogAddress = (program: PublicKey, set: PublicKey): PublicKey => PublicKey.findProgramAddressSync([Buffer.from(FEED_LOG_SEED), set.toBuffer()], program)[0];

export interface FeedConn {
  getSignaturesForAddress(address: PublicKey, o: { limit?: number; before?: string; until?: string }, commitment?: Finality): Promise<{ signature: string; err: unknown; memo: string | null; blockTime?: number | null }[]>;
  getTransaction(signature: string, o: { commitment: Finality; maxSupportedTransactionVersion: number }): Promise<{ meta?: { err: unknown } | null; transaction: { message: { staticAccountKeys: PublicKey[]; header: { numRequiredSignatures: number } } } } | null>;
  getMultipleAccountsInfo(keys: PublicKey[], commitment?: Commitment): Promise<(AccountInfo<Buffer> | null)[]>;
  getProgramAccounts(program: PublicKey, o: { commitment?: Commitment; filters?: { dataSize: number }[] }): Promise<readonly { pubkey: PublicKey; account: { data: Buffer } }[]>;
}
export interface UserFeedsOpts {
  conn: FeedConn; programId: PublicKey; set: PublicKey; /** OracleAdapter and Core program ids: what "a market uses it" means */ adapterProgram: PublicKey; coreProgram: PublicKey; /** the stack of the rewritten Core: markets are found by their relay, and `adapterProgram` is not asked */ relayProgram?: PublicKey;
  stateFile: string; log: Log; now?: () => number; marketsPerCheck?: number;
  /** how many tokens have a place, and how many accounts a look at all of them may need (price/index.ts, `carries`) */ most?: Most;
  /** feeds that always have one, whatever becomes of them: the launch markets */ first?: string[];
  /** has this pool steps so fine that its depth takes many accounts (price/index.ts, `fine`)? undefined = nobody knows yet */ fine?: (pool: string) => boolean | undefined;
}
/** who is served, and whether one more could be: what the create page asks before anybody pays */
export interface Served { served: LoadedPolicy[]; /** awake, but without a place: no price service */ waiting: string[]; doc: { room: boolean; max: number; taken: number; accounts: { max: number; taken: number }; served: string[]; waiting: string[] } }

interface Accepted { event: FeedEvent; lp: LoadedPolicy; createdAt: number; wokenAt?: number; /** awake again from here on, after a sleep */ since?: number; slept?: boolean }
/** what the checks found of a feed that an Active market reads: checks in a row that did not find one, that found no position in it, and from when there was one (0 = none) */
interface Used { misses: number; flat: number; pos: number }
interface Pending { event: FeedEvent; createdAt: number; seenAt: number; tries: number }
interface Wake { feed: string; sig: string; at: number }
interface Walk { head: string; before: string }
interface StateDoc { v: 1; program: string; set: string; cursor?: string; walk?: Walk; feeds: { event: FeedEvent; createdAt: number; wokenAt?: number; since?: number; slept?: boolean }[]; pending: Pending[]; wakes: Wake[]; used: string[]; /** who has a place now: the orders feed serves these and nobody else */ served: string[]; /** the same in the order in which they got their places */ places?: string[]; rewalk?: boolean; /** unix s the log is read from its start again */ nextWalkAt?: number; /** unix s from when there was no store; until the log has been read a second time */ start?: number }

const policyOf = (e: FeedEvent): LoadedPolicy => loadPolicy(expandUserPolicy(e), "<feed-log>");

export class UserFeeds {
  private accepted = new Map<string, Accepted>(); // by feed
  private pending = new Map<string, Pending>(); // by policy hash: a forged memo naming a real feed must not displace the real one
  private wakes = new Map<string, Wake>(); // by signature
  private cursor: string | undefined;
  private walk: Walk | undefined;
  private used = new Map<string, Used>(); // feeds an Active market reads
  private quiet = new Map<string, number>(); // markets, and in how many readings in a row they were not Active
  private lastFeed: string | undefined; private lastMarket = new Map<string, string>(); // whose turn it was last, and which market of each feed
  private auths = new Map<string, PublicKey>(); // adapter -> its oracle PDA: finding one costs ~0.4 ms, and strangers can make adapters
  private rewalk = false; private rewalkedAt = -Infinity; private nextWalkAt: number;
  private marketAtMs = -Infinity;
  private dirty = false;
  private seats: Places; // who has a place
  /** Without a store: the markets that are still to be read, with how often the node refused them; how many times all of them have been read; and since when (until the log has been read twice) */
  private left: Map<string, number> | undefined; private readings = 0; private start: number | undefined; private again = false;
  private readonly logAddress: PublicKey;
  constructor(private o: UserFeedsOpts) {
    const { most = { tokens: USER_FEEDS_MAX, accounts: Infinity }, first = [], fine = () => false } = o;
    this.seats = new Places({ most, first, cost: (f) => { const a = this.accepted.get(f), m = a && marketOf(a.lp.policy.market, a.lp.policy); return a && (m ? [accountsOf(m, (p) => fine(p) === true), accountsOf(m, (p) => fine(p) !== false)] : [0, 0]); } }, DEAREST);
    this.logAddress = feedLogAddress(o.programId, o.set); this.nextWalkAt = this.nowSec() + REWALK_SEC; this.start = this.nowSec(); this.load();
  }
  private nowSec() { return Math.floor((this.o.now ?? Date.now)() / 1000); }
  private fail(stage: string, e: unknown) { this.o.log(pfp("FAIL", { stage, err: errText(e) })); }

  /** A missing, torn or foreign state file = start over: the log is walked from the beginning again. */
  private load() {
    let d: StateDoc;
    try { d = JSON.parse(fs.readFileSync(this.o.stateFile, "utf8")) as StateDoc; } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") this.fail("feedstate_read", e); return; }
    try {
      if (d.v !== 1 || d.program !== this.o.programId.toBase58() || d.set !== this.o.set.toBase58()) return;
      const feeds = d.feeds.map((f) => ({ ...f, lp: policyOf(f.event) }));
      const pending = d.pending.map((p) => [policyOf(p.event).hashHex, p] as const);
      for (const f of feeds) this.accepted.set(f.event.f, f);
      this.pending = new Map(pending); this.wakes = new Map(d.wakes.map((w) => [w.sig, w]));
      this.cursor = d.cursor; this.walk = d.walk; this.used = new Map(d.used.map((f) => [f, { misses: 0, flat: 0, pos: 0 }])); this.rewalk = !!d.rewalk; this.start = d.start;
      if (d.places) { this.seats.held = d.places.filter((f) => this.accepted.has(f)); this.seats.fresh = false; }
      if (this.cursor && Number.isFinite(d.nextWalkAt)) this.nextWalkAt = Math.min(d.nextWalkAt!, this.nowSec() + REWALK_ALWAYS_SEC); // a restart does not put off a reading that is due
    } catch (e) { this.fail("feedstate_parse", e); }
  }
  private save() {
    if (!this.dirty) return;
    const d: StateDoc = {
      v: 1, program: this.o.programId.toBase58(), set: this.o.set.toBase58(), ...(this.cursor ? { cursor: this.cursor } : {}), ...(this.walk ? { walk: this.walk } : {}),
      feeds: [...this.accepted.values()].map(({ event, createdAt, wokenAt, since, slept }) => ({ event, createdAt, ...(wokenAt !== undefined ? { wokenAt } : {}), ...(since !== undefined ? { since } : {}), ...(slept ? { slept } : {}) })),
      pending: [...this.pending.values()], wakes: [...this.wakes.values()], used: [...this.used.keys()], served: this.places().doc.served, ...(this.seats.fresh ? {} : { places: this.seats.held }), ...(this.rewalk ? { rewalk: true } : {}), nextWalkAt: this.nextWalkAt, ...(this.start !== undefined ? { start: this.start } : {}),
    };
    try {
      const tmp = `${this.o.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
      fs.renameSync(tmp, this.o.stateFile);
      this.dirty = false;
    } catch (e) { this.fail("feedstate_write", e); }
  }

  /** one round: new log entries, feed accounts still unseen, wake signers, and (every MARKET_CHECK_MS) which feeds markets use. Never throws. */
  async poll(): Promise<void> {
    // accepted feeds are skipped by the walk, so a second one costs its pages and the unknown memos
    const now = this.nowSec();
    if (!this.walk && ((this.rewalk && now - this.rewalkedAt >= REWALK_SEC) || now >= this.nextWalkAt)) { this.rewalk = false; this.again = true; this.rewalkedAt = now; this.nextWalkAt = now + REWALK_ALWAYS_SEC; this.cursor = undefined; this.dirty = true; }
    try { await this.readLog(); } catch (e) { this.fail("feedlog", e); }
    try { await this.verify([...this.pending].filter(([, p]) => p.tries > 0).sort((a, b) => a[1].tries - b[1].tries).slice(0, RETRY_PER_POLL)); } catch (e) { this.fail("feedverify", e); }
    try { await this.checkWakes(); } catch (e) { this.fail("feedwake", e); }
    const t = (this.o.now ?? Date.now)(), sec = Math.floor(t / 1000); let checked = false;
    // who has a place and is no longer awake is looked at now, so that the place is free soon; and a first reading of all of them goes on at once
    if (this.accepted.size && (this.left || t - this.marketAtMs >= MARKET_CHECK_MS || this.seats.held.some((f) => !this.o.first?.includes(f) && !this.awake(this.accepted.get(f)!, sec)))) try { checked = await this.checkMarkets(); if (!this.left || this.readings) this.marketAtMs = t; } catch (e) { this.fail("feedmarkets", e); }
    this.sleepers();
    // a place is taken back only after a look that found nobody: while the markets cannot be read nobody loses one
    const text = () => JSON.stringify([this.seats.fresh, ...this.seats.held]), was = text(), has = new Set(this.seats.held);
    this.seats.give([...this.accepted.values()].filter((a) => this.awake(a, sec) || (!checked && has.has(a.event.f))).map((a) => ({ f: a.event.f, pos: !!this.used.get(a.event.f)?.pos, since: a.since ?? a.createdAt })), this.readings > 1, this.readings > 0 || this.allFit()); if (text() !== was) this.dirty = true;
    this.save();
  }
  /** everything that is in the log fits together: then nobody can be shut out. (A robot that was given no limits has nobody to shut out) */
  private allFit(): boolean { return !this.o.most || (!!this.cursor && this.seats.fit([...this.accepted.keys(), ...[...this.pending.values()].map((p) => p.event.f)])); }
  private awake(a: Accepted, now = this.nowSec()): boolean { return this.used.has(a.event.f) || now - Math.max(a.createdAt, a.wokenAt ?? 0) < AWAKE_SEC; }
  /** who wakes after a sleep starts at the back: an old feed that was put away does not come before those that are served meanwhile */
  private sleepers() {
    if (this.marketAtMs === -Infinity) return; // (whether markets use them has not been read)
    const now = this.nowSec();
    for (const a of this.accepted.values()) if (!this.awake(a)) { if (!a.slept) a.slept = this.dirty = true; } else if (a.slept) { a.since = now - (a.wokenAt ?? 0) < AWAKE_SEC ? a.wokenAt! : now; delete a.slept; this.dirty = true; }
  }

  /** Newest-first pages back to the cursor (to the start on the first run). The cursor moves only when the whole walk is done and every page was checked. */
  private async readLog() {
    let before = this.walk?.before, head = this.walk?.head;
    for (let page = 0; page < PAGES_PER_POLL; page++) {
      const got = await this.o.conn.getSignaturesForAddress(this.logAddress, { limit: PAGE, ...(this.cursor ? { until: this.cursor } : {}), ...(before ? { before } : {}) }, "confirmed");
      head ??= got[0]?.signature;
      for (const s of got) if (!s.err) this.ingest(s.signature, s.memo, s.blockTime ?? this.nowSec());
      try { await this.verify([...this.pending].filter(([, p]) => p.tries === 0)); }
      finally { this.trim(); } // on a failed read the cursor has not moved, so anything trimmed is read again
      if (got.length < PAGE) { if (head && head !== this.cursor) { this.cursor = head; this.dirty = true; } if (this.again && this.start !== undefined) { this.start = undefined; this.dirty = true; } if (this.walk) { this.walk = undefined; this.dirty = true; } return; }
      before = got[got.length - 1]!.signature;
      this.walk = { head: head!, before }; this.dirty = true;
    }
  }

  private ingest(sig: string, memo: string | null, at: number) {
    for (const ev of feedEventsInMemo(memo)) {
      if (ev.op === "wake") {
        // older than the awake window = nothing left to wake
        if (this.nowSec() - at < AWAKE_SEC && !this.wakes.has(sig)) { this.wakes.set(sig, { feed: ev.f, sig, at }); this.dirty = true; }
        continue;
      }
      let hash: string;
      try { hash = policyOf(ev).hashHex; } catch { continue; }
      // a repeated memo (anyone can copy one) never makes a feed younger than its first announcement
      const have = this.accepted.get(ev.f);
      if (have?.lp.hashHex === hash) { if (at < have.createdAt) { have.createdAt = at; this.dirty = true; } continue; }
      const p = this.pending.get(hash);
      if (p) { if (at < p.createdAt) { p.createdAt = at; this.dirty = true; } continue; }
      this.pending.set(hash, { event: parseFeedEvent(ev) as FeedEvent, createdAt: at, seenAt: this.nowSec(), tries: 0 });
      this.dirty = true;
    }
  }

  /** memory bound: the most-retried go first from `pending`, the oldest (unknown feeds before known) from `wakes` */
  private trim() {
    if (this.pending.size > PENDING_MAX) for (const [k] of [...this.pending].sort((a, b) => b[1].tries - a[1].tries || a[1].seenAt - b[1].seenAt).slice(0, this.pending.size - PENDING_MAX)) { this.pending.delete(k); this.rewalk = this.dirty = true; }
    if (this.wakes.size > WAKES_MAX) for (const w of [...this.wakes.values()].sort((a, b) => Number(this.accepted.has(a.feed)) - Number(this.accepted.has(b.feed)) || a.at - b.at).slice(0, this.wakes.size - WAKES_MAX)) { this.wakes.delete(w.sig); if (this.accepted.has(w.feed)) this.rewalk = this.dirty = true; }
  }

  /** the feed accounts of `items`, batched; accepted, refused for good, or (account not there yet) kept for later */
  private async verify(items: [string, Pending][]) {
    if (!items.length) return;
    let refused = 0, why = "";
    for (let i = 0; i < items.length; i += MAX_KEYS_PER_READ) {
      const chunk = items.slice(i, i + MAX_KEYS_PER_READ);
      const infos = await this.o.conn.getMultipleAccountsInfo(chunk.map(([, p]) => new PublicKey(p.event.f)), "confirmed");
      chunk.forEach(([hash, p], n) => {
        const info = infos[n];
        this.dirty = true;
        if (!info) {
          p.tries++;
          // waiting is for a node that lags behind the log: an announcement this old whose account was asked for twice has no feed
          const now = this.nowSec(); if (now - p.seenAt > PENDING_TTL_SEC || (p.tries > 1 && now - p.createdAt > PENDING_TTL_SEC)) this.pending.delete(hash);
          return;
        }
        this.pending.delete(hash);
        const lp = policyOf(p.event);
        const f = info.owner.equals(this.o.programId) ? parseAnyFeed(info.data) : null;
        const bad = !f ? "not a PushFeed feed account" : !f.set.equals(this.o.set) ? "feed of another set" : f.unitExp !== p.event.u ? "unitExp differs" : !f.policyHash.equals(lp.hash) ? "policy hash differs" : "";
        if (bad) { refused++; why = `${p.event.f}: ${bad}`; return; }
        const old = this.accepted.get(p.event.f);
        this.accepted.set(p.event.f, { ...old, event: p.event, lp, createdAt: p.createdAt });
        // it was there when this robot began without a store, and the first reading of the log did not show it: so that was not all, and the list is made anew
        if (this.start !== undefined && p.createdAt < this.start) { this.seats.fresh = true; this.left = undefined; this.readings = 0; }
        this.marketAtMs = -Infinity; // ask at once whether a market already uses it (a restart without state)
        this.o.log(pfp("FEED", { feed: p.event.f, market: lp.policy.market, mint: p.event.m, tier: p.event.t }));
      });
    }
    if (refused) this.o.log(pfp("REFUSE", { memos: refused, last: why }));
  }

  /** A wake counts only when the PushFeed root admin signed the transaction that carried it. */
  private async checkWakes() {
    const now = this.nowSec();
    for (const w of [...this.wakes.values()]) if (now - w.at >= AWAKE_SEC) { this.wakes.delete(w.sig); this.dirty = true; }
    const soon = (a: Accepted) => this.used.has(a.event.f) || now - Math.max(a.createdAt, a.wokenAt ?? 0) < AWAKE_SEC / 2;
    // anybody can write one: those of a feed that is awake anyway are not asked for, and of the others the newest and the oldest in turn, so that a crowd of new ones does not hide the real one
    const known = [...this.wakes.values()].filter((w) => this.accepted.has(w.feed) && !soon(this.accepted.get(w.feed)!)).sort((a, b) => b.at - a.at), todo: Wake[] = [];
    while (known.length && todo.length < WAKE_CHECKS_PER_POLL) { todo.push(known.shift()!); if (known.length) todo.push(known.pop()!); }
    if (!todo.length) return;
    const root = deriveRoot(this.o.programId)[0];
    const [info] = await this.o.conn.getMultipleAccountsInfo([root], "confirmed");
    if (!info || !info.owner.equals(this.o.programId) || info.data.length !== ROOT_SIZE) throw new Said("PushFeed root account missing");
    const admin = parseRoot(Buffer.from(info.data)).admin;
    for (const w of todo) {
      if (!this.wakes.has(w.sig)) continue;
      const a = this.accepted.get(w.feed)!;
      if (w.at <= (a.wokenAt ?? 0)) { this.wakes.delete(w.sig); this.dirty = true; continue; }
      const tx = await this.o.conn.getTransaction(w.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!tx) continue; // not served yet: ask again next poll
      this.wakes.delete(w.sig); this.dirty = true;
      const m = tx.transaction.message;
      if (tx.meta?.err || !m.staticAccountKeys.slice(0, m.header.numRequiredSignatures).some((k) => k.equals(admin))) continue;
      a.wokenAt = w.at;
      this.o.log(pfp("WAKE", { feed: w.feed, market: a.lp.policy.market }));
    }
  }

  private authOf(adapter: PublicKey): PublicKey {
    const k = adapter.toBase58(); let a = this.auths.get(k);
    if (!a) this.auths.set(k, a = this.o.relayProgram ? deriveRelayPda(this.o.relayProgram, adapter)[0] : deriveOracleAuth(this.o.adapterProgram, adapter)[0]);
    return a;
  }

  /** At most `max` markets, one of each feed at a time. It goes on after the feed, and in a feed after the market, that was read last: by name, so that nobody is passed over when others come or go */
  private inTurn(bound: { feed: string; market: PublicKey }[], max: number): string[] {
    const sets = new Map<string, Set<string>>(), out = new Set<string>(), after = (l: Iterable<string>, last = "") => { const s = [...l].sort(), i = s.findIndex((x) => x > last); return i > 0 ? [...s.slice(i), ...s.slice(0, i)] : s; };
    for (const b of bound) { const l = sets.get(b.feed) ?? new Set(); sets.set(b.feed, l.add(b.market.toBase58())); }
    for (const f of [...this.lastMarket.keys()]) if (!sets.has(f)) this.lastMarket.delete(f);
    const all = after(sets.keys(), this.lastFeed), lists = new Map(all.map((f) => [f, after(sets.get(f)!, this.lastMarket.get(f))])); this.lastFeed = all[Math.min(max, all.length) - 1];
    for (let n = 0, left = all; left.length && out.size < max; n++) { left = left.filter((f) => lists.get(f)!.length > n); for (const f of left) if (out.size < max) { const k = lists.get(f)![n]!; out.add(k); this.lastMarket.set(f, k); } }
    return [...out];
  }

  /**
   * Feeds that an Active Core market reads: adapter configs of known feeds, then their markets (the market must name the adapter's PDA as its oracle). A market is read once
   * however many adapters name it. A feed counts in either leg (price or quote) and in either layout.
   *
   * The markets of the feeds that are awake or have a place come first, those that have a place before the rest, and ALL of them, in every check: whoever has positions is seen whatever others make, for the same token or for another one.
   * Only a market that was not Active in ten readings in a row (it was closed for good) is not among them. Those, and the markets of feeds that sleep, share what is left of MARKETS_PER_CHECK, at least half of it, in turn.
   * Without a store it is a reading of every market there is, however many looks that takes: `left`, `readings`.
   * True: everything that comes first has been read. False: the node refused some of it, so this look proves nothing about who is gone.
   */
  private async checkMarkets(): Promise<boolean> {
    const { conn, adapterProgram, coreProgram } = this.o;
    const key = (b: Buffer, o: number) => new PublicKey(b.subarray(o, o + 32)), relay = this.o.relayProgram;
    // whole accounts (312 B or 352 B each): the repo allows partial reads only at reviewed sites (no-market-dataslice.test.ts)
    const all = (await Promise.all((relay ? [RELAY_CFG_SIZE] : ADAPTER_SIZES).map((dataSize) => conn.getProgramAccounts(relay ?? adapterProgram, { commitment: "confirmed", filters: [{ dataSize }] })))).flat();
    const bound = all.flatMap(({ pubkey, account: { data: d } }): { adapter: PublicKey; feed: string; market: PublicKey }[] => {
      if (relay) {
        let r: ReturnType<typeof parseRelayCfg>; try { r = parseRelayCfg(Buffer.from(d)); } catch { return []; }
        const feed = r.sourceAccount.toBase58();
        return r.version === RELAY_VERSION && r.sourceType === SOURCE_PUSH && r.percolator.equals(coreProgram) && r.sourceOwner.equals(this.o.programId) && this.accepted.has(feed) ? [{ adapter: pubkey, feed, market: r.market }] : [];
      }
      if (!ADAPTER_SIZES.includes(d.length) || d.readUInt32LE(0) !== MAGIC.ADAPTER || !key(d, AdapterOff.percProg).equals(coreProgram)) return [];
      return [...new Set([AdapterOff.feedAccount, AdapterOff.quoteFeed].map((o) => key(d, o).toBase58()))].filter((f) => this.accepted.has(f))
        .map((feed) => ({ adapter: pubkey, feed, market: key(d, AdapterOff.market) }));
    });
    // a few hundred new adapters at a time, so a flood of them never holds up a tick
    let fresh = 0; const known = new Set(bound.map((b) => b.adapter.toBase58()));
    for (const k of [...this.auths.keys()]) if (!known.has(k)) this.auths.delete(k);
    for (const b of bound) if (!this.auths.has(b.adapter.toBase58())) { this.authOf(b.adapter); if (++fresh % 200 === 0) await new Promise((res) => setImmediate(res)); }
    const byMarket = new Map<string, typeof bound>();
    for (const b of bound) { const k = b.market.toBase58(), l = byMarket.get(k); if (l) l.push(b); else byMarket.set(k, [b]); }
    for (const k of [...this.quiet.keys()]) if (!byMarket.has(k)) this.quiet.delete(k);
    const { served } = this.places().doc, placed = new Set(served), max = this.o.marketsPerCheck ?? MARKETS_PER_CHECK, own = bound.filter((b) => (placed.has(b.feed) || this.awake(this.accepted.get(b.feed)!)) && (this.quiet.get(b.market.toBase58()) ?? 0) < MISSES_ALLOWED);
    const first = new Set([...own.filter((b) => placed.has(b.feed)), ...own].map((b) => b.market.toBase58())), rest = Math.max(Math.ceil(max / 2), max - first.size);
    // Without a store every market is read, however many there are: those that exist when the reading begins, so that nobody can make it endless. What has been read stays read when the node breaks off
    const left = this.left = this.seats.fresh && this.cursor ? this.left ?? new Map([...byMarket.keys()].map((k) => [k, 0])) : undefined;
    const todo = left ? [...[...first].filter((k) => left.has(k)), ...[...left.keys()].filter((k) => !first.has(k)).slice(0, rest), ...[...first].filter((k) => !left.has(k))] : [...first, ...this.inTurn(bound.filter((b) => !first.has(b.market.toBase58())), rest)];
    const used = new Set<string>(), held = new Set<string>(), together = (k: string) => [MAX_KEYS_PER_READ, MAX_KEYS_PER_READ / 10][left?.get(k) ?? 0] ?? 1; let refused = 0;
    for (let i = 0, n = 1; i < todo.length; i += n) {
      const most = together(todo[i]!); for (n = 1; n < most && i + n < todo.length && together(todo[i + n]!) === most;) n++;
      const chunk = todo.slice(i, i + n);
      let infos: (AccountInfo<Buffer> | null)[];
      // without those that come first nothing is known; without some of the others only these are not
      try { infos = await conn.getMultipleAccountsInfo(chunk.map((k) => new PublicKey(k)), "confirmed"); } catch (e) {
        if (!left) { if (i < first.size) throw e; this.fail("feedmarkets", e); break; }
        // is it these, or does the node refuse everything now? Then it has broken off, and nothing is counted
        this.fail("feedmarkets", e); refused++; try { await conn.getMultipleAccountsInfo([this.o.set], "confirmed"); } catch { break; }
        const given = chunk.filter((k) => { if (!left.has(k)) return false; const n = left.get(k)! + 1; left.set(k, n); return n >= REFUSALS_ALLOWED && left.delete(k); }); if (given.length) this.o.log(pfp("SKIP", { market: given.join(), reason: "unreadable" }));
        if (refused < REFUSED_PER_LOOK) continue; else break;
      }
      chunk.forEach((k, n) => {
        const info = infos[n]; left?.delete(k); this.quiet.set(k, (this.quiet.get(k) ?? 0) + 1);
        if (!info || !info.owner.equals(coreProgram)) return;
        try {
          const m = relay ? parseMarket2(Buffer.from(info.data)) : parseMarket(Buffer.from(info.data)); if (m.status !== (relay ? STATUS2 : STATUS).ACTIVE) return;
          const open = m.oiLong > 0n || m.oiShort > 0n;
          for (const b of byMarket.get(k) ?? []) if (m.oracleAuth.equals(this.authOf(b.adapter))) { used.add(b.feed); this.quiet.set(k, 0); if (open) held.add(b.feed); }
        } catch { /* not a market */ }
      });
    }
    if (left && !left.size) { this.left = undefined; this.readings++; }
    // of what was not read nothing is known: it does not count as gone or closed
    const text = () => [...this.used.keys()].join(), was = text(), now = this.nowSec(), next = new Map<string, Used>();
    for (const f of used) { const u = this.used.get(f), flat = held.has(f) ? 0 : (u?.flat ?? 0) + (refused ? 0 : 1); next.set(f, { misses: 0, flat, pos: held.has(f) ? u?.pos || now : flat > MISSES_ALLOWED ? 0 : (u?.pos ?? 0) }); }
    for (const [f, u] of this.used) if (!used.has(f) && u.misses < MISSES_ALLOWED) next.set(f, { ...u, misses: u.misses + (refused ? 0 : 1) });
    this.used = next; if (text() !== was) this.dirty = true; return !refused;
  }

  /** the feeds to push now */
  active(): LoadedPolicy[] { return this.places().served; }
  /** who is served now, and who waits */
  places(): Served {
    const { most = { tokens: USER_FEEDS_MAX, accounts: Infinity } } = this.o, s = this.seats.seats(), on = new Set(s.served), served = s.served.flatMap((f) => this.accepted.get(f) ?? []), names = (l: Accepted[]) => l.map((a) => a.event.f).sort();
    const waiting = names([...this.accepted.values()].filter((a) => !on.has(a.event.f) && this.awake(a)));
    return { served: served.map((a) => a.lp), waiting, doc: { room: !waiting.length && s.taken < most.tokens && s.accounts + DEAREST <= most.accounts, max: most.tokens, taken: s.taken, accounts: { max: most.accounts, taken: s.accounts }, served: names(served), waiting } };
  }
}

/** The robot keys its state by market name, so of two feeds with the same name the later one gets its key appended. Only the name in memory changes: hash and tag stay those of the announced policy. */
export function namedOnce(user: LoadedPolicy[]): LoadedPolicy[] {
  const names = new Set<string>();
  return [...user].sort((a, b) => (a.policy.feed < b.policy.feed ? -1 : 1)).map((l) => {
    const lp = names.has(l.policy.market) ? { ...l, policy: { ...l.policy, market: `${l.policy.market}.${l.policy.feed.slice(0, 8)}` } } : l; names.add(lp.policy.market); return lp;
  });
}
