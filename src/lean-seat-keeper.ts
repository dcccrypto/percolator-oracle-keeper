/**
 * Runs lean/seat-keeper.ts (settles closes that were asked on chain), lean/seat-winners.ts (a pool that lost too much closes the winners) and, with SK_LIQ=1, lean/seat-liq.ts (liquidates from seats of its own). Devnet and local chains only.
 *   SK_RPC_URL, SK_MANIFEST (public stack manifest, as lean-orders-feed.ts), SK_KEY_FILE (the payer's key, JSON bytes), SK_PORT (health),
 *   SK_SERVERS (the three price servers' ws urls, comma separated; needed for SK_LIQ=1), SK_LIQ=1, SK_LIQ_USD (put into each new seat),
 *   SK_HERMES_URL, SK_HERMES_KEY_FILE (optional), SK_SHARD (first of our 8 Pyth shard ids, 21323), SK_LIVE=1: without it nothing is sent, only logged.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, Transaction, VersionedTransaction } from "@solana/web3.js";
import { errText, maskSecrets } from "./lean/rewrite/core.ts";
import { Pools, Settler, SHARD_BASE, type Hermes, type Read, type Send } from "./lean/seat-keeper.ts";
import { SeatLiquidator, Servers, type Sock } from "./lean/seat-liq.ts";
import { Winners } from "./lean/seat-winners.ts";
import { parsePythAccumulatorUpdate, HERMES_URL } from "./lean/vendor/percolator-cli/lean/pyth.js";

const need = (k: string) => { const v = process.env[k]?.trim(); if (!v) throw new Error(`${k} is not set`); return v; };
/** no url of ours may show in a log: a key can sit in its path */
const mask = (s: string) => maskSecrets(s).replace(/(https?|wss?):\/\/[^\s"')]+/g, "$1://***");
const now = Date.now, log = (s: string) => console.log(`${new Date().toISOString()} ${mask(s)}`), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", CONFIRM_MS = 20_000;

async function main() {
  const live = process.env.SK_LIVE === "1", liq = process.env.SK_LIQ === "1";
  const M = JSON.parse(fs.readFileSync(need("SK_MANIFEST"), "utf8")), id = (n: string) => new PublicKey(M.programs[n].id), rc = id("risk_controller"), relay = id("feed_relay");
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(need("SK_KEY_FILE"), "utf8"))));
  const conn = new Connection(need("SK_RPC_URL"), { commitment: "processed", disableRetryOnRateLimit: true });
  if ((await conn.getGenesisHash()) === MAINNET) throw new Error("refusing to run on mainnet");

  const acc = (a: { owner: PublicKey; data: Buffer | Uint8Array; lamports: number }) => ({ owner: a.owner, data: Buffer.from(a.data), lamports: a.lamports });
  const read: Read = {
    scan: async (program, f) => (await conn.getProgramAccounts(program, { filters: [{ dataSize: f.size }, ...(f.memcmp ?? []).map((memcmp) => ({ memcmp }))] })).map((x) => ({ key: x.pubkey, acc: acc(x.account) })),
    accounts: async (keys) => { const out = []; for (let i = 0; i < keys.length; i += 100) out.push(...(await conn.getMultipleAccountsInfo(keys.slice(i, i + 100))).map((a) => (a ? acc(a) : null))); return out; },
    clock: async () => { const a = await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY); if (!a) throw new Error("no clock"); return { slot: a.data.readBigUInt64LE(0), ts: a.data.readBigInt64LE(32) }; },
    rent: (n) => conn.getMinimumBalanceForRentExemption(n),
  };
  const send: Send = async (ixs, o) => {
    const { blockhash } = await conn.getLatestBlockhash("processed"), tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: o.units }), ...ixs);
    const sim = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" });
    const refused = (err: unknown, logs: string[] = []) => { const c = (err as any)?.InstructionError?.[1]?.Custom; return { ok: false as const, code: typeof c === "number" ? c : null, why: `${JSON.stringify(err)} ${logs.filter((l) => /failed|Error/i.test(l)).at(-1) ?? ""}`.trim() }; };
    if (sim.value.err) return refused(sim.value.err, sim.value.logs ?? []);
    if (!live) { log(`would send: ${o.label} (${ixs.length} instructions, ${sim.value.unitsConsumed} CU in simulation)`); return { ok: true, dry: true }; }
    tx.sign(payer, ...(o.signers ?? []).filter((k) => !k.publicKey.equals(payer.publicKey)));
    const raw = tx.serialize(), again = () => conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }), sig = await again(), end = now() + CONFIRM_MS;
    for (let i = 1; now() < end; i++) {
      await sleep(200);
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) return refused(st.err);
      if (st && st.confirmationStatus !== "processed") { log(`sent: ${o.label} ${sig}`); return { ok: true }; }
      if (i % 4 === 0) await again().catch(() => {});
    }
    return { ok: false, code: null, why: "sent, not confirmed in time" };
  };
  const hkFile = process.env.SK_HERMES_KEY_FILE?.trim(), hermesKey = hkFile ? fs.readFileSync(hkFile, "utf8").split("\n")[0]!.trim() : "", hermesUrl = process.env.SK_HERMES_URL?.trim() || HERMES_URL;
  const hermes: Hermes = async (t, feedId) => {
    const r = await fetch(`${hermesUrl}/v2/updates/price/${t}?ids[]=0x${feedId.toString("hex")}&encoding=base64&parsed=false`, { headers: hermesKey ? { Authorization: `Bearer ${hermesKey}` } : {}, signal: AbortSignal.timeout(3_000) });
    if (r.status === 404) return undefined; if (!r.ok) throw new Error(`hermes: HTTP ${r.status}`);
    const j: any = await r.json(), b = j?.binary?.data?.[0]; if (typeof b !== "string") throw new Error("hermes: unexpected answer");
    return parsePythAccumulatorUpdate(Buffer.from(b, "base64"));
  };

  const pools = new Pools({ read, rc, relay, now, log }), base = { read, send, now, log };
  const settler = new Settler({ ...base, pools, payer: payer.publicKey, hermes, shardBase: Number(process.env.SK_SHARD ?? SHARD_BASE) });
  const winners = new Winners({ ...base, pools }); let lastTick = 0, liquidator: SeatLiquidator | undefined;
  if (liq) {
    const urls = need("SK_SERVERS").split(",").map((s) => s.trim()).filter(Boolean), ws: (WebSocket | undefined)[] = [];
    const socks: Sock[] = urls.map((_, i) => ({ send: (s) => { const w = ws[i]; if (w?.readyState === WebSocket.OPEN) w.send(s); } }));
    const servers = new Servers({ socks, now });
    const dial = (i: number) => { const w = new WebSocket(urls[i]!); ws[i] = w; w.onmessage = (e) => servers.hear(i, String(e.data)); w.onerror = () => {}; w.onclose = () => setTimeout(() => dial(i), 1_000); };
    urls.forEach((_, i) => dial(i));
    liquidator = new SeatLiquidator({ ...base, pools, wallet: payer, servers, money: BigInt(Math.round(Number(need("SK_LIQ_USD")) * 1e6)) });
  }
  http.createServer((_, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ live, liq, tickAgoMs: lastTick ? now() - lastTick : null, asks: settler.health(), winners: winners.stats, ...(liquidator ? { liquidation: liquidator.stats } : {}) })); })
    .listen(Number(need("SK_PORT")), "127.0.0.1", () => log(`seat keeper up (${live ? "live" : "dry: nothing is sent"}${liq ? ", liquidation on" : ""}), payer ${payer.publicKey.toBase58()}`));
  const every = async (ms: number, what: string, f: () => Promise<void>) => { for (;;) { try { await f(); } catch (e) { log(`${what}: ${errText(e).slice(0, 200)}`); await sleep(1_000); } await sleep(ms); } };
  void every(250, "settle", async () => { await settler.tick(); lastTick = now(); });
  void every(5_000, "winners", () => winners.round());
  // the duties share nothing but the chain and the pools
  if (liquidator) void every(2_000, "liq", () => liquidator.round());
}
process.on("unhandledRejection", (e) => log(`unhandled: ${errText(e).slice(0, 200)}`));
main().catch((e) => { console.error(mask(errText(e))); process.exit(1); });
