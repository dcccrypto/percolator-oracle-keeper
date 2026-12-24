/**
 * rewrite/e2e/stack.ts — what the runs against a deployed local stack share (stack-run.ts: the duties, stack-rates.ts: the requests, stack-pause.ts: two paused markets while a BTC trader goes under): prices as a pusher posts them, traders, and the keeper as it is
 * installed (scripts/lean-rewrite.sh, its own process). Local only: test keys of that stack, a surfpool on 127.0.0.1.
 *
 *   STACK_RPC=http://127.0.0.1:PORT        the local node (prices, traders, the judge)      KEEPER_RPC   what the keeper is given, default STACK_RPC (a copy of the gateway, to run it on a small budget)
 *   STACK_MANIFEST=…/stack-manifest.public.json      STACK_KEYS=…/keys      RUN_DIR=<empty folder>      LEAN_RPC_PER_MIN   as for the keeper
 */
import * as fs from "node:fs";
import * as path from "node:path";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, type TransactionInstruction } from "@solana/web3.js";
import * as core from "../vendor/core2/index.js";
import { readMarket, readPortfolio, type Pfl } from "../core.js";
import { loadRewriteConfig } from "../config.js";

const env = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is required`); return v; };
const RPC = env("STACK_RPC"), KEYS = env("STACK_KEYS"); export const KEEPER_RPC = process.env.KEEPER_RPC || RPC, DIR = path.resolve(env("RUN_DIR")), MANIFEST = path.resolve(env("STACK_MANIFEST")); for (const u of [RPC, KEEPER_RPC]) assert.match(u, /^http:\/\/127\.0\.0\.1:/); assert.ok(!/:8821/.test(KEEPER_RPC), "never the live gateway");
export const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8")); assert.equal(manifest.network, "local"); fs.mkdirSync(DIR, { recursive: true });
export const conn = new Connection(RPC, "confirmed"), cfg = loadRewriteConfig(manifest, {}), U = 1_000_000n, P = cfg.pins.percolator, dex = cfg.pins.dex;
const mint = new PublicKey(manifest.mint), vault = core.deriveDexVault(P, dex)[0], TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
export const load = (n: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(KEYS, `${n}.json`), "utf8")))), funder = load("funder");
const t0 = Date.now(); export const say = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s] ${s}`), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const raw = async (method: string, params: unknown[]) => { const r: any = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`); return r.result; };
export const send = (ixs: TransactionInstruction[], signers: Keypair[] = []) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [funder, ...signers.filter((k) => !k.publicKey.equals(funder.publicKey))], { commitment: "confirmed" });
export const data = async (k: PublicKey) => { const a = await conn.getAccountInfo(k, "confirmed"); if (!a) throw new Error(`no account ${k.toBase58()}`); return a.data; }, M = async (k: PublicKey) => readMarket(k, await data(k)), F = async (k: PublicKey) => readPortfolio(k, await data(k));
export const official: Record<string, PublicKey> = Object.fromEntries(Object.entries(manifest.markets as Record<string, any>).map(([s, x]) => [s, new PublicKey(x.market)]));
export const age = async (k: PublicKey) => Number(BigInt(await conn.getSlot("confirmed")) - (await M(k)).lastOracleSlot);
export const until = async (what: string, secs: number, f: () => Promise<boolean>) => { const from = Date.now(), end = from + secs * 1000; for (;;) { if (await f().catch(() => false)) { const s = (Date.now() - from) / 1000; say(`${what}: after ${s.toFixed(1)} s`); return s; } if (Date.now() > end) throw new Error(`not in ${secs} s: ${what}`); await sleep(400); } };

// ---- prices, as a pusher would post them: every 4 s, one of them can be stopped
export const price: Record<string, bigint> = { BTC: 100_000n * U, SOL: 150n * U, ETH: 3_500n * U }, silent = new Set<string>();
/** called before every post: how prices move */ export const motion: { f: () => void } = { f: () => undefined };
export async function post(sym: string) {
  const f = manifest.pythFeeds[sym], c = await data(CLOCK), slot = c.readBigUInt64LE(0), unix = c.readBigInt64LE(32), b = Buffer.alloc(134), v = price[sym] * 100n; b.writeBigUInt64LE(0xcdf47e9d6323f122n, 0); new PublicKey(f.pda).toBuffer().copy(b, 8); b[40] = 1; Buffer.from(f.feedId, "hex").copy(b, 41);
  b.writeBigInt64LE(v, 73); b.writeBigUInt64LE(v / 2_500n, 81); b.writeInt32LE(-8, 89); b.writeBigInt64LE(unix, 93); b.writeBigInt64LE(unix - 1n, 101); b.writeBigInt64LE(v, 109); b.writeBigUInt64LE(v / 2_500n, 117); b.writeBigUInt64LE(slot - 1n, 125);
  await raw("surfnet_setAccount", [f.pda, { lamports: 10_000_000, owner: manifest.pythReceiver, data: b.toString("hex") }]);
}
let feeding = true, feeder: Promise<void> | null = null;
/** goes on from the prices that the markets have */
export async function startFeeds() { for (const s of Object.keys(price)) { const v = (await M(official[s])).markPrice; if (v > 0n) price[s] = v; } for (const s of Object.keys(price)) await post(s); feeder = (async () => { while (feeding) { await sleep(4_000); motion.f(); for (const s of Object.keys(price)) if (!silent.has(s)) await post(s).catch((e) => say(`feed ${s}: ${e.message}`)); } })(); }
export async function stopFeeds() { feeding = false; await feeder; }
export const near = async (s: string, bps: bigint) => { const x = (await M(official[s])).markPrice, d = x > price[s] ? x - price[s] : price[s] - x; return d * 10_000n < price[s] * bps; };

// ---- people
const ata = (o: PublicKey) => PublicKey.findProgramAddressSync([o.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATA)[0];
export const mintTo = (o: PublicKey, amount: bigint): TransactionInstruction[] => { const d = Buffer.alloc(9); d[0] = 7; d.writeBigUInt64LE(amount, 1); const w = (pubkey: PublicKey, isWritable = true, isSigner = false) => ({ pubkey, isWritable, isSigner });
  return [{ programId: ATA, keys: [w(funder.publicKey, true, true), w(ata(o)), w(o, false), w(mint, false), w(SystemProgram.programId, false), w(TOKEN, false)], data: Buffer.from([1]) }, { programId: TOKEN, keys: [w(mint), w(ata(o)), w(funder.publicKey, false, true)], data: d }] as TransactionInstruction[]; };
export interface Trader { name: string; kp: Keypair; pfl: PublicKey }
export async function trader(name: string, usd: bigint): Promise<Trader> { const kp = Keypair.generate(), p = Keypair.generate(); await send([...mintTo(funder.publicKey, usd * U), ...core.createPortfolioIxs(P, { dex, portfolio: p.publicKey, owner: kp.publicKey, payer: funder.publicKey }), core.depositCollateral(P, { dex, mint, vault, portfolio: p.publicKey, depositor: funder.publicKey, sourceToken: ata(funder.publicKey), amount: usd * U })], [p, kp]); return { name, kp, pfl: p.publicKey }; }
export const refresh = (p: Pfl) => (p.legs.length ? [core.refreshPortfolio(P, { dex, portfolio: new PublicKey(p.key), markets: core.marketsOf(p).map((x) => x.market) })] : []);
/** `usd` at the mark, both refreshed before */
export async function trade(market: PublicKey, buyer: Trader, seller: Trader, usd: bigint) {
  const mk = await M(market), a = await F(buyer.pfl), b = await F(seller.pfl), qty = (usd * U * U) / mk.markPrice, all = new Map([...core.marketsOf(a), ...core.marketsOf(b), { market, marketId: mk.marketId }].map((x) => [x.market.toBase58(), x])), list = [...all.values()].sort((x, y) => (x.marketId < y.marketId ? -1 : 1));
  await send([...refresh(a), ...refresh(b), core.trade(P, { dex, buyerPortfolio: buyer.pfl, sellerPortfolio: seller.pfl, buyer: buyer.kp.publicKey, seller: seller.kp.publicKey, orders: list.map((x) => ({ market: x.market, qty: x.market.equals(market) ? qty : 0n })) })], [buyer.kp, seller.kp]);
}
/** what the vault has more than the books say */
export const conserved = async () => { const all = await conn.getProgramAccounts(P, "confirmed"); let sum = 0n; for (const { pubkey, account: a } of all) if (a.data.length === core.PORTFOLIO_SIZE) { const p = readPortfolio(pubkey, a.data); sum += p.capital + p.totalLockedMm; } else if (a.data.length === core.MARKET_SIZE) { const x = readMarket(pubkey, a.data); sum += x.realizedPool + x.insurance + x.rewardAccrued + x.buffer; } return (await data(vault)).readBigUInt64LE(64) - sum; };
export const shape = (p: Pfl) => p.legs.map((l) => `${l.market.toBase58().slice(0, 4)}:${l.side}:${l.rawBasis}`).join();

// ---- the keeper as it is installed
export class Service {
  readonly svc: string; readonly env: NodeJS.ProcessEnv; proc: ChildProcess | null = null;
  private constructor(name: string, e: NodeJS.ProcessEnv) { this.svc = path.join(DIR, name); this.env = { ...process.env, SVC_DIR: this.svc, LEAN_STACK_MANIFEST: MANIFEST, LEAN_RPC_URL: KEEPER_RPC, LEAN_CLUSTER: "local", ...e }; }
  /** `takers` portfolios for the manifest's markets and `users` for launched ones, `usd` in each */
  static async make(name: string, takers: number, usd = 5_000, users = 0): Promise<{ s: Service; takers: PublicKey[]; users: PublicKey[] }> {
    const key = Keypair.generate(), file = path.join(DIR, `${name}-key.json`), list = path.join(DIR, `${name}-takeover-portfolios.txt`); fs.writeFileSync(file, JSON.stringify([...key.secretKey]), { mode: 0o600 }); await send([SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: key.publicKey, lamports: 2e9 }), ...mintTo(key.publicKey, BigInt((takers + users) * usd) * U + U)]);
    const s = new Service(name, { LEAN_KEYPAIR: file, ...(takers + users ? { LIQ_PORTFOLIO_FILE: list } : {}) }); if (!takers && !users) return { s, takers: [], users: [] };
    const open = (n: number, ...more: string[]): string => { if (!n) return ""; const made = spawnSync("node", ["--import", "tsx/esm", "scripts/lean-rewrite-portfolio.ts", `--usd=${usd}`, `--count=${n}`, "--live", ...more], { env: { ...s.env, LEAN_RPC_URL: RPC }, encoding: "utf8" }); assert.equal(made.status, 0, made.stderr); return made.stdout; }, keys = (t: string) => t.trim().split("\n").filter(Boolean).map((l) => new PublicKey(l.split(" ")[0]));
    const a = open(takers), b = open(users, "--user"); fs.writeFileSync(list, `# takeover portfolios\n${a}${b}`); return { s, takers: keys(a), users: keys(b) };
  }
  start() { this.proc = spawn("bash", ["scripts/lean-rewrite.sh"], { env: this.env, stdio: "inherit" }); }
  again() { return spawnSync("bash", ["scripts/lean-rewrite.sh"], { env: this.env, encoding: "utf8" }); }
  async stop() { if (!this.proc) return; const p = this.proc; this.proc = null; p.kill("SIGTERM"); await new Promise((r) => p.on("exit", r)); assert.ok(!fs.existsSync(path.join(this.svc, "run/lock"))); }
  /** the keeper process itself */
  pid(): number { const p = spawnSync("pgrep", ["-P", String(this.proc!.pid)], { encoding: "utf8" }).stdout.trim().split("\n").map(Number).find((x) => /lean-keeper\.ts/.test(spawnSync("ps", ["-p", String(x), "-o", "command="], { encoding: "utf8" }).stdout)); assert.ok(p); return p; }
  health(): any { return JSON.parse(fs.readFileSync(path.join(this.svc, "run/health-keeper.json"), "utf8")).health; }
  log(): string { return fs.readFileSync(path.join(this.svc, "logs/keeper.log"), "utf8"); }
  lines(re: RegExp): string[] { return this.log().split("\n").filter((l) => re.test(l)); }
}
/** a command of the deploy scripts (journey2: a fresh wallet launches a market and trades in it) */
export function command(cmd: string, name: string): Promise<{ code: number | null; out: string }> { const file = path.join(DIR, `${name}.log`), out = fs.openSync(file, "w"), j = spawn("bash", ["-c", cmd], { stdio: ["ignore", out, out] }); return new Promise((r) => j.on("exit", (code) => r({ code, out: fs.readFileSync(file, "utf8") }))); }
