/**
 * Devnet Pyth pusher: keeps the shard-0 push-oracle price-feed accounts that devnet FeedRelay markets read as fresh as
 * Hermes is. Pyth's own devnet pusher posts every 65-110 s with a publish time already 55-83 s old, so against the
 * relay's canonical 60 s maxSourceAge a crank fits in a ~4 s window per post. Posting every ~20 s from Hermes keeps the
 * account younger than ~25 s all the time, with the relay limit unchanged (same as mainnet, where Pyth updates sub-second).
 *
 * Mechanics (same programs as mainnet, no new code on chain): Hermes latest -> Wormhole encoded VAA (create + init + write
 * + verify) -> pyth push oracle update_price_feed for each feed -> close the scratch account (rent comes back). Anyone may
 * do this; the only cost is the transaction fee (5,000 lamports per signature) in devnet SOL.
 * Safety: devnet only (genesis asserted by the entry point); the target accounts must be the manifest's own feed accounts.
 */
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import {
  classifyPythScratch, derivePythPriceFeedAccount, encodedVaaAddress, fetchHermesLatest, maskPythSecrets, parsePriceUpdateV2, planPythPost,
} from "./vendor/percolator-cli/lean/pyth.js";

export interface PusherFeed { name: string; feedId: string; pda: string }
export interface PusherMemory { badSince: Map<string, number>; lastErr: Map<string, string>; strikes?: Map<string, number> }
export interface PusherOpts {
  conn: Connection; payer: Keypair; feeds: PusherFeed[]; shardId?: number; hermesUrl?: string; hermesKey?: string;
  /** test seam: replaces fetchHermesLatest */
  hermesFetch?: typeof fetchHermesLatest;
  /** a feed that failed with a 4xx is not asked for again in the batch for this long (it is re-probed after) */
  badFeedRetryMs?: number;
  /** bad-feed memory; pass the same object to a rebuilt pusher (RPC failover) to keep it */
  memory?: PusherMemory;
  log?: (l: string) => void; sleep?: (ms: number) => Promise<void>; now?: () => number; confirmTimeoutMs?: number;
  /** the shared dry-run switch is on (src/dry-run-switch.ts): every post is planned and logged, nothing is signed or sent */
  dry?: boolean;
}
export interface PushResult { posted: string[]; skipped: string[]; ageSec: Record<string, number>; txs: number; feedErrors: Record<string, string> }

