/** scene.mts : what the browser rows ask about the chain (:9190). Run from the keeper folder (its vendored clients). Reads with commitment "confirmed"; /fund gives a fresh test wallet money of this local chain.
 *  /health /fund?wallet= /pos?wallet= /wishes?wallet=&since=SLOT */
import fs from "node:fs"; import http from "node:http"; import { createRequire } from "node:module"; import { pathToFileURL } from "node:url";
const K = process.env.KEEPER!, H = process.env.HERE!, W = process.env.WORK!, req = createRequire(`${K}/x.js`);
const { Connection, PublicKey, Keypair, Transaction, TransactionInstruction, SystemProgram, sendAndConfirmTransaction } = req("@solana/web3.js");
const load = (f: string) => import(pathToFileURL(`${K}/src/lean/rewrite/vendor/${f}`).href), core: any = await load("core2/index.ts"), ord: any = await load("companions/orders.ts");
const man = JSON.parse(fs.readFileSync(`${H}/manifest.json`, "utf8")), row = JSON.parse(fs.readFileSync(`${H}/market.json`, "utf8")), pk = (s: string) => new PublicKey(s);
const p: any = Object.fromEntries(Object.entries(row.pool).map(([k, v]) => [k, pk(v as string)])), c = new Connection("http://127.0.0.1:9100", "confirmed");
const kp = (n: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(`${W}/keys/${n}.json`, "utf8")))), admin = kp("admin");
const TOKEN = pk("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), ATAP = pk("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"), mint = pk(man.mint), m = (pubkey: any, isSigner = false, isWritable = true) => ({ pubkey, isSigner, isWritable });
const names = new Map(["pusher-0", "pusher-1", "pusher-2", "saver", "helper", "wishes"].map((n) => [kp(n).publicKey.toBase58(), n]));
async function bal(wallet: any) {
  const ata = PublicKey.findProgramAddressSync([wallet.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATAP)[0];
  return { usdc: Number((await c.getTokenAccountBalance(ata, "confirmed")).value.amount) / 1e6 };
}
async function fund(wallet: any) {
  await c.confirmTransaction(await c.requestAirdrop(wallet, 2_000_000_000), "confirmed");
  const ata = PublicKey.findProgramAddressSync([wallet.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATAP)[0], d = Buffer.alloc(9); d[0] = 7; d.writeBigUInt64LE(2_500_000_000n, 1);
  await sendAndConfirmTransaction(c, new Transaction().add(new TransactionInstruction({ programId: ATAP, data: Buffer.from([1]), keys: [m(admin.publicKey, true), m(ata), m(wallet, false, false), m(mint, false, false), m(SystemProgram.programId, false, false), m(TOKEN, false, false)] }),
    new TransactionInstruction({ programId: TOKEN, data: d, keys: [m(mint), m(ata), m(admin.publicKey, true, false)] })), [admin], { commitment: "confirmed" });
  return { ok: true };
}
async function pos(wallet: any) {
  const seat = ord.deriveSeat(p.program, p.cfg, wallet)[0], g = await c.getMultipleAccountsInfoAndContext([seat, p.market]), mk = core.parseMarket(g.value[1].data);
  const base = { slot: g.context.slot, mark: Number(mk.markPrice), markAge: g.context.slot - Number(mk.lastOracleSlot), seat: seat.toBase58() };
  if (!g.value[0]) return { ...base, has: false, open: false, asked: false };
  const st = ord.parseSeat(p, wallet, seat, g.value[0]), a = await c.getAccountInfo(st.portfolio), leg = a ? core.parsePortfolio(a.data).legs.find((l: any) => l.side !== 0) : null;
  return { ...base, has: true, open: !!leg, asked: !!st.asked };
}
/** every transaction on the seat since a slot: who paid, which ops of our programs, did it fail */
async function wishes(wallet: any, since: number) {
  const seat = ord.deriveSeat(p.program, p.cfg, wallet)[0], out: any[] = [], ids = new Map(Object.entries(man.programs).map(([n, x]: any) => [x.id, n]));
  for (const s of await c.getSignaturesForAddress(seat, { limit: 30 }, "confirmed")) {
    if (s.slot < since) continue; const t = await c.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }); if (!t) continue; const ks = t.transaction.message.staticAccountKeys, who = ks[0].toBase58();
    const ops = t.transaction.message.compiledInstructions.flatMap((q: any) => { const n = ids.get(ks[q.programIdIndex]?.toBase58()); return n ? [`${n}:${q.data[0]}`] : []; });
    out.push({ slot: s.slot, payer: names.get(who) ?? (who === wallet.toBase58() ? "the wallet" : who.slice(0, 8)), ops, err: s.err ? JSON.stringify(s.err) : null });
  }
  return out.reverse();
}
/** the token's announcement, as a launcher of a feed writes it: a copy of accounts carries no history. Anyone may write it; it counts because the feed account holds its hash */
async function announce() {
  const feeds = JSON.parse(fs.readFileSync(`${H}/feeds.json`, "utf8")).feeds, set = pk(man.singletons.pushSet), log = PublicKey.findProgramAddressSync([Buffer.from("percolator-feed-log"), set.toBuffer()], pk(man.programs.push_feed.id))[0];
  for (const f of feeds) {
    const carry = SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: admin.publicKey, lamports: 0 }); carry.keys.push(m(log, false, false));
    await sendAndConfirmTransaction(c, new Transaction().add(carry, new TransactionInstruction({ programId: pk("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from(JSON.stringify(f.event)) })), [admin], { commitment: "confirmed" });
  }
  console.log(`announced ${feeds.length} token`);
}
await announce();
http.createServer(async (q, s) => {
  const u = new URL(q.url!, "http://x"), w = u.searchParams.get("wallet"); s.setHeader("content-type", "application/json");
  try {
    const r = u.pathname === "/fund" ? await fund(pk(w!)) : u.pathname === "/bal" ? await bal(pk(w!)) : u.pathname === "/pos" ? await pos(pk(w!)) : u.pathname === "/wishes" ? await wishes(pk(w!), Number(u.searchParams.get("since") ?? 0)) : { slot: await c.getSlot("confirmed"), mark: await (async () => { const a = await c.getAccountInfoAndContext(p.market); const mk = core.parseMarket(a.value.data); return { price: Number(mk.markPrice), age: a.context.slot - Number(mk.lastOracleSlot) }; })() };
    s.end(JSON.stringify(r));
  } catch (e: any) { s.writeHead(500); s.end(JSON.stringify({ error: String(e?.message ?? e).slice(0, 300) })); }
}).listen(9190, "127.0.0.1", () => console.log("scene up"));
