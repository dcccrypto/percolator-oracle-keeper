/**
 * lean/user-market.ts — which USER-TOKEN markets the keeper serves (Launcher oracle class 0: Toly's OracleAdapter reading a PushFeed feed).
 *
 * Anyone can launch one, with any adapter parameters, so the keeper (which pays every crank) serves a market only inside fixed limits. A class-0 record is never
 * activated on chain (record.verified stays 0): these rules, not `verified`, are the admission. The feature is off unless the stack manifest pins
 * `userFeeds: { program, set }`. checkUserMarket is pure; readUserCandidates does the two batched reads shared by the full pass and the fast path.
 */
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { deriveOracleAuth, parseAdapterConfig, parseMarket, type AdapterConfig, type Market } from "./vendor/percolator-cli/lean/index.js";
import { FEED_SIZE, parseFeed } from "./pushfeed/client.ts";

export const FEED_TYPE_CUSTOM = 0;
/** "FEED" at 0 (what the adapter reads) and "PFDA" at 32 (a PushFeed feed account) */
const FEED_MAGIC = 0x44454546, PF_MAGIC = 0x41444650;
export const USER_LIMITS = {
  /** narrower than this and a normal feed (a Post every ~20 slots, conf up to 50 bps) is refused by the adapter most of the time: the market would only ever go stale */ minFeedAge: 50n, minConfBps: 50n,
  /** thin margin makes open interest cheap to fake, and open interest ranks the served set */ imMinBps: 1_000n, mmMinBps: 500n,
  /** a market is first served only once its mark is this close to its feed: a mark launched far away walks to the feed on a path the creator knows */ markGapBps: 1_000n,
  /** a slower mark needs hundreds of cranks for one real move, and we pay for them */ minMoveBps: 50n,
  maxFeedAge: 150n, maxConfBps: 200n, /** 10,000 would be no smoothing at all */ alphaMin: 5_000n, alphaMax: 7_500n, maxDevBps: 1_000n, maxMoveBps: 100n, staleMin: 316n, staleMax: 1_500n } as const;

/**
 * Which markets a service instance serves (LEAN_SERVICE_SET): `relay` (default) = Pyth markets, exactly as before user markets existed; `user` = user-token markets and nothing else.
 * Two instances, so two of everything: files, keepers, keys, RPC budget. A user market can then never delay the crank or the liquidation of a relay market.
 */
export function serviceSet(env: Readonly<Record<string, string | undefined>>): "relay" | "user" {
  const v = (env.LEAN_SERVICE_SET ?? "").trim().toLowerCase();
  if (v === "" || v === "relay") return "relay"; if (v === "user") return "user";
  throw new Error(`LEAN_SERVICE_SET must be relay | user, got "${v}"`);
}
/** the pins of a `user` instance; null in a `relay` instance, whatever the manifest says */
export function servicePins(stack: any, env: Readonly<Record<string, string | undefined>>): UserPins | null {
  if (serviceSet(env) === "relay") return null;
  const pins = userPins(stack); if (!pins) throw new Error("LEAN_SERVICE_SET=user needs userFeeds { program, set } in the stack manifest");
  return pins;
}

export interface UserPins { percolator: PublicKey; dex: PublicKey; oracleAdapter: PublicKey; pushfeed: PublicKey; set: PublicKey; /** canonical Launcher cfgs */ cfgs: PublicKey[] }
/** null = the manifest has no userFeeds: feature off. Present but malformed = throw (a typo must not silently stop serving users' markets). */
export function userPins(stack: any): UserPins | null {
  if (stack?.userFeeds === undefined || stack.userFeeds === null) return null;
  const key = (v: unknown, what: string) => { if (typeof v !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) throw new Error(`the stack manifest has no usable ${what}`); return new PublicKey(v); };
  const s = stack.singletons ?? {};
  const cfgs = [s.launcherCfg, s.launcherCfgDelay300].filter((x: unknown): x is string => typeof x === "string").map((x) => new PublicKey(x));
  if (!cfgs.length) throw new Error("the stack manifest names no launcher cfg (singletons.launcherCfg)");
  return { percolator: key(stack.programs?.percolator?.id, "programs.percolator.id"), dex: key(stack.dex, "dex"), oracleAdapter: key(stack.programs?.oracle_adapter?.id, "programs.oracle_adapter.id"),
    pushfeed: key(stack.userFeeds.program, "userFeeds.program"), set: key(stack.userFeeds.set, "userFeeds.set"), cfgs };
}

