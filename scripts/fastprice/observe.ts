/**
 * observe.ts — records every change of the price-feed accounts of the given shards (poll every OBS_MS), for the before/after comparison.
 *   env: OBS_RPC, OBS_SHARDS (0,1,2), OBS_FEEDS (BTC,SOL,ETH), OBS_OUT (jsonl), OBS_MS (100), OBS_PAYERS (shard:keyfile,...) for balances at start and end (stop with SIGTERM)
 */
import * as fs from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { derivePythPriceFeedAccount, parsePriceUpdateV2 } from "../../src/lean/vendor/percolator-cli/lean/pyth.js";
const env = process.env;
const IDS: Record<string, string> = { BTC: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", SOL: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", ETH: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" };
const shards = (env.OBS_SHARDS ?? "0,1,2").split(",").map(Number), feeds = (env.OBS_FEEDS ?? "BTC,SOL,ETH").split(",");
const conn = new Connection(env.OBS_RPC ?? "http://127.0.0.1:8999", "confirmed");
const out = fs.createWriteStream(env.OBS_OUT ?? "/tmp/obs.jsonl", { flags: "w" });
const keys: { shard: number; feed: string; pk: PublicKey }[] = [];
for (const s of shards) for (const f of feeds) keys.push({ shard: s, feed: f, pk: derivePythPriceFeedAccount(s, IDS[f]!) });
const payers = (env.OBS_PAYERS ?? "").split(",").filter(Boolean).map((x) => { const [s, f] = x.split(":"); return { shard: Number(s), pk: Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f!, "utf8")))).publicKey }; });
const bal = async (tag: string) => { for (const p of payers) out.write(JSON.stringify({ t: Date.now(), kind: "balance", tag, shard: p.shard, lamports: await conn.getBalance(p.pk) }) + "\n"); };
const last = new Map<string, string>(); let stop = false;
process.on("SIGTERM", () => { stop = true; }); process.on("SIGINT", () => { stop = true; });
await bal("start");
while (!stop) {
  const t0 = Date.now();
  try {
    const infos = await conn.getMultipleAccountsInfo(keys.map((k) => k.pk), "confirmed"); const t = Date.now();
    infos.forEach((a, i) => { if (!a) return; try { const p = parsePriceUpdateV2(Buffer.from(a.data)); const id = `${p.publishTime}:${p.price}`; const k = keys[i]!; const key = `${k.shard}${k.feed}`; if (last.get(key) !== id) { last.set(key, id); out.write(JSON.stringify({ t, kind: "chain", shard: k.shard, feed: k.feed, publish: Number(p.publishTime), price: p.price.toString(), slot: Number(p.postedSlot) }) + "\n"); } } catch { /* not a price account */ } });
  } catch (e) { out.write(JSON.stringify({ t: Date.now(), kind: "error", e: String((e as Error).message).slice(0, 80) }) + "\n"); }
  await new Promise((r) => setTimeout(r, Math.max(5, Number(env.OBS_MS ?? 100) - (Date.now() - t0))));
}
await bal("end"); out.end();
