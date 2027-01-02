/**
 * What the SOL robot starts with: three files, and it refuses without any one of them or on any word in them that it does not know.
 *   settings   the same for all three robots, no secret: the chain, the accounts, the rule for the price, the three robots. The feed on the chain carries the hash of `policy`
 *   approval   Khubair's yes to exactly these settings (their sha256), dry or live, until a day. It keeps a robot from starting by mistake; whoever can write in the robot's home can write one, too
 *   home       of this one robot: where its key, its nodes and its other keys lie
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { PublicKey, type Keypair } from "@solana/web3.js";
import { GENESIS_HASH } from "../../rpc-failover.ts";
import { assertMainnetRpcUrl, loadKeypairFile, readSecretFile } from "../mainnet-guard.ts";
import type { ProviderCfg } from "../price/nodes.ts";
import { PROGRAMS } from "../price/pools.ts";
import { CANON } from "../pushfeed/client.ts";
import { jcs, type LoadedPolicy, type PoolLeg } from "../pushfeed/policy.ts";
import { policyTagOf } from "../pushfeed/client.ts";
import { SOL_MINT, USDC_MINT } from "../pushfeed/user-policy.ts";
import type { Rule } from "./decide.ts";
import { DLMM } from "./dlmm.ts";
import { byBlock, SOURCES, type PoolId, type SolLeg, type SourceCfg, type SourceId } from "./sources.ts";

const leg = <D extends string>(dex: D, pool: string): Omit<PoolLeg, "dex"> & { dex: D } => ({ dex, pool, baseMint: SOL_MINT, quoteMint: USDC_MINT, baseDecimals: 9, quoteDecimals: 6 });
/** the two deepest SOL/USDC pools */
export const POOLS: PoolLeg[] = [leg("orca-whirlpool", "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"), leg("raydium-clmm", "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv")];
/** the same two and two checks, each a source of its own */
export const ONE_POOL: Record<PoolId, SolLeg> = { orca: POOLS[0]!, raydium: POOLS[1]!, meteora: leg(DLMM, "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6"), pumpswap: leg("pumpswap", "Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v") };
export const MARKET = "SOL-USD", APPROVES = "percolator SOL price robot";

export interface SolPolicy extends Rule { market: string; unitExp: number; makers: SourceId[]; witnesses: SourceId[]; pools: { dex: string; pool: string }[]; moveBps: number; heartbeatSec: number }
export interface Settings { cluster: "mainnet-beta" | "devnet" | "local"; genesis: string; program: string; set: string; feed: string; policy: SolPolicy; tickMs: number; robots: { name: string; key: string; home: string }[]; lowBalanceSol: number; fee: { units: number; microLamports: number; mostMicroLamports: number } }
export interface HomeCfg { index: number; name: string; payer: Keypair; rpc: ProviderCfg[]; node?: ProviderCfg; poolNodes?: Partial<Record<PoolId, ProviderCfg>>; keys: Partial<Record<SourceId, string>>; hosts: Partial<Record<SourceId, string>>; healthFile?: string; archiveDir?: string }

type Obj = Record<string, unknown>;
const no = (why: string): never => { throw new Error(why); };
/** exactly these fields; those with a ? may be missing */
function fields(x: unknown, what: string, names: string[]): Obj {
  if (!x || typeof x !== "object" || Array.isArray(x)) return no(`${what} is not an object`); const o = x as Obj, known = names.map((n) => n.replace("?", ""));
  for (const k of Object.keys(o)) if (!known.includes(k)) no(`${what}: unknown field ${JSON.stringify(k.slice(0, 40))}`);
  for (const n of names) if (!n.endsWith("?") && o[n] === undefined) no(`${what}: ${n} is missing`); return o;
}
const text = (x: unknown, what: string, most = 200): string => (typeof x === "string" && x.trim() && x.length <= most && !/^(<.*>|UNSET|TODO.*)$/i.test(x.trim()) ? x : no(`${what} is not filled in`));
const number = (x: unknown, what: string, lo: number, hi: number, whole = true): number => (typeof x === "number" && x >= lo && x <= hi && (!whole || Number.isInteger(x)) ? x : no(`${what} must be ${whole ? "a whole number" : "a number"} from ${lo} to ${hi}`));
const address = (x: unknown, what: string): string => { try { if (typeof x === "string" && new PublicKey(x).toBase58() === x) return x; } catch { /* said below */ } return no(`${what} is no address`); };
const list = (x: unknown, what: string, n: [number, number]): unknown[] => (Array.isArray(x) && x.length >= n[0] && x.length <= n[1] ? x : no(`${what} must be a list of ${n[0]} to ${n[1]}`));
const once = (xs: string[], what: string) => { if (new Set(xs).size !== xs.length) no(what); };