export type UserFeed = ReturnType<typeof parseFeed>;
/** null = not a PushFeed feed account */
export function parseUserFeed(b: Buffer): UserFeed | null {
  if (b.length !== FEED_SIZE || b.readUInt32LE(0) !== FEED_MAGIC || b.readUInt32LE(32) !== PF_MAGIC) return null;
  return parseFeed(b);
}

export interface UserRecord { cfg: PublicKey; market: PublicKey; adapterCfg: PublicKey; oracleClass: number; launchSlot: bigint }
export interface UserMarketInput {
  record: Pick<UserRecord, "cfg" | "market" | "adapterCfg" | "oracleClass">;
  /** the account at record.adapterCfg and its owner */
  adapter: AdapterConfig; adapterOwner: PublicKey;
  /** the Core market at record.market (the caller checked that Core owns it) */
  market: Market;
  /** the account at adapter.feed and its owner; null = not a PushFeed feed account */
  feed: UserFeed | null; feedOwner: PublicKey;
}
export type UserCheck = { ok: true } | { ok: false; reason: string };

/** `served` = the keeper serves it already: the rule about the first mark no longer applies (a real move may leave the mark behind, and that is when it needs its keeper) */
export function checkUserMarket({ record, adapter: a, adapterOwner, market: m, feed, feedOwner }: UserMarketInput, pins: UserPins, served = false): UserCheck {
  const no = (reason: string): UserCheck => ({ ok: false, reason });
  const L = USER_LIMITS;
  if (!pins.cfgs.some((c) => c.equals(record.cfg))) return no("record of a non-canonical launcher cfg");
  if (record.oracleClass !== 0) return no(`oracle class ${record.oracleClass}, not 0`);
  if (!adapterOwner.equals(pins.oracleAdapter)) return no("adapter cfg is not owned by the oracle adapter");
  if (!a.percolator.equals(pins.percolator)) return no("adapter is bound to another Core program");
  if (!a.market.equals(record.market)) return no("adapter is bound to another market");
  const [pda, bump] = deriveOracleAuth(pins.oracleAdapter, record.adapterCfg);
  if (a.pdaBump !== bump) return no("adapter pda bump is not canonical");
  if (a.feedType !== FEED_TYPE_CUSTOM) return no(`feed type ${a.feedType}, not Custom`);
  if (a.hasQuote) return no("two-leg (quote feed) adapter");
  if (a.hybridAfterHours) return no("hybrid after-hours adapter");
  if (!a.feedOwner.equals(pins.pushfeed) || !feedOwner.equals(pins.pushfeed)) return no("feed is not owned by the pinned PushFeed program");
  if (!feed) return no("feed account is not a PushFeed feed");
  if (!feed.set.equals(pins.set)) return no("feed is on another pusher set");
  if (a.maxFeedAge > L.maxFeedAge) return no(`maxFeedAge ${a.maxFeedAge} > ${L.maxFeedAge} slots`);
  if (a.maxFeedAge < L.minFeedAge) return no(`maxFeedAge ${a.maxFeedAge} < ${L.minFeedAge} slots: the feed is not posted that often`);
  if (a.maxConfBps < L.minConfBps) return no(`maxConfBps ${a.maxConfBps} < ${L.minConfBps}: normal prices would be refused`);
  if (a.maxConfBps > L.maxConfBps) return no(`maxConfBps ${a.maxConfBps} > ${L.maxConfBps}`);
  if (a.fundingBpsPerStep !== 0n) return no("adapter charges funding");
  if (a.ewmaAlphaBps < L.alphaMin || a.ewmaAlphaBps > L.alphaMax) return no(`EWMA alpha ${a.ewmaAlphaBps} outside ${L.alphaMin}..${L.alphaMax}`);
  if (a.ewmaMaxDevBps > L.maxDevBps) return no(`EWMA maxDev ${a.ewmaMaxDevBps} above ${L.maxDevBps}`);
  if (a.ewmaAlphaBps * a.ewmaMaxDevBps < m.maxMoveBps * 10_000n) return no(`alpha x maxDev ${a.ewmaAlphaBps} x ${a.ewmaMaxDevBps} is below the market's move cap`);
  if (m.maxMoveBps < L.minMoveBps || m.maxMoveBps > L.maxMoveBps) return no(`market maxMoveBps ${m.maxMoveBps} outside ${L.minMoveBps}..${L.maxMoveBps}`);
  if (m.maxStaleness < L.staleMin || m.maxStaleness > L.staleMax) return no(`market maxStaleness ${m.maxStaleness} outside ${L.staleMin}..${L.staleMax}`);
  if (m.imBps < L.imMinBps || m.mmBps < L.mmMinBps) return no(`margins ${m.imBps}/${m.mmBps} bps are below ${L.imMinBps}/${L.mmMinBps}`);
  if (!m.oracleAuth.equals(pda)) return no("market oracleAuth is not the adapter PDA");
  if (!m.dex.equals(pins.dex)) return no("market is on another dex");
  if (m.statusName !== "Active") return no(`market is ${m.statusName}`);
  // for the first admission of a market nobody is in. One with open interest is never refused for these: its traders need the cranks and the liquidations
  if (!served && m.oiLong === 0n && m.oiShort === 0n) {
    if (feed.price === 0n) return no("the feed has no price yet");
    const gap = m.markPrice > feed.price ? m.markPrice - feed.price : feed.price - m.markPrice;
    if (gap * 10_000n > feed.price * L.markGapBps) return no(`mark ${m.markPrice} is more than ${L.markGapBps} bps from the feed ${feed.price}`);
    // the smallest step of the mark must be at least one unit, or it never moves and the gap never closes
    if (m.markPrice * m.maxMoveBps < 20_000n) return no(`mark ${m.markPrice} is too small to move by ${m.maxMoveBps} bps`);
  }
  return { ok: true };
}

