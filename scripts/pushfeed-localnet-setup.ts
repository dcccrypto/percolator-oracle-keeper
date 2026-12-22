/**
 * PushFeed LOCALNET setup (surfpool offline / local validator only). InitRoot, one set per class (params of leanmig/lanes/pushfeed-build/devnet/sets.json), one feed per market,
 * with the pusher policies of config/pushfeed/devnet/<set> re-issued for the new feed addresses. Refuses any RPC that is not on 127.0.0.1 / localhost, and any devnet / mainnet genesis.
 * Env: LN_RPC (http://127.0.0.1:PORT), LN_PROGRAM (deployed PushFeed program id), LN_FUNDER (key file = upgrade authority, pays), LN_OUT (output dir; keys + policies + manifest.json are written here, key files mode 600), LN_PUSHERS (default 3).
 * Run: npx tsx scripts/pushfeed-localnet-setup.ts
 */
import fs from "node:fs";
import path from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as pf from "../src/lean/pushfeed/client.ts";
import { loadPolicy } from "../src/lean/pushfeed/policy.ts";
import { GENESIS_HASH } from "../src/rpc-failover.ts";

const need = (n: string) => { const v = process.env[n]; if (!v) { console.error(`${n} is required`); process.exit(2); } return v; };
const url = need("LN_RPC");
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(url)) { console.error("refusing: LN_RPC must be http://127.0.0.1:PORT or http://localhost:PORT"); process.exit(2); }
const conn = new Connection(url, "confirmed");
const PROG = new PublicKey(need("LN_PROGRAM"));
const OUT = need("LN_OUT"), N = Number(process.env.LN_PUSHERS ?? 3);
const loadKey = (f: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
fs.mkdirSync(path.join(OUT, "keys"), { recursive: true, mode: 0o700 });
const key = (name: string): Keypair => { // created on first use, never printed
  const f = path.join(OUT, "keys", `${name}.json`);
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  return loadKey(f);
};
const send = (ixs: any[], signers: Keypair[]) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" });
const SETS: Record<string, { k: bigint; maxAgeSlots: bigint; maxAgeSecs: bigint; maxFutureSecs: bigint; bandBps: bigint; confCapBps: bigint }> = {
  major: { k: 2n, maxAgeSlots: 75n, maxAgeSecs: 30n, maxFutureSecs: 10n, bandBps: 50n, confCapBps: 50n },
  longtail: { k: 2n, maxAgeSlots: 75n, maxAgeSecs: 30n, maxFutureSecs: 10n, bandBps: 100n, confCapBps: 100n },
};

async function main() {
  const g = await conn.getGenesisHash();
  if (g === GENESIS_HASH.devnet || g === GENESIS_HASH.mainnet) throw new Error("refusing: this is devnet / mainnet");
  const funder = loadKey(need("LN_FUNDER")), admin = key("admin"), guardian = key("guardian"), p0 = key("pauser0"), p1 = key("pauser1");
  const pushers = Array.from({ length: N }, (_, i) => key(`pusher-${i}`));
  const out: any = { genesis: g, program: PROG.toBase58(), sets: {}, feeds: {}, pushers: pushers.map((p) => p.publicKey.toBase58()) };
  await send([SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: admin.publicKey, lamports: 1_000_000_000 })], [funder]);
  for (const p of pushers) await send([SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: p.publicKey, lamports: 5_000_000_000 })], [funder]);
  await send([pf.initRoot(PROG, { authority: funder.publicKey, admin: admin.publicKey, guardian: guardian.publicKey, pauser0: p0.publicKey, pauser1: p1.publicKey, addDelaySlots: 216_000n })], [funder]);
  const polRoot = path.join(OUT, "policies");
  for (const [name, params] of Object.entries(SETS)) {
    const set = Keypair.generate();
    await send([
      SystemProgram.createAccount({ fromPubkey: funder.publicKey, newAccountPubkey: set.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(pf.SET_SIZE), space: pf.SET_SIZE, programId: PROG }),
      pf.initSet(PROG, { set: set.publicKey, admin: admin.publicKey, keys: pushers.map((p) => p.publicKey), params }),
    ], [funder, set, admin]);
    out.sets[name] = { address: set.publicKey.toBase58() };
    const tdir = path.join(import.meta.dirname, "..", "config", "pushfeed", "devnet", name), odir = path.join(polRoot, name);
    fs.mkdirSync(odir, { recursive: true });
    for (const f of fs.readdirSync(tdir).filter((x) => x.endsWith(".json"))) {
      const feed = Keypair.generate(); // the feed address is part of the policy
      const lp = loadPolicy({ ...JSON.parse(fs.readFileSync(path.join(tdir, f), "utf8")), feed: feed.publicKey.toBase58() });
      await send([
        SystemProgram.createAccount({ fromPubkey: funder.publicKey, newAccountPubkey: feed.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(pf.FEED_SIZE), space: pf.FEED_SIZE, programId: PROG }),
        pf.initFeed(PROG, { feed: feed.publicKey, set: set.publicKey, admin: admin.publicKey, unitExp: lp.policy.unitExp, policyHash: lp.hash }),
      ], [funder, feed, admin]);
      fs.writeFileSync(path.join(odir, f), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(tdir, f), "utf8")), feed: feed.publicKey.toBase58() }, null, 2));
      out.feeds[lp.policy.market] = { address: feed.publicKey.toBase58(), set: name, policyHash: lp.hashHex };
    }
  }
  fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(out, null, 2));
  console.log(`localnet ready: program ${out.program}, sets ${Object.keys(out.sets).join(",")}, feeds ${Object.keys(out.feeds).join(",")}`);
}
main().catch((e) => { console.error(String(e?.stack ?? e).slice(0, 2000)); process.exit(1); });
