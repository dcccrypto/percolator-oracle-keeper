/**
 * scripts/bench-push-land-local.ts — push-to-land latency + CU of the keeper's REAL push path on a LOCAL validator.
 *
 * Complements scripts/bench-push-cycle.ts (cycle -> send, read-only against devnet/mainnet). This one sends real
 * PushAuthMark txs, but ONLY to a local solana-test-validator: the RPC must be http://127.0.0.1 or http://localhost
 * (hard refusal otherwise, checked before anything is loaded). It drives `pushAuthMarkBatch` (generation read, preflight
 * simulate, send — exactly what the live loop calls) and then times, per push:
 *   - batch:      pushAuthMarkBatch call (generation read + preflight simulate + sendRawTransaction)
 *   - processed:  sendRawTransaction returned -> getSignatureStatuses says processed   (polled every BENCH_POLL_MS)
 *   - confirmed:  ... -> confirmed
 *   - slots:      landing slot - the slot stamped on the push
 *   - CU:         meta.computeUnitsConsumed of the landed tx, and the preflight units the keeper recorded (push-latency.ts)
 *
 * Setup (see out/dev-keeper.md, "Latency/CU"): a market account cloned read-only from devnet with its asset-0
 * oracle_authority patched to a throwaway LOCAL keypair, loaded with `--account`, and the built wrapper .so loaded at its
 * program id with `--bpf-program`, `--warp-slot` past the market's slot. Nothing here touches devnet or mainnet.
 *
 * Usage:
 *   BENCH_RPC=http://127.0.0.1:8899 BENCH_MARKET=<addr> BENCH_AUTHORITY_KEYPAIR=/path/local.json \
 *   BENCH_PUSHES=40 BENCH_INTERVAL_MS=1500 BENCH_OUT=/path/out.json node --import tsx/esm scripts/bench-push-land-local.ts
 */
import fs from "node:fs";

const RPC = process.env.BENCH_RPC ?? "http://127.0.0.1:8899";
{
  const u = new URL(RPC);
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) {
    console.error(`[bench] refusing: BENCH_RPC must be a local validator (http://127.0.0.1:<port>), got host ${u.hostname}`);
    process.exit(2);
  }
}
/** One market, or several comma-separated (pushed as ONE batch per cycle, like the live loop). */
const MARKETS = (process.env.BENCH_MARKET ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const MARKET = MARKETS.join(",");
const KP = process.env.BENCH_AUTHORITY_KEYPAIR ?? "";
const N = Number(process.env.BENCH_PUSHES ?? 40);
const INTERVAL_MS = Number(process.env.BENCH_INTERVAL_MS ?? 1500);
const POLL_MS = Number(process.env.BENCH_POLL_MS ?? 10);
const OUT = process.env.BENCH_OUT ?? "";
/** Price per market (e6 USD per token), comma-separated in BENCH_MARKET order; the last value repeats. Use realistic
 *  prices: a lot_exp market refuses a per-lot mark out of range (the keeper's own guard). */
const PRICES_E6 = (process.env.BENCH_PRICE_E6 ?? "135000000").split(",").map((x) => BigInt(x.trim()));
const priceFor = (k: number): bigint => PRICES_E6[Math.min(k, PRICES_E6.length - 1)];
if (!MARKET || !KP) {
  console.error("[bench] set BENCH_MARKET and BENCH_AUTHORITY_KEYPAIR");
  process.exit(2);
}

// The keeper's program-id table: the same override the fresh launcher uses (local validator hosts the same id).
for (const k of ["SUPABASE_URL", "REGISTER_SOURCE_URL", "TICK_INGEST_URL", "TICK_INGEST_KEY", "KEEPER_ALERT_WEBHOOK_URL", "KEEPER_ALERT_TELEGRAM_BOT_TOKEN", "KEEPER_PAGE_HOOK"]) delete process.env[k];
Object.assign(process.env, {
  WRAPPER_PROGRAM_ID: process.env.BENCH_WRAPPER_PROGRAM_ID ?? "5NGgnU2j315Ci2tso8VJDEthaVExuiKG3tn4xnur28xe",
  STAKE_PROGRAM_ID: "A6DVNubvzMMETQinK6bipekkaTTrkUu2RMw2kBoJrdkE",
  KEEPER_NFT_PROGRAM_ID: "DWUNq2iYh6Sdgdv3qv7aWJNJGhoK25FqyQrqDUrDD9zs",
  MATCHER_PROGRAM_ID: "DfTxJUT5BbERs1tR33dP82kaUJ1NLymRxXErXAYXcDam",
  KEEPER_ALLOW_PROGRAM_ID_OVERRIDE: "1",
  KEEPER_DEVNET_V21: "1",
  PERCOLATOR_SDK_ALLOW_PROGRAM_OVERRIDE: "1",
});

const { Connection, Keypair, LAMPORTS_PER_SOL } = await import("@solana/web3.js");
const { pushAuthMarkBatch, reconcilePushOutcomes, resetPushLandingState } = await import("../src/cross-cluster/auth-mark-pusher.ts");
const { pushLatencyHealthFields } = await import("../src/cross-cluster/push-latency.ts");

const conn = new Connection(RPC, "processed");
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KP, "utf8"))));
if ((await conn.getBalance(kp.publicKey)) < LAMPORTS_PER_SOL) {
  const sig = await conn.requestAirdrop(kp.publicKey, 10 * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, "confirmed");
}
resetPushLandingState();

