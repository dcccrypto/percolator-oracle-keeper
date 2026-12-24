/**
 * lean-rewrite-portfolio.ts — opens a takeover portfolio of the keeper key on a stack with coreRules "rewrite-v1" and puts test USDC of that key into it.
 *
 *   node --import tsx/esm scripts/lean-rewrite-portfolio.ts --usd=2000 [--count=1] [--user] [--live]     prints one line for each on stdout: that is LIQ_PORTFOLIO_FILE
 *   --user: for the markets that users launched ("<address> user"). A portfolio serves one of the two classes
 *   env as for the keeper: LEAN_STACK_MANIFEST, LEAN_RPC_URL, LEAN_KEYPAIR, LEAN_CLUSTER (devnet | local; mainnet is refused)
 * Default is dry: it says what it would do and what is missing. A portfolio has 8 places, so one of them serves takeovers in 8 markets at a time, on one side of each: two for each market of the manifest are best, because
 * a portfolio with a position whose price is old (a paused market) takes nothing over anywhere.
 */
import * as fs from "node:fs";
import { Keypair, PublicKey, Transaction, type Connection } from "@solana/web3.js";
import { parseLeanCluster } from "../src/lean/config.ts";
import { assertManifestForCluster, loadKeypairFile } from "../src/lean/mainnet-guard.ts";
import { assertBootCluster, buildLeanRpc } from "../src/lean/rpc.ts";
import { loadRewriteConfig } from "../src/lean/rewrite/config.ts";
import * as core from "../src/lean/rewrite/vendor/core2/index.ts";

const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), say = (s: string) => console.error(s);
const need = (n: string) => { const v = process.env[n]?.trim(); if (!v) throw new Error(`${n} is required`); return v; };
const arg = (n: string, def?: string) => { const v = process.argv.slice(2).find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? def; if (v === undefined || !/^\d+$/.test(v)) throw new Error(`--${n}=N is required (a whole number)`); return Number(v); };

/** Sends once and asks for the status over HTTP: the shared gateway serves no websocket, so web3.js's own confirmation calls a landed transaction expired. */
async function sendAndPoll(conn: Connection, tx: Transaction, signers: Keypair[]): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed"); tx.recentBlockhash = blockhash; tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  const raw = tx.serialize(), sig = await conn.sendRawTransaction(raw); say(`sent ${sig}`);
  for (let n = 0; ; n++) {
    await new Promise((r) => setTimeout(r, 2500));
    const over = (await conn.getBlockHeight("confirmed").catch(() => 0)) > lastValidBlockHeight; // asked before the status, so "over and unknown" is final
    const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: over }).catch(() => null))?.value[0];
    if (st?.err) throw new Error(`${sig} failed: ${JSON.stringify(st.err)}`);
    if (st && st.confirmationStatus !== "processed") return sig;
    if (over && n > 0 && st === null) throw new Error(`${sig} expired and is not on chain`);
    if (!over && n % 3 === 2) await conn.sendRawTransaction(raw, { skipPreflight: true }).catch(() => undefined);
  }
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(need("LEAN_STACK_MANIFEST"), "utf8")), cfg = loadRewriteConfig(manifest, {}), cluster = parseLeanCluster(process.env.LEAN_CLUSTER, manifest.network); if (cluster === "mainnet") throw new Error("not on mainnet");
  const live = process.argv.includes("--live"), user = process.argv.includes("--user"), usd = arg("usd"), count = arg("count", "1"); if (count < 1 || count > 16) throw new Error("--count from 1 to 16"); for (const a of process.argv.slice(2)) if (!/^--(live|user|usd=\d+|count=\d+)$/.test(a)) throw new Error(`unknown: ${a}`);
  const check = assertManifestForCluster(cluster, manifest, "the manifest"), rpc = await buildLeanRpc({ cluster, primary: need("LEAN_RPC_URL"), env: { ...process.env, LEAN_RPC_FALLBACKS: process.env.LEAN_RPC_FALLBACKS || "off" }, log: say }); await assertBootCluster(rpc, cluster, check.genesis);
  const owner = loadKeypairFile(need("LEAN_KEYPAIR"), { cluster, what: "LEAN_KEYPAIR", warn: say }), mint = new PublicKey(manifest.mint), { percolator, dex } = cfg.pins, amount = BigInt(usd) * 1_000_000n;
  const source = PublicKey.findProgramAddressSync([owner.publicKey.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATA)[0], acc = await rpc.conn.getAccountInfo(source, "confirmed"), have = acc && acc.owner.equals(TOKEN) ? acc.data.readBigUInt64LE(64) : 0n, want = amount * BigInt(count);
  say(`${live ? "" : "DRY: "}${count} portfolio(s) for ${user ? "users' markets" : "the markets of the manifest"} of ${owner.publicKey.toBase58()} with ${usd} USDC each; its token account ${source.toBase58()} holds ${Number(have) / 1e6}`); if (have < want) throw new Error(`${Number(want - have) / 1e6} USDC are missing there`); if (!live) return;
  for (let i = 0; i < count; i++) {
    const p = Keypair.generate(), ixs = core.createPortfolioIxs(percolator, { dex, portfolio: p.publicKey, owner: owner.publicKey, payer: owner.publicKey });
    if (amount > 0n) ixs.push(core.depositCollateral(percolator, { dex, mint, vault: core.deriveDexVault(percolator, dex)[0], portfolio: p.publicKey, depositor: owner.publicKey, sourceToken: source, amount }));
    say(`${p.publicKey.toBase58()}: ${await sendAndPoll(rpc.conn, new Transaction().add(...ixs), [owner, p])}`); console.log(`${p.publicKey.toBase58()}${user ? " user" : ""}`);
  }
}
main().catch((e) => { say(`lean-rewrite-portfolio: ${e?.message ?? e}`); process.exit(1); });
