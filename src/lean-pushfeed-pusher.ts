/**
 * lean-pushfeed-pusher.ts — devnet PushFeed pusher (see src/lean/pushfeed/README.md). Dry-run unless `--live`; `--once` runs one tick and exits.
 * Devnet only: every RPC endpoint must report the expected devnet genesis (mainnet is refused). The key file is never printed.
 */
import { Connection, PublicKey, Transaction, type Commitment, type TransactionInstruction } from "@solana/web3.js";
import { loadKeypairFile } from "./lean/mainnet-guard.ts";
import { parseConfig, readHermesKey, secretsOf } from "./lean/pushfeed/config.ts";
import { EndpointRing } from "./lean/pushfeed/endpoints.ts";
import { ensureLut, lutKeeper } from "./lean/pushfeed/lut.ts";
import { makeMasker, pfp } from "./lean/pushfeed/log.ts";
import { loadPolicyDir } from "./lean/pushfeed/policy.ts";
import { lastPublished, type HistoryConn } from "./lean/pushfeed/last-price.ts";
import { PushFeedPusher, LAMPORTS_PER_SOL } from "./lean/pushfeed/pusher.ts";
import { mergePolicies, UserFeeds, type FeedConn } from "./lean/pushfeed/user-feeds.ts";
import { SourceHub } from "./lean/pushfeed/sources/index.ts";
import { budgetedPoolReader, holdMsFor } from "./lean/pushfeed/sources/pool.ts";
import { SourceCache } from "./lean/pushfeed/sources/cache.ts";
import { makeConnectionFactory, retryTransient } from "./lean/pushfeed/rpcfetch.ts";

const { mask, addSecret } = makeMasker();
const log = (l: string) => console.log(`${new Date().toISOString()} ${mask(l)}`);

