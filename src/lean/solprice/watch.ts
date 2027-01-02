/**
 * What the sources say, once a second, into a file: `tsx src/lean/solprice/watch.ts OUT.jsonl [SECONDS] [NODE_URL]`. Reads public prices and nothing else: it has no key and no way to send.
 * Each line: {t, w: {id: [px, at]}, code: {id: n}, v: px or why not}. replay.ts reads them.
 */
import * as fs from "node:fs";
import { POOLS } from "./settings.ts";
import { SolPrices } from "./prices.ts";
import { makeSource, SOURCES, type SourceId } from "./sources.ts";

const [out, seconds = "3600", url = "https://solana-rpc.publicnode.com"] = process.argv.slice(2); if (!out) { console.error("OUT.jsonl is missing"); process.exit(2); }
const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }), env = { now: Date.now, sleep, fetch, log: (l: string) => console.log(new Date().toISOString(), l), store: { get: () => undefined, set: () => {} } };
const rule = { need: 3, maxSpreadBps: 50, maxAgeSec: 10 }, prices = new SolPrices(env, "SOL-USD", rule, (Object.keys(SOURCES) as SourceId[]).filter((id) => id !== "pyth" && !SOURCES[id].dex).map((id) => ({ maker: !SOURCES[id].licence, source: makeSource(env, { id, ...(id === "pools" ? { pools: POOLS, maxSpreadBps: 50, node: { url } } : {}) }) })));
prices.start(); const end = Date.now() + Number(seconds) * 1_000;
while (Date.now() < end) {
  await sleep(1_000 - (Date.now() % 1_000)); const v = prices.verdict(), h = JSON.parse(prices.health()) as { sources: Record<string, { code: number }> };
  fs.appendFileSync(out, JSON.stringify({ t: Date.now(), w: Object.fromEntries(prices.voices().map((x) => [x.id, [x.px, x.at]])), code: Object.fromEntries(Object.entries(h.sources).filter(([, s]) => s.code).map(([id, s]) => [id, s.code])), v: "px" in v ? v.px : v.no }) + "\n");
}
prices.stop(); process.exit(0);
