/** Test helpers: the three files of a robot, and the outside price services as answers of a function. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { GENESIS_HASH } from "../../rpc-failover.ts";
import { APPROVES, POOLS } from "./settings.ts";
import { PYTH_SOL_USD, type SourceId } from "./sources.ts";

const addr = () => Keypair.generate().publicKey.toBase58(), DAY = 86_400_000, day = (t: number) => new Date(t).toISOString().slice(0, 10);
export const NOW = Date.now(), HOMES = ["aws", "railway", "david"];
export interface Edits { settings?: (s: any) => void; approval?: (a: any) => void; home?: (h: any) => void; robot?: number; keys?: Keypair[]; dir?: string }

/** settings, approval and one robot's home that fit together, but for the edits */
export function files(o: Edits = {}) {
  const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "solprice-")), keys = o.keys ?? [0, 1, 2].map(() => Keypair.generate()), n = o.robot ?? 0;
  const put = (name: string, v: unknown, mode = 0o600) => {
    const f = path.join(dir, name); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v, null, 2), { mode }); fs.chmodSync(f, mode); return f;
  };
  const settings: any = {
    v: 1, cluster: "mainnet-beta", genesisHash: GENESIS_HASH.mainnet, program: addr(), set: addr(), feed: addr(), tickMs: 2_000, lowBalanceSol: 0.2, fee: { units: 60_000, microLamports: 20_000, mostMicroLamports: 1_000_000 },
    policy: { market: "SOL-USD", unitExp: -6, makers: ["pools", "jupiter", "pyth"], witnesses: ["coinbase", "kraken", "bitstamp"], pools: POOLS.map(({ dex, pool }) => ({ dex, pool })), need: 3, maxSpreadBps: 100, maxAgeSec: 10, moveBps: 5, heartbeatSec: 10 },
    robots: keys.map((k, i) => ({ name: `robot-${i + 1}`, key: k.publicKey.toBase58(), home: HOMES[i] })),
  };
  o.settings?.(settings);
  const s = put("settings.json", settings), sha = createHash("sha256").update(fs.readFileSync(s)).digest("hex");
  const approval: any = { v: 1, approves: APPROVES, cluster: settings.cluster, settingsSha256: sha, robots: settings.robots.map((r: any) => r.key), mode: "live", licensed: [], by: "Test", words: "yes", date: day(NOW - DAY), until: day(NOW + 30 * DAY) };
  o.approval?.(approval);
  const at = `${HOMES[n]}/`, home: any = {
    v: 1, robot: `robot-${n + 1}`, home: HOMES[n], keyFile: "key.json", rpc: [{ url: "https://rpc.one.example/" }, { url: "https://rpc.two.example/", header: "x-api-key", keyFile: "rpc.key" }],
    poolsNode: { url: "https://rpc.three.example/" }, keyFiles: { jupiter: "jupiter.key", pyth: "pyth.key" },
  };
  o.home?.(home);
  put(`${at}key.json`, JSON.stringify([...keys[n]!.secretKey])); put(`${at}rpc.key`, "RPCKEY\n"); put(`${at}jupiter.key`, "JUPKEY"); put(`${at}pyth.key`, "PYTHKEY\n");
  const args = ["--settings", s, "--approval", put("approval.json", approval), "--home", put(`${at}home.json`, home)];
  return { dir, keys, put, args, settings, sha, homeDir: path.join(dir, HOMES[n]!) };
}

/** what a service answers for this price at this time; `block` for Jupiter */
export function answer(id: Exclude<SourceId, "pools">, px: number, at: number, block = 1): unknown {
  const bid = String(px * 0.9999), ask = String(px * 1.0001), s = Math.floor(at / 1_000);
  switch (id) {
    case "jupiter": return { So11111111111111111111111111111111111111112: { usdPrice: px, blockId: block, decimals: 9 } };
    case "pyth": return { parsed: [{ id: PYTH_SOL_USD, price: { price: String(Math.round(px * 1e8)), conf: "3000000", expo: -8, publish_time: s } }] };
    case "coinbase": return { bids: [[bid, "1", 1]], asks: [[ask, "1", 1]], auction_mode: false, time: new Date(at).toISOString() };
    case "kraken": return { error: [], result: { SOLUSD: { asks: [[ask, "1", s]], bids: [[bid, "1", s - 4]] } } };
    case "bitstamp": return { bid, ask, timestamp: String(s) };
  }
}