/** one of the three files: nobody else may be able to change it */
function read(file: string, what: string): { json: unknown; sha256: string } {
  let raw: Buffer, st: fs.Stats; try { st = fs.statSync(file); raw = fs.readFileSync(file); } catch { return no(`the ${what} file cannot be read: ${file}`); }
  if (!st.isFile() || raw.length > 64_000) no(`the ${what} file is no such file: ${file}`); if (st.mode & 0o022) no(`the ${what} file can be changed by others (chmod go-w): ${file}`); if (process.getuid && st.uid !== process.getuid()) no(`the ${what} file is not yours: ${file}`);
  try { return { json: JSON.parse(raw.toString("utf8")), sha256: createHash("sha256").update(raw).digest("hex") }; } catch { return no(`the ${what} file is no JSON: ${file}`); }
}

export function parseSettings(x: unknown): Settings {
  const o = fields(x, "settings", ["v", "cluster", "genesisHash", "program", "set", "feed", "policy", "tickMs", "robots", "lowBalanceSol", "fee"]), genesis = text(o.genesisHash, "genesisHash"); if (o.v !== 1) no("settings: v must be 1");
  const cluster = o.cluster === "mainnet-beta" || o.cluster === "devnet" || o.cluster === "local" ? o.cluster : no("settings: cluster must be mainnet-beta (or devnet for the copy there, or local for a test)");
  // the file says which chain it is, by name and by the hash of its first block, and the nodes have to show the same hash: nothing here falls back from one chain to another
  if (cluster !== "local" ? genesis !== GENESIS_HASH[cluster === "devnet" ? "devnet" : "mainnet"] : genesis === GENESIS_HASH.mainnet || genesis === GENESIS_HASH.devnet) no(`settings: genesisHash is not of ${cluster}`);
  const p = fields(o.policy, "policy", ["market", "unitExp", "makers", "witnesses", "pools", "need", "maxSpreadBps", "maxAgeSec", "moveBps", "heartbeatSec"]), ids = (k: "makers" | "witnesses", n: [number, number]) => list(p[k], `policy.${k}`, n).map((s) => (typeof s === "string" && Object.hasOwn(SOURCES, s) ? (s as SourceId) : no(`policy.${k}: unknown source ${JSON.stringify(s)}`)));
  if (p.market !== MARKET) no(`policy.market must be ${MARKET}`); const makers = ids("makers", [2, 6]), witnesses = ids("witnesses", [0, 4]), all = [...makers, ...witnesses], groups = (l: SourceId[]) => new Set(l.map((s) => SOURCES[s].group)).size; once(all, "policy: a source is named twice");
  // a source of one pool: its pool stands in the list once, by its kind. Beside `pools` the same pool could have two voices
  const ones = onePools(all), kinds = ones.map((s) => SOURCES[s].dex!); if (ones.length && all.includes("pools")) no("policy: the source pools and a source of one pool can not stand side by side"); for (const m of makers) if (SOURCES[m].checkOnly) no(`policy: ${m} can only be a witness`);
  const pools = list(p.pools, "policy.pools", all.includes("pools") ? [1, 3] : [ones.length, ones.length]).map((l, i) => { const q = fields(l, `policy.pools[${i}]`, ["dex", "pool"]); return typeof q.dex === "string" && (ones.length ? kinds.includes(q.dex) : Object.hasOwn(PROGRAMS, q.dex)) ? { dex: q.dex, pool: address(q.pool, `policy.pools[${i}].pool`) } : no(`policy.pools[${i}]: unknown dex`); }); once(pools.map((l) => l.pool), "policy: a pool is named twice"); if (ones.length) once(pools.map((l) => l.dex), "policy: two pools for one source");
  const need = number(p.need, "policy.need", 3, 6); if (groups(makers) < 2) no("policy: the makers all stand on one root"); if (groups(all) <= need) no(`policy: ${groups(all)} independent sources for need ${need}: one that is away would stop the price`);
  const policy: SolPolicy = { market: MARKET, unitExp: number(p.unitExp, "policy.unitExp", -6, -6), makers, witnesses, pools, need, maxSpreadBps: number(p.maxSpreadBps, "policy.maxSpreadBps", 10, 100), maxAgeSec: number(p.maxAgeSec, "policy.maxAgeSec", 3, 15), moveBps: number(p.moveBps, "policy.moveBps", 1, 50), heartbeatSec: number(p.heartbeatSec, "policy.heartbeatSec", 2, 15) };
  const robots = list(o.robots, "robots", [3, 8]).map((r, i) => { const q = fields(r, `robots[${i}]`, ["name", "key", "home"]); return { name: text(q.name, `robots[${i}].name`, 32), key: address(q.key, `robots[${i}].key`), home: text(q.home, `robots[${i}].home`, 64) }; });
  for (const k of ["name", "key", "home"] as const) once(robots.map((r) => r[k].toLowerCase()), `robots: two have the same ${k}: each needs its own`);
  const named = [address(o.program, "program"), address(o.set, "set"), address(o.feed, "feed"), ...robots.map((r) => r.key)]; once(named, "settings: one address stands for two things");
  const f = fields(o.fee, "fee", ["units", "microLamports", "mostMicroLamports"]), microLamports = number(f.microLamports, "fee.microLamports", 0, 10_000_000);
  return { cluster, genesis, program: named[0]!, set: named[1]!, feed: named[2]!, policy, tickMs: number(o.tickMs, "tickMs", 1_000, 5_000), robots, lowBalanceSol: number(o.lowBalanceSol, "lowBalanceSol", 0.01, 100, false), fee: { units: number(f.units, "fee.units", 10_000, 1_400_000), microLamports, mostMicroLamports: number(f.mostMicroLamports, "fee.mostMicroLamports", microLamports, 10_000_000) } };
}
export const policyOf = (s: Settings): LoadedPolicy => { const hash = createHash("sha256").update(jcs(s.policy)).digest(), { market, unitExp, moveBps, heartbeatSec } = s.policy; return { policy: { market, feed: s.feed, class: "major", unitExp, sources: [], maxSpreadBps: s.policy.maxSpreadBps, minSources: s.policy.need, moveBps, heartbeatSec }, hash, hashHex: hash.toString("hex"), tag: policyTagOf(hash), file: "settings" }; };