async function main() {
  const env = process.env;
  const hermesKey = readHermesKey(env);
  const cfg = parseConfig(env, process.argv.slice(2), hermesKey);
  secretsOf(cfg).forEach(addSecret);
  const payer = loadKeypairFile(cfg.keypairFile, { cluster: "devnet", what: "PFP_KEYPAIR", warn: log });
  const programId = new PublicKey(cfg.programId), set = new PublicKey(cfg.set);
  const files = loadPolicyDir(cfg.policyDir, { allowEmpty: !!cfg.userFeeds });

  // fail closed: every endpoint reports the devnet genesis, before anything is read for real or sent
  const mk = makeConnectionFactory({ share: cfg.rpcShare, log });
  const ring = new EndpointRing(cfg.rpcUrls, cfg.genesis, (u) => mk(u).getGenesisHash(), mk, log);
  await ring.verifyAll();

  const needPool = !!cfg.userFeeds || files.some((l) => l.policy.sources.some((s) => s.kind === "pool"));
  if (needPool && !cfg.poolRpcUrl) throw new Error("a policy has a pool source: PFP_POOL_RPC_URL (a read-only RPC for the pool accounts' cluster) is required");
  // the pool reader only ever calls getMultipleAccountsInfo: it cannot send
  const pool = cfg.poolRpcUrl ? budgetedPoolReader(makeConnectionFactory({ share: cfg.rpcShare, log })(cfg.poolRpcUrl), cfg.rpcShare, undefined, holdMsFor(cfg)) : undefined;
  const hub = new SourceHub({ fetchFn: fetch, nowMs: Date.now, timeoutMs: 4_000, hermes: cfg.hermes, jupiter: cfg.jupiter, coingecko: cfg.coingecko, ...(pool ? { pool } : {}), allowFixed: cfg.allowFixed }, undefined, undefined, cfg.sourceCacheDir ? new SourceCache(cfg.sourceCacheDir, log) : undefined);

  // user feeds: the reads go to whichever endpoint the ring is on now. The first poll runs before start, so a restart serves at once what the state file holds
  const at = () => ring.current() as unknown as Connection;
  const feedConn: FeedConn = {
    getSignaturesForAddress: (a, o, c) => at().getSignaturesForAddress(a, o, c),
    getTransaction: (s, o) => at().getTransaction(s, { commitment: o.commitment, maxSupportedTransactionVersion: 0 }),
    getMultipleAccountsInfo: (k, c) => at().getMultipleAccountsInfo(k, c),
    getProgramAccounts: async (p, o) => (await at().getProgramAccounts(p, o)) as never,
  };
  const userFeeds = cfg.userFeeds ? new UserFeeds({
    conn: feedConn, programId, set, adapterProgram: new PublicKey(cfg.userFeeds.adapterProgram), coreProgram: new PublicKey(cfg.userFeeds.coreProgram), ...(cfg.userFeeds.relayProgram ? { relayProgram: new PublicKey(cfg.userFeeds.relayProgram) } : {}),
    stateFile: cfg.userFeeds.stateFile ?? `pfp-user-feeds-${payer.publicKey.toBase58().slice(0, 8)}.json`, log,
  }) : undefined;
  await userFeeds?.poll();
  const policies = userFeeds ? mergePolicies(files, userFeeds.active()) : files;

  const pusher = new PushFeedPusher({
    conn: ring, programId, set, payer, policies, hub, live: cfg.live, log, tickMs: cfg.tickMs, ...(cfg.tickPhaseMs !== undefined ? { tickPhaseMs: cfg.tickPhaseMs } : {}), landWaitMs: cfg.landWaitMs,
    lowBalanceLamports: Math.round(cfg.lowBalanceSol * LAMPORTS_PER_SOL),
    history: (feed, slot, count) => lastPublished(at() as unknown as HistoryConn, programId, feed, slot, count),
    ...(cfg.healthFile ? { healthFile: cfg.healthFile } : {}), ...(cfg.archiveDir ? { archiveDir: cfg.archiveDir } : {}),
  });
  await retryTransient("init", () => pusher.init(), { log }); // refuses to start when this key is not a live key of the set

  const send = async (ixs: TransactionInstruction[]) => {
    const conn = at();
    const bh = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }); // the node that simulates may lag the one that leads
    // poll over HTTP (confirmTransaction opens a websocket, which the free RPC rate-limits)
    for (let i = 0; ; i++) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error(`lookup table transaction failed: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
      if (i >= 40) throw new Error("lookup table transaction not confirmed in time");
      await new Promise((r) => setTimeout(r, 1_000));
    }
  };
  const lutOpts = {
    conn: { getSlot: (c?: Commitment) => at().getSlot(c), getAddressLookupTable: (a: PublicKey, o?: { commitment?: Commitment }) => at().getAddressLookupTable(a, o) },
    payer, file: cfg.lutFile ?? `pfp-lut-${payer.publicKey.toBase58().slice(0, 8)}.json`, live: cfg.live, log, send,
  };
  const wanted = (ps: typeof policies) => [set, ...ps.map((l) => new PublicKey(l.policy.feed))];
  const lut = await ensureLut({ ...lutOpts, want: wanted(policies) });
  pusher.setLut(lut);

  let stopping = false;
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { if (stopping) process.exit(1); stopping = true; log(pfp("STOP", { signal: s })); pusher.stop(); });
  if (cfg.once) { const r = await pusher.tick(); log(pfp("TICK", { once: true, sent: r.sent, batches: r.batches.length, skipped: Object.entries(r.skipped).map(([m, w]) => `${m}=${w}`).join(","), notDue: r.notDue.join(",") })); return; }
  if (userFeeds) {
    const table = lutKeeper(lutOpts, lut, (l) => pusher.setLut(l));
    // its own loop: a slow log walk or a table extension never delays a tick
    void (async () => {
      while (!stopping) {
        await new Promise((r) => setTimeout(r, cfg.userFeeds!.everyMs).unref());
        try {
          await userFeeds.poll();
          const next = mergePolicies(files, userFeeds.active());
          pusher.setPolicies(next);
          void table.want(wanted(next));
        } catch (e) { log(pfp("FAIL", { stage: "userfeeds", err: String((e as Error)?.message ?? e).slice(0, 200) })); }
      }
    })();
  }
  await pusher.run();
}
process.on("unhandledRejection", (e) => log(pfp("FAIL", { stage: "unhandled", err: String((e as Error)?.message ?? e).slice(0, 200) })));
main().catch((e) => { console.error(mask((e as Error)?.stack ?? e)); process.exit(1); });
