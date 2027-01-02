/** Test helpers: the three files of a robot, and the outside price services as answers of a function. */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { GENESIS_HASH } from "../../rpc-failover.ts";
import { APPROVES, parseSettings, policyOf, POOLS } from "./settings.ts";
import { PYTH_SOL_USD, type PoolId, type SourceId } from "./sources.ts";
import { testDir } from "../../testkit/tmp.ts";

const addr = () => Keypair.generate().publicKey.toBase58(), DAY = 86_400_000, day = (t: number) => new Date(t).toISOString().slice(0, 10);
export const NOW = Date.now(), HOMES = ["aws", "railway", "david"];
export interface Edits { settings?: (s: any) => void; approval?: (a: any) => void; home?: (h: any) => void; robot?: number; keys?: Keypair[]; dir?: string }

/** settings, approval and one robot's home that fit together, but for the edits */
export function files(o: Edits = {}) {
  const dir = o.dir ?? testDir("solprice-"), keys = o.keys ?? [0, 1, 2].map(() => Keypair.generate()), n = o.robot ?? 0;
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

/** the sources that stood here before those of one pool each */
export type Six = Exclude<SourceId, PoolId>;
/** what a service answers for this price at this time; `block` for Jupiter */
export function answer(id: Exclude<SourceId, "pools" | PoolId>, px: number, at: number, block = 1): unknown {
  const bid = String(px * 0.9999), ask = String(px * 1.0001), s = Math.floor(at / 1_000);
  switch (id) {
    case "jupiter": return { So11111111111111111111111111111111111111112: { usdPrice: px, blockId: block, decimals: 9 } };
    case "pyth": return { parsed: [{ id: PYTH_SOL_USD, price: { price: String(Math.round(px * 1e8)), conf: "3000000", expo: -8, publish_time: s } }] };
    case "coinbase": return { bids: [[bid, "1", 1]], asks: [[ask, "1", 1]], auction_mode: false, time: new Date(at).toISOString() };
    case "kraken": return { error: [], result: { SOLUSD: { asks: [[ask, "1", s]], bids: [[bid, "1", s - 4]] } } };
    case "bitstamp": return { bid, ask, timestamp: String(s) };
  }
}

/** a service on this machine; `undefined` is an answer of 503 */
export const listen = (f: (body: string, url: string) => unknown) => new Promise<{ url: string; close(): void }>((done) => {
  const s = http.createServer((q, r) => { let b = ""; q.on("data", (d) => { b += d; }); q.on("end", () => { const x = f(b, q.url ?? ""); if (x === undefined) { r.statusCode = 503; r.end("busy"); } else { r.setHeader("content-type", "application/json"); r.end(JSON.stringify(x)); } }); });
  s.listen(0, "127.0.0.1", () => done({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => { s.closeAllConnections(); s.close(); } }));
});
/** the pools of a real picture, moved to a price: root = sqrt of USDC atoms per SOL atom, in 2^-64 */
export function poolAccounts(px: number, unix: number) {
  const fix = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__/pools-1230.json"), "utf8")) as { accounts: Record<string, [string, string]> }, root = BigInt(Math.round(Math.sqrt(px / 1_000) * 2 ** 40)) << 24n;
  return Object.fromEntries(Object.entries(fix.accounts).map(([k, [owner, b64]]) => { const d = Buffer.from(b64, "base64"), o = k === POOLS[0]!.pool ? 65 : k === POOLS[1]!.pool ? 253 : undefined; if (o === undefined) d.writeBigInt64LE(BigInt(unix), 32); else { d.writeBigUInt64LE(root & 0xffffffffffffffffn, o); d.writeBigUInt64LE(root >> 64n, o + 8); } return [k, { owner, data: [d.toString("base64"), "base64"] }]; }));
}

/** the files of an orders feed: the same settings as `files`, and a home without a key. `at`: the accounts of the pool, its relay and its feed as they have to be */
export function ordersFiles(o: { settings?: (s: any) => void; home?: (h: any) => void } = {}) {
  const f = files({ settings: o.settings }), key = () => Keypair.generate().publicKey, s = parseSettings(f.settings), pool = { controller: addr(), cfg: addr(), relay: addr(), relayCfg: addr() }, market = key(), core = key();
  const home: any = { v: 1, robot: "robot-1", home: HOMES[0], rpc: [{ url: "https://rpc.one.example/" }, { url: "https://rpc.two.example/", header: "x-api-key", keyFile: "rpc.key" }], poolsNode: { url: "https://rpc.three.example/" }, keyFiles: { jupiter: "jupiter.key", pyth: "pyth.key" }, port: 8_900, marketsFile: "markets.json", minUsd: 5, pool };
  o.home?.(home); const homeFile = f.put(`${HOMES[0]}/orders.json`, home), put = (n: number, w: (b: Buffer, k: (x: string | PublicKey, at: number) => void) => void) => { const b = Buffer.alloc(n); w(b, (x, at) => { new PublicKey(x).toBuffer().copy(b, at); }); return b; };
  const at = new Map<string, { owner: string; data: Buffer } | null>([
    [SYSVAR_CLOCK_PUBKEY.toBase58(), { owner: "Sysvar1111111111111111111111111111111111111", data: put(40, (b) => { b.writeBigInt64LE(BigInt(Math.floor(NOW / 1_000)), 32); }) }],
    [s.feed, { owner: s.program, data: put(576, (b, k) => { b.writeUInt32LE(0x32524650, 0); b.writeUInt32LE(0x41444650, 32); b.writeBigUInt64LE(77_000_000n, 8); b.writeBigUInt64LE(1_000n, 24); b.writeInt8(-6, 38); k(s.set, 40); policyOf(s).hash.copy(b, 72); b.writeBigUInt64LE(1_000_000_000n, 528); b.writeBigUInt64LE(BigInt(Math.floor(NOW / 1_000)), 536); }) }],
    [s.set, { owner: s.program, data: put(640, (b) => { b.writeUInt32LE(0x54455350, 0); [2n, 75n, 30n, 10n, 100n, 100n].forEach((x, i) => b.writeBigUInt64LE(x, 8 + 8 * i)); }) }],
    [pool.cfg, { owner: pool.controller, data: put(472, (b, k) => { b.writeUInt32LE(0x43524c50, 0); b[7] = 8; k(core, 8); k(key(), 40); k(market, 72); k(key(), 104); b.writeBigUInt64LE(9n, 232); }) }],
    [pool.relayCfg, { owner: pool.relay, data: put(352, (b, k) => { b.writeUInt32LE(0x594c5246, 0); b[4] = 3; b[5] = 4; b[6] = 1; b.writeBigUInt64LE(200n, 208); k(core, 8); k(s.feed, 72); k(s.program, 104); k(market, 232); b.writeBigUInt64LE(9n, 264); }) }],
  ]);
  return { ...f, s, home, pool, at, args: [f.args[0]!, f.args[1]!, "--home", homeFile] };
}