// ---------------------------------------------------------------- adapter.json
export interface UserEntry { name: string; cfg: string; market: string; feed: string }
export const userEntry = (market: PublicKey, cfg: PublicKey, feed: PublicKey): UserEntry => ({ name: `user-${market.toBase58()}`, cfg: cfg.toBase58(), market: market.toBase58(), feed: feed.toBase58() });
export const userFile = (pins: UserPins, markets: readonly UserEntry[]) => ({ program: pins.oracleAdapter.toBase58(), pushfeed: pins.pushfeed.toBase58(), set: pins.set.toBase58(), markets });

export type UserCandidate =
  | { state: "ok"; record: UserRecord; entry: UserEntry; market: Market }
  /** some account is not there (launch transaction 2 of 2 not landed, a lagging node, or closed): ask again. `shown` = the node does show the adapter, so it is not behind the launch */
  | { state: "wait"; record: UserRecord; shown: boolean }
  | { state: "refused"; record: UserRecord; reason: string };

/** `served`: markets the keeper serves now. Read [adapter, market] of every record, then the feeds the adapters name, and apply checkUserMarket */
export async function readUserCandidates(read: (keys: PublicKey[]) => Promise<(AccountInfo<Buffer> | null)[]>, records: readonly UserRecord[], pins: UserPins, served: ReadonlySet<string> = new Set()): Promise<UserCandidate[]> {
  const many = async (keys: PublicKey[]) => { const o: (AccountInfo<Buffer> | null)[] = []; for (let i = 0; i < keys.length; i += 100) o.push(...(await read(keys.slice(i, i + 100)))); return o; };
  const first = await many(records.flatMap((r) => [r.adapterCfg, r.market]));
  const parsed = records.map((record, i): UserCandidate | { record: UserRecord; a: AdapterConfig; aOwner: PublicKey; m: Market } => {
    const ai = first[2 * i], mi = first[2 * i + 1];
    if (!ai || !mi) return { state: "wait", record, shown: !!ai };
    if (!ai.owner.equals(pins.oracleAdapter)) return { state: "refused", record, reason: "adapter cfg is not owned by the oracle adapter" };
    if (!mi.owner.equals(pins.percolator)) return { state: "refused", record, reason: "market is not owned by Core" };
    let a: AdapterConfig; try { a = parseAdapterConfig(Buffer.from(ai.data)); } catch { return { state: "wait", record, shown: false }; } // allocated, not initialised yet
    try { return { record, a, aOwner: ai.owner, m: parseMarket(Buffer.from(mi.data)) }; } catch { return { state: "refused", record, reason: "market does not parse" }; }
  });
  const todo = parsed.flatMap((p) => ("state" in p ? [] : [p]));
  const feeds = await many(todo.map((p) => p.a.feed));
  const feedOf = new Map(todo.map((p, i) => [p, feeds[i]] as const));
  return parsed.map((p): UserCandidate => {
    if ("state" in p) return p;
    const f = feedOf.get(p);
    if (!f) return { state: "wait", record: p.record, shown: true };
    const c = checkUserMarket({ record: p.record, adapter: p.a, adapterOwner: p.aOwner, market: p.m, feed: parseUserFeed(Buffer.from(f.data)), feedOwner: f.owner }, pins, served.has(p.record.market.toBase58()));
    return c.ok ? { state: "ok", record: p.record, entry: userEntry(p.record.market, p.record.adapterCfg, p.a.feed), market: p.m } : { state: "refused", record: p.record, reason: c.reason };
  });
}