/** `live`: somebody asks for a run that signs */
export function checkApproval(x: unknown, s: Settings, sha256: string, live: boolean, now: number): { until: number } {
  const o = fields(x, "approval", ["v", "approves", "cluster", "settingsSha256", "robots", "mode", "licensed", "by", "words", "date", "until"]); if (o.v !== 1 || o.approves !== APPROVES) no(`approval: it must say v 1 and approves ${JSON.stringify(APPROVES)}`);
  if (o.cluster !== s.cluster) no(`approval is for ${JSON.stringify(o.cluster)}, the settings are for ${s.cluster}`); if (o.settingsSha256 !== sha256) no(`approval is for other settings: these have the sha256 ${sha256}`);
  if ([...list(o.robots, "approval.robots", [3, 8])].sort().join() !== s.robots.map((r) => r.key).sort().join()) no("approval names other robots than the settings");
  if (o.mode !== "dry" && o.mode !== "live") no("approval: mode must be dry or live"); if (live && o.mode !== "live") no("approval is for a dry run, and --live was asked for");
  text(o.by, "approval.by"); text(o.words, "approval.words", 2_000);
  const day = (k: "date" | "until") => { const t = /^\d{4}-\d\d-\d\d$/.test(String(o[k])) ? Date.parse(`${o[k]}T00:00:00Z`) : NaN; return Number.isFinite(t) ? t : no(`approval.${k} must be a day, as 2027-01-31`); }, date = day("date"), until = day("until") + 86_400_000;
  if (date > now) no("approval is dated in the future"); if (until <= now) no(`approval ended on ${o.until}`); if (until - date > 93 * 86_400_000) no("approval is for more than 92 days");
  const licensed = list(o.licensed, "approval.licensed", [0, 6]); for (const m of s.policy.makers) if (SOURCES[m].licence && !licensed.includes(m)) no(`${m} forbids to publish prices made of its own without a licence: make it a witness, or name it in approval.licensed`);
  return { until };
}