type Row = { i: number; ok: boolean; batchMs: number; processedMs: number | null; confirmedMs: number | null; slots: number | null; cu: number | null; err?: string };
const rows: Row[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (let i = 1; i <= N; i++) {
  const cycleStart = Date.now();
  const nowSlot = BigInt(await conn.getSlot("processed"));
  const bh = await conn.getLatestBlockhash("processed");
  const t0 = performance.now();
  // move each mark a little every push
  const pushes = MARKETS.map((m, k) => ({ marketAddress: m, assetIndex: 0, priceE6: priceFor(k) + (priceFor(k) / 1000n) * BigInt(i % 7) }));
  const res = await pushAuthMarkBatch(conn, kp, pushes, nowSlot, bh, false, { cycle: i });
  const tSent = performance.now();
  if (!res.pushed || !res.signature) {
    rows.push({ i, ok: false, batchMs: tSent - t0, processedMs: null, confirmedMs: null, slots: null, cu: null, err: JSON.stringify(res).slice(0, 300) });
  } else {
    let processedMs: number | null = null;
    let confirmedMs: number | null = null;
    let slot: number | null = null;
    while (performance.now() - tSent < 30_000) {
      const { value } = await conn.getSignatureStatuses([res.signature]);
      const st = value[0];
      if (st?.err) break;
      if (st && processedMs === null) { processedMs = performance.now() - tSent; slot = st.slot; }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) { confirmedMs = performance.now() - tSent; break; }
      await sleep(POLL_MS);
    }
    const tx = await conn.getTransaction(res.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    rows.push({
      i, ok: confirmedMs !== null && !tx?.meta?.err, batchMs: tSent - t0, processedMs, confirmedMs,
      slots: slot !== null ? slot - Number(nowSlot) : null, cu: tx?.meta?.computeUnitsConsumed ?? null,
      ...(tx?.meta?.err ? { err: JSON.stringify(tx.meta.err) } : {}),
    });
  }
  const r = rows[rows.length - 1];
  console.log(`[bench] ${i}/${N} ok=${r.ok} batch=${r.batchMs.toFixed(1)}ms processed=${r.processedMs?.toFixed(1) ?? "-"}ms confirmed=${r.confirmedMs?.toFixed(1) ?? "-"}ms slots=${r.slots ?? "-"} cu=${r.cu ?? "-"}${r.err ? ` err=${r.err}` : ""}`);
  await sleep(Math.max(0, INTERVAL_MS - (Date.now() - cycleStart)));
}
await reconcilePushOutcomes(conn, Date.now() + 10_000);

const pct = (xs: number[], p: number): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] * 10) / 10;
};
const sum = (k: keyof Row) => {
  const xs = rows.filter((r) => r.ok && typeof r[k] === "number").map((r) => r[k] as number);
  return { n: xs.length, p50: pct(xs, 0.5), p90: pct(xs, 0.9), p99: pct(xs, 0.99), max: pct(xs, 1), min: pct(xs, 0) };
};
const summary = {
  rpc: "local solana-test-validator",
  markets: MARKETS,
  pushes: N,
  landedOk: rows.filter((r) => r.ok).length,
  batchMs: sum("batchMs"),
  sendToProcessedMs: sum("processedMs"),
  sendToConfirmedMs: sum("confirmedMs"),
  slotsToLand: sum("slots"),
  cuConsumed: sum("cu"),
  keeperHealthPushLanding: pushLatencyHealthFields().pushLanding ?? null,
  failures: rows.filter((r) => !r.ok).slice(0, 5),
};
console.log(JSON.stringify(summary, null, 2));
if (OUT) fs.writeFileSync(OUT, JSON.stringify({ summary, rows }, null, 2));
process.exit(0);