export const MAX_TX_BYTES = 1180;
/** Pure: split `ixs` in order into transactions that each fit one packet (the compute-budget instruction is added to every one). */
export function groupInstructions(ixs: TransactionInstruction[], payer: PublicKey, units: number, maxBytes = MAX_TX_BYTES): TransactionInstruction[][] {
  const cu = ComputeBudgetProgram.setComputeUnitLimit({ units });
  const size = (list: TransactionInstruction[]) => {
    const t = new Transaction({ feePayer: payer, recentBlockhash: "11111111111111111111111111111111" }).add(cu, ...list);
    const msg = t.compileMessage(); // not serialize(): that throws once the transaction passes 1232 bytes, and the packer must see the size to decide where to cut
    return msg.serialize().length + 1 + 64 * msg.header.numRequiredSignatures;
  };
  const out: TransactionInstruction[][] = []; let cur: TransactionInstruction[] = [];
  for (const ix of ixs) {
    if (cur.length && size([...cur, ix]) > maxBytes) { out.push(cur); cur = []; }
    cur.push(ix);
    if (size(cur) > maxBytes) throw new Error("pyth pusher: one instruction does not fit a transaction");
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Pure: the feeds whose on-chain publish time is older than Hermes' (an update for the others would be refused). */
export function feedsNeedingUpdate(feeds: PusherFeed[], hermesPublish: Record<string, bigint>, chainPublish: Record<string, bigint | null>): PusherFeed[] {
  return feeds.filter((f) => { const c = chainPublish[f.name]; const h = hermesPublish[f.name]; return h !== undefined && (c === null || c === undefined || h > c); });
}

export class PythPusher {
  private readonly shard: number;
  constructor(private readonly o: PusherOpts) {
    this.shard = o.shardId ?? 0;
    this.badSince = o.memory?.badSince ?? new Map(); this.lastErr = o.memory?.lastErr ?? new Map(); this.strikes = o.memory?.strikes ?? new Map();
    for (const f of o.feeds) {
      const want = derivePythPriceFeedAccount(this.shard, f.feedId).toBase58();
      if (want !== f.pda) throw new Error(`pyth pusher: feed ${f.name} account ${f.pda} is not the shard-${this.shard} push-oracle account ${want}`);
    }
  }
  private log(l: string) { (this.o.log ?? (() => {}))(maskPythSecrets(l)); }

  async chainPublishTimes(): Promise<Record<string, bigint | null>> {
    const infos = await this.o.conn.getMultipleAccountsInfo(this.o.feeds.map((f) => new PublicKey(f.pda)), "confirmed");
    const out: Record<string, bigint | null> = {};
    this.o.feeds.forEach((f, i) => { const d = infos[i]?.data; try { out[f.name] = d ? parsePriceUpdateV2(Buffer.from(d)).publishTime : null; } catch { out[f.name] = null; } });
    return out;
  }

  private strikes: Map<string, number>;
  private badSince: Map<string, number>;
  private lastErr: Map<string, string>;
  private hermesOpts() { return { ...(this.o.hermesUrl ? { url: this.o.hermesUrl } : {}), ...(this.o.hermesKey ? { apiKey: this.o.hermesKey } : {}), timeoutMs: 5_000 }; }

  /**
   * Hermes answers a whole batched request with 403 "Not entitled" when ONE feed is not entitled. So: ask for the feeds
   * not known bad in one request (1 request, 1 VAA, the normal case). If that fails with a per-feed error (HTTP 400/401/403/404
   * or a feed missing from a 200), probe each feed alone in parallel, then re-fetch the good ones as one batch. A feed that
   * failed per-feed is left out of the batch for badFeedRetryMs (default 5 min), then asked for again with the batch (it is
   * cleared when the batch succeeds, probed again when it fails). Anything else (429, 5xx, timeout, network) is "Hermes
   * unavailable this cycle": no feed is blamed, the cycle throws on a batch failure and retries next cycle; a probe that
   * hits it only drops that feed from this cycle. A feed is struck only when another feed was served in the same cycle and parked on its second strike in a row (a served batch clears the strike); if every probe fails, nobody is struck and the cycle throws (next cycle asks again).
   */
  private async fetchFeeds(nowMs: number): Promise<{ hermes: Awaited<ReturnType<typeof fetchHermesLatest>>; feedErrors: Record<string, string>; live: PusherFeed[] }> {
    const fetchH = this.o.hermesFetch ?? fetchHermesLatest, retry = this.o.badFeedRetryMs ?? 300_000, o = this.hermesOpts();
    const feedErrors: Record<string, string> = {};
    const perFeed = (e: unknown) => /HTTP (400|401|403|404)\b|missing feed/.test(String((e as Error)?.message ?? e));
    const short = (e: unknown) => maskPythSecrets(String((e as Error)?.message ?? e)).replace(/^hermes:\s*/, "").slice(0, 120);
    const markBad = (f: PusherFeed, m: string) => { feedErrors[f.name] = m; this.badSince.set(f.name, nowMs); this.lastErr.set(f.name, m); this.log(`pyth pusher: feed ${f.name} failed alone: ${m}`); };
    const live = this.o.feeds.filter((f) => { const t = this.badSince.get(f.name); return t === undefined || nowMs - t >= retry; });
    for (const f of this.o.feeds) if (!live.includes(f)) feedErrors[f.name] = this.lastErr.get(f.name) ?? "failed earlier";
    if (!live.length) throw new Error(`pyth pusher: every feed failed: ${JSON.stringify(feedErrors)}`);
    const tryBatch = async (fs: PusherFeed[]) => fetchH(fs.map((f) => f.feedId), o);
    try {
      const hermes = await tryBatch(live);
      for (const f of live) { this.badSince.delete(f.name); this.lastErr.delete(f.name); this.strikes.delete(f.name); }
      return { hermes, feedErrors, live };
    } catch (e) {
      if (!perFeed(e)) throw e; // 429 / 5xx / timeout / network: Hermes unavailable this cycle, nobody is blamed
      this.log(`pyth pusher: batched request failed (${short(e)}); probing feeds one by one`);
      const rs = await Promise.all(live.map(async (f): Promise<{ r: "ok" | "bad" | "unknown"; m: string }> => {
        try { await fetchH([f.feedId], o); return { r: "ok", m: "" }; } catch (pe) { return { r: perFeed(pe) ? "bad" : "unknown", m: short(pe) }; }
      }));
      const ok = live.filter((_, i) => rs[i]!.r === "ok");
      // A feed is blamed only if some OTHER feed was served in the same cycle (a bad key / outage answers 401/403/404 for everything), and it is
      // PARKED only on its second strike in a row (a transient mixed 4xx costs a healthy feed this one cycle: the next cycle asks for it again with the batch,
      // and a served batch clears its strike). Until then a struck feed is just left out of this cycle.
      live.forEach((f, i) => {
        const x = rs[i]!;
        if (x.r === "ok") { this.badSince.delete(f.name); this.lastErr.delete(f.name); this.strikes.delete(f.name); }
        else if (x.r === "bad" && ok.length) {
          const n = (this.strikes.get(f.name) ?? 0) + 1; this.strikes.set(f.name, n);
          if (n >= 2) markBad(f, x.m); else feedErrors[f.name] = `suspect (1st strike): ${x.m}`;
        } else feedErrors[f.name] = x.r === "bad" ? x.m : `unavailable this cycle: ${x.m}`;
      });
      if (!ok.length) {
        if (rs.some((x) => x.r === "unknown")) throw new Error(`pyth pusher: hermes unavailable, no feed usable this cycle: ${JSON.stringify(feedErrors)}`);
        throw new Error(`pyth pusher: every feed failed: ${JSON.stringify(feedErrors)}`);
      }
      return { hermes: await tryBatch(ok), feedErrors, live: ok };
    }
  }

  async pushOnce(): Promise<PushResult> {
    const { conn, payer } = this.o, now = this.o.now ?? Date.now;
    const { hermes, feedErrors, live } = await this.fetchFeeds(now());
    const hp: Record<string, bigint> = {};
    for (const f of live) { const u = hermes.update.updates.find((x) => x.feedId.toString("hex") === f.feedId.replace(/^0x/, "").toLowerCase()); if (u) hp[f.name] = u.publishTime; }
    const chain = await this.chainPublishTimes();
    const need = feedsNeedingUpdate(live, hp, chain);
    const skipped = live.filter((f) => !need.includes(f)).map((f) => f.name);
    const ageSec: Record<string, number> = {};
    for (const f of live) ageSec[f.name] = Math.round(now() / 1000 - Number(need.includes(f) ? hp[f.name] : (chain[f.name] ?? 0n)));
    // a failing feed keeps its on-chain age (if known) so staleness monitors still see it
    for (const f of this.o.feeds) if (!live.includes(f) && chain[f.name] != null) ageSec[f.name] = Math.round(now() / 1000 - Number(chain[f.name]));
    if (!need.length) return { posted: [], skipped, ageSec, txs: 0, feedErrors };

    const scratch = await encodedVaaAddress(payer.publicKey);
    const info = await conn.getAccountInfo(scratch, "confirmed");
    const rentLamports = await conn.getMinimumBalanceForRentExemption(46 + hermes.update.vaa.length);
    const plan = await planPythPost({ payer: payer.publicKey, update: hermes.update, feeds: need.map((f) => f.feedId), shardId: this.shard, scratchState: classifyPythScratch(info), rentLamports });
    const units = Math.min(1_400_000, plan.computeUnits + 40_000);
    // `open` and `close` stay with their neighbours; every group is sent and confirmed in order
    const groups = groupInstructions([...plan.open, ...plan.verifyAndUpdate, plan.close], payer.publicKey, units);
    for (const g of groups) await this.send([ComputeBudgetProgram.setComputeUnitLimit({ units }), ...g]);
    return { posted: need.map((f) => f.name), skipped, ageSec, txs: groups.length, feedErrors };
  }

  private async send(ixs: TransactionInstruction[]): Promise<string> {
    if (this.o.dry) { this.o.log?.(`DRY would send a ${ixs.length}-instruction pyth transaction (dry-run switch on: nothing is signed or sent)`); return "dry-run"; }
    const { conn, payer } = this.o, sleep = this.o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    const bh = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    // skipPreflight: the node that preflights tx N+1 can still be behind tx N (the leader is not)
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
    const deadline = Date.now() + (this.o.confirmTimeoutMs ?? 30_000);
    for (;;) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error(`pyth pusher: transaction ${sig.slice(0, 12)}… failed: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
      if (Date.now() > deadline) throw new Error(`pyth pusher: transaction ${sig.slice(0, 12)}… not confirmed in time`);
      await sleep(400);
    }
  }
}