/** the sources of one pool each among these */
export const onePools = (ids: readonly SourceId[]): PoolId[] => ids.filter((s): s is PoolId => SOURCES[s].dex !== undefined);
export const sourcesOf = (p: SolPolicy): SourceId[] => [...p.makers, ...p.witnesses];
/** fewer than two of the sources write a time of their own: then somebody else has to say how good our clock is (clock.ts) */
export const needsClock = (p: SolPolicy): boolean => sourcesOf(p).filter((s) => !byBlock(s)).length < 2;
/** how a home asks one of them */
export function sourceCfg(p: SolPolicy, h: Pick<HomeCfg, "node" | "poolNodes" | "keys" | "hosts">, id: SourceId): SourceCfg {
  const pools = p.pools.map((l) => ({ ...POOLS[0]!, ...l })), dex = SOURCES[id].dex;
  return { id, ...(id === "pools" ? { pools, maxSpreadBps: p.maxSpreadBps, node: h.node! } : dex ? { pools: pools.filter((l) => l.dex === dex), maxSpreadBps: p.maxSpreadBps, node: h.poolNodes![id as PoolId]! } : {}), ...(h.keys[id] ? { key: h.keys[id] } : {}), ...(h.hosts[id] ? { host: h.hosts[id] } : {}) };
}

