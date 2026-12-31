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
export interface PusherOpts {
  conn: Connection; payer: Keypair; feeds: PusherFeed[]; shardId?: number; hermesUrl?: string; hermesKey?: string;
  /** test seam: replaces fetchHermesLatest */
  hermesFetch?: typeof fetchHermesLatest;
  /** a feed that failed with a 4xx is not asked for again in the batch for this long (it is re-probed after) */
  log?: (l: string) => void; sleep?: (ms: number) => Promise<void>; now?: () => number; confirmTimeoutMs?: number; rpcTimeoutMs?: number;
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
  private readonly rpcMs: number;
  constructor(private readonly o: PusherOpts) {
    this.shard = o.shardId ?? 0;
    this.rpcMs = o.rpcTimeoutMs ?? 10_000;
    if (o.hermesUrl) {
      let u: URL;
      try { u = new URL(o.hermesUrl); } catch { throw new Error("pyth pusher: hermesUrl is not a URL (value withheld)"); }
      // fetch refuses such an address and quotes it whole in its error, which goes to the log and the health file
      if (u.username || u.password) throw new Error("pyth pusher: hermesUrl must not carry user:password@ (value withheld)");
      const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
      if (o.hermesKey && u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error("pyth pusher: hermesUrl must be https when a Hermes key is set (http only for 127.0.0.1 / localhost)");
    }
    for (const f of o.feeds) {
      const want = derivePythPriceFeedAccount(this.shard, f.feedId).toBase58();
      if (want !== f.pda) throw new Error(`pyth pusher: feed ${f.name} account ${f.pda} is not the shard-${this.shard} push-oracle account ${want}`);
    }
  }
  private log(l: string) { (this.o.log ?? (() => {}))(maskPythSecrets(l)); }

  private withTimeout<T>(op: () => Promise<T>, ms: number, msg: string): Promise<T> {
    const p = Promise.resolve().then(op);
    p.catch(() => {}); // a late rejection from an abandoned RPC call must not surface as unhandled
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p,
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(msg)), Math.max(0, ms)); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  }

  async chainPublishTimes(): Promise<Record<string, bigint | null>> {
    const infos = await this.withTimeout(
      () => this.o.conn.getMultipleAccountsInfo(this.o.feeds.map((f) => new PublicKey(f.pda)), "confirmed"),
      this.rpcMs,
      "pyth pusher: getMultipleAccountsInfo timed out",
    );
    const out: Record<string, bigint | null> = {};
    this.o.feeds.forEach((f, i) => { const d = infos[i]?.data; try { out[f.name] = d ? parsePriceUpdateV2(Buffer.from(d)).publishTime : null; } catch { out[f.name] = null; } });
    return out;
  }

  private hermesOpts() { return { ...(this.o.hermesUrl ? { url: this.o.hermesUrl } : {}), ...(this.o.hermesKey ? { apiKey: this.o.hermesKey } : {}), timeoutMs: 5_000 }; }

  /**
   * Hermes answers a whole batched request with 403 "Not entitled" when ONE feed is not entitled. No memory crosses cycles: every cycle asks for all
   * feeds in one request (1 request, 1 VAA, the normal case). If that fails with a per-feed-shaped error (HTTP 400/401/403/404, or a feed missing from a
   * 200), probe each feed alone in parallel; feeds whose OWN probe was per-feed-shaped this cycle are left out, and one batch of the rest is fetched and posted
   * (a feed whose probe was only rate limited / timed out stays in: the batch decides). Anything else (429, 5xx, timeout, network) on the first batch is "Hermes
   * unavailable this cycle": nobody is blamed and the cycle throws. If every feed's probe is per-feed-shaped (bad key, Hermes-wide 404) the cycle throws too.
   * The next cycle starts clean, so a transient error costs a healthy feed about one cycle. A feed that is never entitled costs 1+N+1 requests per cycle:
   * take it out of PUSH_FEEDS.
   */
  private async fetchFeeds(): Promise<{ hermes: Awaited<ReturnType<typeof fetchHermesLatest>>; feedErrors: Record<string, string>; live: PusherFeed[] }> {
    const fetchH = this.o.hermesFetch ?? fetchHermesLatest, o = this.hermesOpts();
    const feedErrors: Record<string, string> = {};
    const perFeed = (e: unknown) => /HTTP (400|401|403|404)\b|missing feed/.test(String((e as Error)?.message ?? e));
    const short = (e: unknown) => maskPythSecrets(String((e as Error)?.message ?? e)).replace(/^hermes:\s*/, "").slice(0, 120);
    const live = this.o.feeds;
    const tryBatch = async (fs: PusherFeed[]) => fetchH(fs.map((f) => f.feedId), o);
    try {
      return { hermes: await tryBatch(live), feedErrors, live };
    } catch (e) {
      if (!perFeed(e)) throw e; // 429 / 5xx / timeout / network: Hermes unavailable this cycle, nobody is blamed
      this.log(`pyth pusher: batched request failed (${short(e)}); probing feeds one by one`);
      const rs = await Promise.all(live.map(async (f): Promise<{ r: "ok" | "bad" | "unknown"; m: string }> => {
        try { await fetchH([f.feedId], o); return { r: "ok", m: "" }; } catch (pe) { return { r: perFeed(pe) ? "bad" : "unknown", m: short(pe) }; }
      }));
      const keep = live.filter((_, i) => rs[i]!.r !== "bad");
      live.forEach((f, i) => { const x = rs[i]!; if (x.r === "bad") { feedErrors[f.name] = x.m; this.log(`pyth pusher: feed ${f.name} failed alone: ${x.m}`); } });
      if (!keep.length) throw new Error(`pyth pusher: every feed failed: ${JSON.stringify(feedErrors)}`);
      for (const f of keep) if (!rs[live.indexOf(f)]!.r.startsWith("ok")) feedErrors[f.name] = `unavailable this cycle: ${rs[live.indexOf(f)]!.m}`;
      const hermes = await tryBatch(keep);
      for (const f of keep) delete feedErrors[f.name]; // the batch served them
      return { hermes, feedErrors, live: keep };
    }
  }

  async pushOnce(): Promise<PushResult> {
    const { conn, payer } = this.o, now = this.o.now ?? Date.now;
    const { hermes, feedErrors, live } = await this.fetchFeeds();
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
    const info = await this.withTimeout(() => conn.getAccountInfo(scratch, "confirmed"), this.rpcMs, "pyth pusher: getAccountInfo timed out");
    const rentLamports = await this.withTimeout(() => conn.getMinimumBalanceForRentExemption(46 + hermes.update.vaa.length), this.rpcMs, "pyth pusher: getMinimumBalanceForRentExemption timed out");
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
    const bh = await this.withTimeout(() => conn.getLatestBlockhash("confirmed"), this.rpcMs, "pyth pusher: getLatestBlockhash timed out");
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    // skipPreflight: the node that preflights tx N+1 can still be behind tx N (the leader is not)
    const sig = await this.withTimeout(() => conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }), this.rpcMs, "pyth pusher: sendRawTransaction timed out");
    const deadline = Date.now() + (this.o.confirmTimeoutMs ?? 30_000);
    const timeoutMsg = `pyth pusher: transaction ${sig.slice(0, 12)}… not confirmed in time`;
    for (;;) {
      const left = deadline - Date.now();
      if (left < 0) throw new Error(timeoutMsg);
      const poll = Promise.resolve().then(() => conn.getSignatureStatuses([sig]));
      poll.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const st = (await Promise.race([
        poll,
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(timeoutMsg)), left); }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer); })).value[0];
      if (st?.err) throw new Error(`pyth pusher: transaction ${sig.slice(0, 12)}… failed: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
      const wait = deadline - Date.now();
      if (wait <= 0) throw new Error(timeoutMsg);
      await sleep(Math.min(400, wait));
    }
  }
}