/** a served market whose accounts were not shown keeps its place this long (a lagging node); after that it is taken as closed */
export const HOLD_MISSING_MS = 10 * 60_000;
/**
 * The served user markets: `ranked` (best first; the first `withOi` of them have open interest), and the served ones whose accounts this pass did not see. Those may hold funds,
 * so they go before every empty market, but never before one with open interest, and only for HOLD_MISSING_MS since they were first missed: a market anybody can close must not
 * keep a place for ever. When the node showed no account of any user market it is at fault, and the clock does not run.
 */
export function selectUserMarkets(o: { ranked: readonly UserEntry[]; withOi: number; missing: readonly UserEntry[]; seen: number; since: Readonly<Record<string, number>>; nowMs: number; max: number }):
  { markets: UserEntry[]; held: UserEntry[]; closed: UserEntry[]; since: Record<string, number> } {
  const since: Record<string, number> = {}, held: UserEntry[] = [], closed: UserEntry[] = [], blind = o.seen === 0;
  for (const e of o.missing) {
    const at = blind ? o.nowMs : o.since[e.market] ?? o.nowMs;
    if (o.nowMs - at >= HOLD_MISSING_MS) { closed.push(e); since[e.market] = at; continue; }
    since[e.market] = at; held.push(e);
  }
  const names = new Set(held.map((e) => e.market)), rows = o.ranked.filter((e) => !names.has(e.market));
  const markets = [...rows.slice(0, o.withOi), ...held, ...rows.slice(o.withOi)].slice(0, Math.max(0, o.max));
  return { markets: markets.sort((a, b) => (a.market < b.market ? -1 : a.market > b.market ? 1 : 0)), held, closed, since };
}

/**
 * Order among user markets without open interest when the cap cuts: markets with trading enabled (a RiskCfg exists: the creator paid for the setup) first, then the newest market
 * of every feed, then the second newest of every feed, and so on. So a stranger who launches 200 empty markets on one token cannot take the places of other tokens' markets.
 */
export function emptyRankOf(rows: readonly { market: string; feed: string; launchSlot: bigint }[], enabled: ReadonlySet<string>): Map<string, number> {
  const seen = new Map<string, number>(), out = new Map<string, number>();
  for (const r of [...rows].sort((a, b) => (a.launchSlot !== b.launchSlot ? (a.launchSlot > b.launchSlot ? -1 : 1) : a.market < b.market ? -1 : 1))) {
    if (enabled.has(r.market)) { out.set(r.market, 1); continue; }
    const n = seen.get(r.feed) ?? 0;
    seen.set(r.feed, n + 1); out.set(r.market, -n);
  }
  return out;
}