const operator = (u: URL) => (u.hostname === "127.0.0.1" ? u.host : u.hostname.split(".").slice(-2).join("."));
/** what every process of a home needs to ask for prices: its nodes and the keys of the services. `index`: which of the three robots lives here */
interface Asks { index: number; name: string; rpc: ProviderCfg[]; node?: ProviderCfg; /** the node of each source of one pool */ poolNodes?: HomeCfg["poolNodes"]; /** only for a local test: who says what time it is, as 127.0.0.1:port */ timeHosts?: string[]; /** only for the orders of a pool on another chain than the price's own pools (a test chain): two nodes of THEIR chain, that say how old a block of it is */ slotNodes?: ProviderCfg[]; keys: HomeCfg["keys"]; hosts: HomeCfg["hosts"] }
const ASKS = ["v", "robot", "home", "rpc", "poolsNode?", "poolNodes?", "timeHosts?", "keyFiles?", "hosts?"];
function readAsks(o: Obj, file: string, s: Settings): Asks {
  const local = s.cluster === "local", secret = (f: unknown, what: string) => { const k = readSecretFile(path.resolve(path.dirname(file), text(f, what)), { cluster: "mainnet", what }).trim(); return /^((Bearer|Basic) )?[\x21-\x7e]+$/.test(k) ? k : no(`${what} is not one line of text`); }; if (o.v !== 1) no("home: v must be 1");
  const node = (n: unknown, what: string): ProviderCfg => {
    const q = fields(n, what, ["url", "header?", "keyFile?"]), url = text(q.url, `${what}.url`); assertMainnetRpcUrl(url, `${what}.url`); const u = new URL(url); if (u.search || u.hash || u.username || u.password || u.pathname.split("/").some((y) => y.length > 20)) no(`${what}.url has a key in it: give it as header and keyFile`);
    if (!local && u.protocol !== "https:") no(`${what}.url must be https`); if ((q.header === undefined) !== (q.keyFile === undefined)) no(`${what} needs both header and keyFile, or neither`); return { url: u.href, ...(q.header === undefined ? {} : { headers: { [text(q.header, `${what}.header`, 40)]: secret(q.keyFile, `${what}.keyFile`) } }) };
  };
  const index = s.robots.findIndex((r) => r.name === o.robot); if (index < 0) no("home: robot is none of the settings'"); const me = s.robots[index]!; if (o.home !== me.home) no(`home: this is ${JSON.stringify(o.home)}, robot ${me.name} lives in ${JSON.stringify(me.home)}`);
  const rpc = list(o.rpc, "home.rpc", [local ? 1 : 2, 4]).map((n, i) => node(n, `home.rpc[${i}]`)); once(rpc.map((r) => operator(new URL(r.url))), "home.rpc: two nodes of one operator are away together");
  if (o.slotNodes !== undefined && s.cluster === "mainnet-beta") no("home.slotNodes is for a pool on another chain than mainnet"); const slotNodes = o.slotNodes === undefined ? undefined : list(o.slotNodes, "home.slotNodes", [2, 4]).map((n, i) => node(n, `home.slotNodes[${i}]`)); if (slotNodes) once(slotNodes.map((r) => operator(new URL(r.url))), "home.slotNodes: two nodes of one operator are away together");
  const all = [...s.policy.makers, ...s.policy.witnesses], files = fields(o.keyFiles ?? {}, "home.keyFiles", ["jupiter?", "pyth?"]), keys: HomeCfg["keys"] = {}; if (files.jupiter !== undefined) keys.jupiter = secret(files.jupiter, "home.keyFiles.jupiter"); if (files.pyth !== undefined) keys.pyth = `Bearer ${secret(files.pyth, "home.keyFiles.pyth").replace(/^Bearer /, "")}`;
  if (all.includes("pyth") && !keys.pyth && !local) no("home.keyFiles.pyth is missing: Pyth answers nobody without a key"); if (all.includes("pools") !== (o.poolsNode !== undefined)) no("home.poolsNode is needed for the source pools, and only for it");
  // two makers of one company are late, away or wrong together, and then they are one. And no company may hold as many voices as make a price
  const ones = onePools(all); if (ones.length === 0 && o.poolNodes !== undefined) no("home.poolNodes is only for sources of one pool each"); const at = ones.length ? fields(o.poolNodes ?? {}, "home.poolNodes", ones) : {}, poolNodes = ones.length ? (Object.fromEntries(ones.map((k) => [k, node(at[k], `home.poolNodes.${k}`)])) as NonNullable<HomeCfg["poolNodes"]>) : undefined;
  if (poolNodes) { const by = (k: PoolId) => operator(new URL(poolNodes[k]!.url)); once(onePools(s.policy.makers).map(by), "home.poolNodes: two makers are read at one operator"); for (const k of ones) if (ones.filter((x) => by(x) === by(k)).length >= s.policy.need) no("home.poolNodes: one operator holds enough voices for a price"); }
  if (o.timeHosts !== undefined && !local) no("home.timeHosts is for a local test only"); const timeHosts = o.timeHosts === undefined ? undefined : list(o.timeHosts, "home.timeHosts", [1, 8]).map((h) => (/^127\.0\.0\.1:\d+$/.test(String(h)) ? String(h) : no("home.timeHosts must be on this machine")));
  if (o.hosts !== undefined && !local) no("home.hosts is for a local test only"); const hosts = fields(o.hosts ?? {}, "home.hosts", Object.keys(SOURCES).map((k) => `${k}?`)) as HomeCfg["hosts"]; for (const h of Object.values(hosts)) if (new URL(h!).hostname !== "127.0.0.1") no("home.hosts must be on this machine");
  return { index, name: me.name, rpc, ...(o.poolsNode === undefined ? {} : { node: node(o.poolsNode, "home.poolsNode") }), ...(poolNodes ? { poolNodes } : {}), ...(timeHosts ? { timeHosts } : {}), ...(slotNodes ? { slotNodes } : {}), keys, hosts };
}
const beside = (o: Obj, file: string, k: string, what = `home.${k}`): string => path.resolve(path.dirname(file), text(o[k], what));

