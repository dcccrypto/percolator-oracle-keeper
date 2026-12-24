/**
 * rewrite/e2e/stack-run.ts — the keeper as it is installed (scripts/lean-rewrite.sh, its own process, a real RPC) against a stack that the deploy scripts put on a LOCAL surfpool. Not part of `npm test`: it needs that stack.
 *
 *   STACK_RPC=http://127.0.0.1:PORT STACK_MANIFEST=…/stack-manifest.public.json STACK_KEYS=…/keys (test keys of that local stack) RUN_DIR=<empty folder> node --import tsx/esm src/lean/rewrite/e2e/stack-run.ts
 *   JOURNEY="<command>"   optional: a command that launches a market and trades in it (the deploy scripts' journey2)
 * It posts the prices (surfnet_setAccount, every 4 s), opens a 9x long in BTC and SOL against a short, lets BTC fall 14 %, and expects: every market fresh, the long taken over with money left, the short paid,
 * a market launched meanwhile served, a killed keeper started again, the vault exact.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, type TransactionInstruction } from "@solana/web3.js";
import * as core from "../vendor/core2/index.js";
import { readMarket, readPortfolio } from "../core.js";
import { loadRewriteConfig } from "../config.js";

const env = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is required`); return v; };
const RPC = env("STACK_RPC"), KEYS = env("STACK_KEYS"), DIR = path.resolve(env("RUN_DIR")), MANIFEST = path.resolve(env("STACK_MANIFEST")); assert.match(RPC, /^http:\/\/127\.0\.0\.1:/);
const m = JSON.parse(fs.readFileSync(MANIFEST, "utf8")); assert.equal(m.network, "local");
const conn = new Connection(RPC, "confirmed"), cfg = loadRewriteConfig(m, {}), P = cfg.pins.percolator, dex = cfg.pins.dex, mint = new PublicKey(m.mint), vault = core.deriveDexVault(P, dex)[0], U = 1_000_000n;
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
const load = (n: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(KEYS, `${n}.json`), "utf8")))), funder = load("funder"), t0 = Date.now(), say = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s] ${s}`), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const raw = async (method: string, params: unknown[]) => { const r: any = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`); return r.result; };
const send = (ixs: TransactionInstruction[], signers: Keypair[] = []) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [funder, ...signers], { commitment: "confirmed" });
const data = async (k: PublicKey) => { const a = await conn.getAccountInfo(k, "confirmed"); if (!a) throw new Error(`no account ${k.toBase58()}`); return a.data; }, M = async (k: PublicKey) => readMarket(k, await data(k)), F = async (k: PublicKey) => readPortfolio(k, await data(k));
const ata = (o: PublicKey) => PublicKey.findProgramAddressSync([o.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATA)[0];
const mintTo = (o: PublicKey, amount: bigint): TransactionInstruction[] => { const d = Buffer.alloc(9); d[0] = 7; d.writeBigUInt64LE(amount, 1); const w = (pubkey: PublicKey, isWritable = true, isSigner = false) => ({ pubkey, isWritable, isSigner });
  return [{ programId: ATA, keys: [w(funder.publicKey, true, true), w(ata(o)), w(o, false), w(mint, false), w(SystemProgram.programId, false), w(TOKEN, false)], data: Buffer.from([1]) }, { programId: TOKEN, keys: [w(mint), w(ata(o)), w(funder.publicKey, false, true)], data: d }] as TransactionInstruction[]; };

// ---- prices, as a pusher would post them
const price: Record<string, bigint> = { BTC: 100_000n * U, SOL: 150n * U, ETH: 3_500n * U };
async function post(sym: string) {
  const f = m.pythFeeds[sym], c = await data(CLOCK), slot = c.readBigUInt64LE(0), unix = c.readBigInt64LE(32), b = Buffer.alloc(134), v = price[sym] * 100n; b.writeBigUInt64LE(0xcdf47e9d6323f122n, 0); new PublicKey(f.pda).toBuffer().copy(b, 8); b[40] = 1; Buffer.from(f.feedId, "hex").copy(b, 41);
  b.writeBigInt64LE(v, 73); b.writeBigUInt64LE(v / 2_500n, 81); b.writeInt32LE(-8, 89); b.writeBigInt64LE(unix, 93); b.writeBigInt64LE(unix - 1n, 101); b.writeBigInt64LE(v, 109); b.writeBigUInt64LE(v / 2_500n, 117); b.writeBigUInt64LE(slot - 1n, 125);
  await raw("surfnet_setAccount", [f.pda, { lamports: 10_000_000, owner: m.pythReceiver, data: b.toString("hex") }]);
}
let feeding = true; const feeder = (async () => { for (const s of Object.keys(price)) { const v = (await M(new PublicKey(m.markets[s].market))).markPrice; if (v > 0n) price[s] = v; } // a second run goes on from the prices of the first
  while (feeding) { for (const s of Object.keys(price)) await post(s).catch((e) => say(`feed ${s}: ${e.message}`)); await sleep(4_000); } })();
const until = async (what: string, secs: number, f: () => Promise<boolean>) => { const end = Date.now() + secs * 1000, from = Date.now(); for (;;) { if (await f().catch(() => false)) { say(`${what}: after ${((Date.now() - from) / 1000).toFixed(1)} s`); return; } if (Date.now() > end) throw new Error(`not in ${secs} s: ${what}`); await sleep(500); } };

async function trader(kp: Keypair, usd: bigint) { const p = Keypair.generate(); await send([...mintTo(funder.publicKey, usd * U), ...core.createPortfolioIxs(P, { dex, portfolio: p.publicKey, owner: kp.publicKey, payer: funder.publicKey }), core.depositCollateral(P, { dex, mint, vault, portfolio: p.publicKey, depositor: funder.publicKey, sourceToken: ata(funder.publicKey), amount: usd * U })], [p, kp]); return { kp, pfl: p.publicKey }; }
async function trade(sym: string, buyer: Awaited<ReturnType<typeof trader>>, seller: typeof buyer, usd: bigint) {
  const market = new PublicKey(m.markets[sym].market), mk = await M(market), a = await F(buyer.pfl), b = await F(seller.pfl), qty = (usd * U * U) / mk.markPrice, all = new Map([...core.marketsOf(a), ...core.marketsOf(b), { market, marketId: mk.marketId }].map((x) => [x.market.toBase58(), x])), list = [...all.values()].sort((x, y) => (x.marketId < y.marketId ? -1 : 1));
  const fresh = (p: typeof a) => (p.legs.length ? [core.refreshPortfolio(P, { dex, portfolio: new PublicKey(p.key), markets: core.marketsOf(p).map((x) => x.market) })] : []);
  await send([...fresh(a), ...fresh(b), core.trade(P, { dex, buyerPortfolio: buyer.pfl, sellerPortfolio: seller.pfl, buyer: buyer.kp.publicKey, seller: seller.kp.publicKey, orders: list.map((x) => ({ market: x.market, qty: x.market.equals(market) ? qty : 0n })) })], [buyer.kp, seller.kp]);
}
const conserved = async () => { const all = await conn.getProgramAccounts(P, "confirmed"); let sum = 0n; for (const { pubkey, account: a } of all) if (a.data.length === core.PORTFOLIO_SIZE) { const p = readPortfolio(pubkey, a.data); sum += p.capital + p.totalLockedMm; } else if (a.data.length === core.MARKET_SIZE) { const x = readMarket(pubkey, a.data); sum += x.realizedPool + x.insurance + x.rewardAccrued + x.buffer; } return (await data(vault)).readBigUInt64LE(64) - sum; };

async function main() {
  fs.mkdirSync(DIR, { recursive: true }); const keeper = Keypair.generate(), keyFile = path.join(DIR, "keeper.json"), svc = path.join(DIR, "svc"), health = () => JSON.parse(fs.readFileSync(path.join(svc, "run/health-keeper.json"), "utf8")).health, log = () => fs.readFileSync(path.join(svc, "logs/keeper.log"), "utf8");
  fs.writeFileSync(keyFile, JSON.stringify([...keeper.secretKey]), { mode: 0o600 }); await send([SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: keeper.publicKey, lamports: 2e9 }), ...mintTo(keeper.publicKey, 20_000n * U)]);
  const E = { ...process.env, SVC_DIR: svc, LEAN_STACK_MANIFEST: MANIFEST, LEAN_KEYPAIR: keyFile, LEAN_RPC_URL: RPC, LEAN_CLUSTER: "local", LEAN_RPC_PER_MIN: process.env.LEAN_RPC_PER_MIN ?? "120", LIQ_PORTFOLIO_FILE: path.join(DIR, "takeover-portfolios.txt") };
  const made = spawnSync("node", ["--import", "tsx/esm", "scripts/lean-rewrite-portfolio.ts", "--usd=5000", "--count=2", "--live"], { env: E, encoding: "utf8" }); assert.equal(made.status, 0, made.stderr); fs.writeFileSync(E.LIQ_PORTFOLIO_FILE, `# takeover portfolios\n${made.stdout}`); say(`takeover portfolios ${made.stdout.trim().split("\n").join(" ")}`);
  const service = spawn("bash", ["scripts/lean-rewrite.sh"], { env: E, stdio: "inherit" }), official = Object.entries(m.markets as Record<string, any>).map(([s, x]) => ({ s, k: new PublicKey(x.market) }));
  try {
    const age = async (k: PublicKey) => Number(BigInt(await conn.getSlot("confirmed")) - (await M(k)).lastOracleSlot);
    await until("all markets of the manifest have a young price", 90, async () => (await Promise.all(official.map(({ k }) => age(k)))).every((a) => a < 300)); await sleep(8_000);
    const second = spawnSync("bash", ["scripts/lean-rewrite.sh"], { env: E, encoding: "utf8" }); assert.equal(second.status, 1); assert.match(second.stdout, /already running/); say("a second instance on the same folder is refused");
    const long = await trader(Keypair.generate(), 1_000n), short = await trader(Keypair.generate(), 20_000n); await trade("BTC", long, short, 6_000n); await trade("SOL", long, short, 2_500n); say("a trader with 1000 USDC is long 6000 BTC and 2500 SOL against a short");
    let journey: Promise<number | null> | null = null; if (process.env.JOURNEY) { const out = fs.openSync(path.join(DIR, "journey.log"), "w"), j = spawn("bash", ["-c", process.env.JOURNEY], { stdio: ["ignore", out, out] }); journey = new Promise((r) => j.on("exit", r)); }
    // 14 % in 2 minutes
    const fall = (price.BTC * 35n) / 10_000n;
    for (let i = 0; i < 40; i++) { price.BTC -= fall; await post("BTC"); await sleep(3_000); } const h1 = health(); say(`feed at ${price.BTC / U}, mark at ${(await M(official.find((o) => o.s === "BTC")!.k)).markPrice / U}; health ${h1.code} ${h1.reasons.join("; ")}`);
    const pid = spawnSync("pgrep", ["-P", String(service.pid)], { encoding: "utf8" }).stdout.trim().split("\n").map(Number).find((p) => /lean-keeper\.ts/.test(spawnSync("ps", ["-p", String(p), "-o", "command="], { encoding: "utf8" }).stdout)); assert.ok(pid); process.kill(pid, "SIGKILL"); const starts = log().split("rewrite keeper \"").length; say(`keeper process ${pid} killed`);
    await until("the service started it again", 60, async () => log().split("rewrite keeper \"").length > starts);
    await until("the long was taken over", 900, async () => health().takeovers.landed > 0);
    await until("the mark reached the feed", 600, async () => { const x = (await M(official.find((o) => o.s === "BTC")!.k)).markPrice, d = x > price.BTC ? x - price.BTC : price.BTC - x; return d * 10_000n < price.BTC * 12n; }); await sleep(10_000);
    const l = await F(long.pfl), s = await F(short.pfl), h = health(); say(`long: ${l.legs.length} places, ${Number(l.capital + l.totalLockedMm) / 1e6} USDC; short: ${s.legs.length} places, ${Number(s.capital + s.totalLockedMm) / 1e6} USDC`); say(`health ${JSON.stringify(h)}`);
    if (journey) { say(`journey ended with ${await journey}`); await sleep(5_000); }
    const mine = await Promise.all(made.stdout.trim().split("\n").map((k) => F(new PublicKey(k)))); say(`takeover portfolios: ${mine.map((p) => `${p.legs.length} places, ${Number(p.capital + p.totalLockedMm) / 1e6} USDC`).join(" | ")}`);
    const left = await conserved(); say(`vault minus books: ${left}`); assert.equal(left, 0n); assert.ok(mine.some((p) => p.legs.length > 0)); for (const { s: n, k } of official) { const x = await M(k); assert.equal(x.status, 0, `${n} is still open`); assert.ok(await age(k) < 300, n); } assert.ok(l.capital + l.totalLockedMm > 0n); assert.ok(s.capital + s.totalLockedMm > 20_000n * U);
  } finally { service.kill("SIGTERM"); await new Promise((r) => service.on("exit", r)); feeding = false; await feeder; }
  assert.ok(!fs.existsSync(path.join(svc, "run/lock"))); say("PASS");
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