export function readHome(x: unknown, file: string, s: Settings): HomeCfg {
  const o = fields(x, "home", [...ASKS, "keyFile", "healthFile?", "archiveDir?"]), asks = readAsks(o, file, s), me = s.robots[asks.index]!;
  const keyFile = beside(o, file, "keyFile"), payer = loadKeypairFile(keyFile, { cluster: "mainnet", what: "home.keyFile" }); if (payer.publicKey.toBase58() !== me.key) no(`home.keyFile is not the key of robot ${me.name}`);
  // another robot's key beside this one: then the two are one
  for (const f of fs.readdirSync(path.dirname(keyFile))) { let k: unknown; try { const g = path.join(path.dirname(keyFile), f); if (fs.statSync(g).size > 1_000) continue; k = JSON.parse(fs.readFileSync(g, "utf8")); } catch { continue; } if (Array.isArray(k) && k.length === 64) { const pub = new PublicKey(Uint8Array.from((k as number[]).slice(32))).toBase58(); if (pub !== me.key && s.robots.some((r) => r.key === pub)) no("home: another robot's key lies beside this one; each robot needs a home of its own"); } }
  const at = (k: "healthFile" | "archiveDir") => (o[k] === undefined ? {} : { [k]: beside(o, file, k) }); return { ...asks, payer, ...at("healthFile"), ...at("archiveDir") };
}

/** The orders feed (../../lean-sol-orders.ts) of one home. It has no key and signs nothing. `pool`: the one pool that it gives prices for; everything else about it is read from the chain, and has to fit */
export interface OrdersHome extends Asks { port: number; marketsFile: string; minUsd: number; pool: { controller: string; cfg: string; relay: string; relayCfg: string } }
export function readOrdersHome(x: unknown, file: string, s: Settings): OrdersHome {
  const o = fields(x, "home", [...ASKS, "slotNodes?", "port", "marketsFile", "minUsd", "pool"]), p = fields(o.pool, "home.pool", ["controller", "cfg", "relay", "relayCfg"]), at = (k: keyof OrdersHome["pool"]) => address(p[k], `home.pool.${k}`);
  const pool = { controller: at("controller"), cfg: at("cfg"), relay: at("relay"), relayCfg: at("relayCfg") }; once([...Object.values(pool), s.program, s.set, s.feed], "home.pool: one address stands for two things");
  const asks = readAsks(o, file, s), of = (r: ProviderCfg) => operator(new URL(r.url));
  // a block is dated by three voices: the two nodes of `rpc` (or `slotNodes`) and the pools' node. Two of one company are away together, and late together: then the good one is taken for the wrong one, and old words count as new (orders.ts, `Marks`)
  if (asks.node && (asks.slotNodes ?? asks.rpc).some((r) => of(r) === of(asks.node!))) no("home.poolsNode is of the operator of one of the nodes that date its blocks: it needs one of its own");
  return { ...asks, port: number(o.port, "home.port", s.cluster === "local" ? 0 : 1_024, 65_535), marketsFile: beside(o, file, "marketsFile"), minUsd: number(o.minUsd, "home.minUsd", 1, 1_000, false), pool };
}
/**
 * Who dates the blocks (orders.ts, `Marks`). With `pools`: each node has a voice. With sources of one pool each there may be only two companies in a home, so each company has one voice, whatever number of its nodes are asked: two late nodes of one
 * company are no majority. `of`: whose voice a node is, by the name that it is asked under
 */
export function datedBy(h: Pick<OrdersHome, "rpc" | "slotNodes" | "poolNodes">): { names: string[]; pools: string[]; of: (node: string) => string; joint: boolean } {
  const own = (h.slotNodes ?? h.rpc).map((r, i) => [`${h.slotNodes ? "slots" : "node"} ${i + 1}`, r] as const); if (!h.poolNodes) return { names: [...own.map(([n]) => n), "pools"], pools: ["pools"], of: (n) => n, joint: false };
  const by = new Map<string, string>([...own, ...Object.entries(h.poolNodes)].map(([n, r]) => [n, operator(new URL(r!.url))])); return { names: [...new Set(by.values())], pools: [...new Set(Object.keys(h.poolNodes).map((k) => by.get(k)!))], of: (n) => by.get(n) ?? n, joint: true };
}
/** No approval: it signs nothing, and one that ends must not stand in the way of a close. What binds it is the chain: the feed there carries the hash of these settings' policy (`checkMarket`) */
export function startOrders(argv: string[]): { settings: Settings; home: OrdersHome; sha256: string } {
  if (argv.length !== 4 || argv[0] !== "--settings" || argv[2] !== "--home") no("this needs --settings FILE --home FILE"); const s = read(argv[1]!, "settings"), settings = parseSettings(s.json);
  return { settings, sha256: s.sha256, home: readOrdersHome(read(argv[3]!, "home").json, path.resolve(argv[3]!), settings) };
}

/** what a settings file is called by: its own hash for the approval, and the hash that the feed on the chain has to carry */
export function check(file: string): { settings: Settings; sha256: string; policyHash: string } { const s = read(file, "settings"), settings = parseSettings(s.json); return { settings, sha256: s.sha256, policyHash: policyOf(settings).hashHex }; }

export interface Start { live: boolean; once: boolean; settings: Settings; home: HomeCfg; until: number; sha256: string }
export function start(argv: string[], now: number): Start {
  const files: Record<string, string> = {}; let live = false, single = false;
  for (let i = 0; i < argv.length; i++) { const a = argv[i]!; if (a === "--live") live = true; else if (a === "--once") single = true; else if (["--settings", "--approval", "--home"].includes(a) && argv[i + 1] && !argv[i + 1]!.startsWith("--") && !files[a]) files[a] = argv[++i]!; else no(`unknown argument ${JSON.stringify(a.slice(0, 40))}`); }
  for (const a of ["--settings", "--approval", "--home"]) if (!files[a]) no(`${a} FILE is missing: without written settings and an approval this robot does not start`);
  const s = read(files["--settings"]!, "settings"), settings = parseSettings(s.json), { until } = checkApproval(read(files["--approval"]!, "approval").json, settings, s.sha256, live, now);
  return { live, once: single, settings, sha256: s.sha256, until, home: readHome(read(files["--home"]!, "home").json, path.resolve(files["--home"]!), settings) };
}

/** What the chain has to say before the first beat. `power`: admin, guardian and pausers of the program. Says which robots have no key in the set (one that was taken out in haste: the others go on). */
export function checkSet(s: Settings, set: { nLive: number; params: { k: bigint; confCapBps: bigint; bandBps: bigint; maxAgeSecs: bigint; maxAgeSlots: bigint }; keys: { key: PublicKey; live: boolean }[] }, power: string[]): string[] {
  const live = set.keys.filter((k) => k.live).map((k) => k.key.toBase58()); if (live.some((k) => !s.robots.some((r) => r.key === k))) no("the set on the chain has other keys than the robots of the settings");
  if (set.params.k < CANON.kMin || set.params.k * 2n <= BigInt(set.nLive)) no("the set on the chain lets a minority of the robots make a price"); if (BigInt(s.policy.maxSpreadBps) > set.params.confCapBps) no("policy.maxSpreadBps is more than the set's confCapBps: the program would refuse what the rule allows");
  if (BigInt(s.policy.maxSpreadBps) > set.params.bandBps) no("policy.maxSpreadBps is more than the set's bandBps: in a fast hour the robots would not be taken for agreeing");
  // the readers take a price of 100 slots, and one robot that stops holds the feed back for the set's maxAgeSlots; then another has to see it and post
  if (set.params.maxAgeSlots > 80n) no("the set's maxAgeSlots is more than 80: whenever one robot stops the feed would be too old for its readers");
  if (BigInt(s.policy.maxAgeSec + s.policy.heartbeatSec) >= set.params.maxAgeSecs) no("policy.maxAgeSec and heartbeatSec together are not shorter than the set's maxAgeSecs: the feed would have holes"); if (s.robots.some((r) => power.includes(r.key))) no("a robot's key is also admin, guardian or pauser of the price program");
  return s.robots.filter((r) => !live.includes(r.key)).map((r) => r.name);
}
