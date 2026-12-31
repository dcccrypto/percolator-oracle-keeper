/**
 * Three robots as they are run (three processes of src/lean-sol-pusher.ts with --live, each with its own files and key) sign and send to a local chain: the real push_feed.so in LiteSVM behind a small node on this machine.
 * What they ask outside is played by a server on this machine, too. Nothing leaves it.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import bs58 from "bs58";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { FailedTransactionMetadata, LiteSVM, Clock } from "litesvm";
import * as PF from "../rewrite/vendor/companions/pushfeed.js";
import { parseSettings, policyOf } from "./settings.ts";
import { answer, files, listen, NOW, poolAccounts } from "./testkit.ts";
import type { SourceId } from "./sources.ts";

/** PUSH_FEED_SO: another file of the program */
const ELF = process.env.PUSH_FEED_SO || path.join(import.meta.dirname, "../rewrite/e2e/programs/push_feed.so"), LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"), GENESIS = "LocaLchain1111111111111111111111111111111111", sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });

/** the chain: a slot is 400 ms of this machine's time. (Signatures are checked; the age of a blockhash is not: LiteSVM knows only the newest one) */
class Chain {
  readonly svm = new LiteSVM().withSigverify(true).withBlockhashCheck(false); readonly program = Keypair.generate().publicKey; readonly admin = Keypair.generate(); readonly set = Keypair.generate(); readonly feed = Keypair.generate(); readonly sent: { by: string; ok: boolean; cu: number; price: number }[] = [];
  private slot = 1_000; private readonly from = Date.now(); private readonly status = new Map<string, { slot: number; err: unknown }>();
  constructor() { this.tick(); this.put(this.admin.publicKey, Buffer.alloc(0), SystemProgram.programId, 1e12); const code = fs.readFileSync(ELF), pd = PublicKey.findProgramAddressSync([this.program.toBuffer()], LOADER)[0], d = Buffer.alloc(45 + code.length); d.writeUInt32LE(3, 0); d[12] = 1; this.admin.publicKey.toBuffer().copy(d, 13); code.copy(d, 45); this.put(pd, d, LOADER, 1e10); const p = Buffer.alloc(36); p.writeUInt32LE(2, 0); pd.toBuffer().copy(p, 4); this.put(this.program, p, LOADER, 1e7, true); }
  put(k: PublicKey, data: Buffer, owner: PublicKey, lamports: number, executable = false) { this.svm.setAccount({ address: k.toBase58(), data: new Uint8Array(data), executable, lamports: BigInt(lamports), programAddress: owner.toBase58(), space: BigInt(data.length) } as never); }
  get(k: string) { const a = this.svm.getAccount(k as never) as any; return !a || a.exists === false || a.lamports === 0n ? null : { data: Buffer.from(a.data), owner: String(a.programAddress), lamports: Number(a.lamports), executable: a.executable as boolean }; }
  tick() { this.slot = 1_000 + Math.floor((Date.now() - this.from) / 400); const c = this.svm.getClock(); this.svm.setClock(new Clock(BigInt(this.slot), c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, BigInt(Math.floor(Date.now() / 1_000)))); }
  private exec(messageBytes: Uint8Array, signatures: Record<string, Uint8Array>) { const r = this.svm.sendTransaction({ messageBytes, signatures } as never) as any, bad = r instanceof FailedTransactionMetadata, meta = bad ? (r as any).meta() : r; return { ok: !bad, text: bad ? String(r.toString()) : "", cu: Number(meta.computeUnitsConsumed()) }; }
  must(ixs: TransactionInstruction[], signers: Keypair[] = []) { const tx = new Transaction({ feePayer: this.admin.publicKey, recentBlockhash: String(this.svm.latestBlockhash()) }).add(...ixs); tx.sign(this.admin, ...signers); const r = this.exec(new Uint8Array(tx.serializeMessage()), Object.fromEntries(tx.signatures.map((s) => [s.publicKey.toBase58(), new Uint8Array(s.signature!)]))); assert.ok(r.ok, r.text); }
  make(robots: Keypair[], policyHash: Buffer, /** another guardian than a stranger */ guardian?: PublicKey) {
    const rent = (n: number) => Number(this.svm.minimumBalanceForRentExemption(BigInt(n))), create = (k: Keypair, space: number) => SystemProgram.createAccount({ fromPubkey: this.admin.publicKey, newAccountPubkey: k.publicKey, lamports: rent(space), space, programId: this.program }), some = () => Keypair.generate().publicKey;
    for (const r of robots) this.put(r.publicKey, Buffer.alloc(0), SystemProgram.programId, 1e9);
    this.must([PF.initRoot(this.program, { authority: this.admin.publicKey, admin: this.admin.publicKey, guardian: guardian ?? some(), pauser0: some(), pauser1: some(), addDelaySlots: 216_000n })]);
    this.must([create(this.set, PF.SET_SIZE), PF.initSet(this.program, { set: this.set.publicKey, admin: this.admin.publicKey, params: { ...PF.DEFAULT_PARAMS, bandBps: 100n, confCapBps: 100n }, keys: robots.map((r) => r.publicKey) })], [this.set]);
    this.must([create(this.feed, PF.FEED_SIZE), PF.initFeed(this.program, { feed: this.feed.publicKey, set: this.set.publicKey, admin: this.admin.publicKey, unitExp: -6, policyHash, capUsd: 1_000_000_000n })], [this.feed]);
  }
  read() { this.tick(); const f = PF.parseFeed(this.get(this.feed.publicKey.toBase58())!.data); return { price: Number(f.price) / 1e6, age: this.slot - Number(f.publishSlot), posts: f.posts.map((p) => Number(p.price) / 1e6) }; }
  /** the node */
  answer(body: string): unknown {
    const one = (q: any) => {
      this.tick(); const ctx = { slot: this.slot }, ok = (result: unknown) => ({ jsonrpc: "2.0", id: q.id, result });
      switch (q.method) {
        case "getGenesisHash": return ok(GENESIS);
        case "getMultipleAccounts": return ok({ context: ctx, value: q.params[0].map((k: string) => { const a = this.get(k); return a && { data: [a.data.toString("base64"), "base64"], owner: a.owner, lamports: a.lamports, executable: a.executable, rentEpoch: 0, space: a.data.length }; }) });
        case "getBalance": return ok({ context: ctx, value: this.get(q.params[0])?.lamports ?? 0 });
        case "getLatestBlockhash": this.svm.expireBlockhash(); return ok({ context: ctx, value: { blockhash: String(this.svm.latestBlockhash()), lastValidBlockHeight: this.slot + 150 } });
        case "getSignatureStatuses": return ok({ context: ctx, value: q.params[0].map((s: string) => { const x = this.status.get(s); return x ? { ...x, confirmations: 1, confirmationStatus: "confirmed" } : null; }) });
        case "sendTransaction": {
          const tx = VersionedTransaction.deserialize(Buffer.from(q.params[0], "base64")), m = tx.message, keys = m.staticAccountKeys, sig = bs58.encode(tx.signatures[0]!), post = m.compiledInstructions.at(-1)!;
          assert.deepEqual(m.compiledInstructions.map((i) => keys[i.programIdIndex]!.toBase58()), [ComputeBudgetProgram.programId, ComputeBudgetProgram.programId, this.program].map((k) => k.toBase58()));
          // it lands in a later slot than the one it was made in, as on every chain
          setTimeout(() => { this.tick(); const r = this.exec(m.serialize(), Object.fromEntries(tx.signatures.map((s, i) => [keys[i]!.toBase58(), s]))); this.sent.push({ by: keys[0]!.toBase58(), ok: r.ok, cu: r.cu, price: Number(Buffer.from(post.data).readBigUInt64LE(40)) / 1e6 }); this.status.set(sig, { slot: this.slot, err: r.ok ? null : { InstructionError: [2, "Custom"] } }); }, 500); return ok(sig);
        }
        default: return { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: `no ${q.method}` } };
      }
    };
    const j = JSON.parse(body); return Array.isArray(j) ? j.map(one) : one(j);
  }
}
test("three robots on a local chain with the real program: they agree, follow, outlive a source that lies, and say nothing when the sources part", { timeout: 110_000 }, async () => {
  const chain = new Chain(), keys = [0, 1, 2].map(() => Keypair.generate()), px: Record<SourceId, number | undefined> = { pools: 60, jupiter: 60, pyth: 60, coinbase: 60, kraken: 60, bitstamp: 60 }, all = (p: number) => { for (const k of Object.keys(px) as SourceId[]) px[k] = p; };
  const node = await listen((b) => chain.answer(b)), mainnet = await listen((b) => { const q = JSON.parse(b), a = px.pools === undefined ? {} : poolAccounts(px.pools, Math.floor(Date.now() / 1_000)); return px.pools === undefined ? undefined : { jsonrpc: "2.0", id: q.id, result: { context: { slot: 5 }, value: q.params[0].map((k: string) => a[k] ?? null) } }; }), out: Record<string, { url: string; close(): void }> = {};
  for (const id of ["jupiter", "pyth", "coinbase", "kraken", "bitstamp"] as const) out[id] = await listen(() => (px[id] === undefined ? undefined : answer(id, px[id]!, Date.now(), Math.floor(Date.now() / 400))));
  const hosts = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.url])), settings = (x: any) => { Object.assign(x, { cluster: "local", genesisHash: GENESIS, program: chain.program.toBase58(), set: chain.set.publicKey.toBase58(), feed: chain.feed.publicKey.toBase58(), tickMs: 1_000 }); x.policy.moveBps = 5; x.policy.heartbeatSec = 4; };
  const homes = keys.map((_, robot) => files({ keys, robot, settings, home: (h) => { h.rpc = [{ url: `${node.url}/` }]; h.poolsNode = { url: `${mainnet.url}/` }; h.hosts = hosts; h.healthFile = "health.json"; h.archiveDir = "archive"; } }));
  chain.make(keys, policyOf(parseSettings(homes[0]!.settings)).hash);
  const logs = ["", "", ""], ps: ChildProcess[] = homes.map((h, i) => { const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-sol-pusher.ts", ...h.args, "--live"], { env: { PATH: process.env.PATH ?? "" } }); for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => { logs[i] += d; }); return p; });
  const until = async (what: string, f: () => boolean, ms = 25_000) => { for (const end = Date.now() + ms; !f(); await sleep(100)) assert.ok(Date.now() < end, `${what}: ${JSON.stringify(chain.read())}\n${logs.map((l) => l.split("\n").slice(-6).join("\n")).join("\n--\n")}`); }, near = (a: number, b: number) => Math.abs(a / b - 1) < 0.001;
  try {
    await until("a first price from all three", () => { const f = chain.read(); return near(f.price, 60) && f.posts.slice(0, 3).every((p) => near(p, 60)); }, 40_000);
    all(60.6); await until("they follow", () => near(chain.read().price, 60.6)); assert.equal(chain.read().age < 40, true);
    px.pools = 90; px.kraken = undefined; const from = chain.sent.length; await sleep(6_000); assert.ok(chain.sent.length > from + 3, "they go on"); assert.ok(chain.sent.slice(from).every((x) => near(x.price, 60.6)), "a pool that lies and an exchange that is away move nothing"); assert.ok(near(chain.read().price, 60.6));
    px.jupiter = px.pyth = 75; px.pools = 60.6; await sleep(3_000); const quiet = chain.sent.length; await sleep(6_000); assert.equal(chain.sent.length, quiet, "the oracles say one thing and the rest another: nobody posts"); assert.ok(near(chain.read().price, 60.6));
    all(60.7); await until("the price comes back", () => near(chain.read().price, 60.7)); assert.deepEqual(new Set(chain.sent.map((x) => x.by)), new Set(keys.map((k) => k.publicKey.toBase58()))); assert.ok(chain.sent.every((x) => x.ok));
    const health = () => JSON.parse(fs.readFileSync(path.join(homes[0]!.homeDir, "health.json"), "utf8")); await until("all six agree again", () => health().prices.agree.length === 6); const h = health(); assert.equal(h.dryRun, false); const mine = chain.sent.filter((x) => x.by === keys[0]!.publicKey.toBase58()).length; assert.ok(h.txLanded >= 3 && h.txLanded >= mine - 1, `${h.txLanded} of ${mine} seen to land`); assert.equal(h.txFailed, 0);
    const audit = fs.readdirSync(path.join(homes[0]!.homeDir, "archive")); assert.ok(audit.length > 0); const line = JSON.parse(fs.readFileSync(path.join(homes[0]!.homeDir, "archive", audit[0]!), "utf8").split("\n")[0]!); assert.ok(line.doc.markets[0].sources.some((s: any) => s.kind === "maker" && s.used));
    for (const l of [...logs, JSON.stringify(h)]) assert.ok(!/JUPKEY|PYTHKEY|RPCKEY/.test(l)); console.log(`# units of a Post: ${Math.max(...chain.sent.map((x) => x.cu))}; posts ${chain.sent.length}`);
  } finally { for (const p of ps) p.kill("SIGKILL"); for (const s of [node, mainnet, ...Object.values(out)]) s.close(); }
});
test("the robot as it starts: without --live it posts nothing, --once is one beat, it says that its approval ends and that its payer is low, and it refuses a node of another chain and a key that rules the program", { timeout: 110_000 }, async () => {
  const good = new Chain(), ruled = new Chain(), keys = [0, 1, 2].map(() => Keypair.generate()), DAY = 86_400_000;
  const nodes = [await listen((b) => good.answer(b)), await listen((b) => ruled.answer(b)), await listen((b) => { const q = JSON.parse(b); return q.method === "getGenesisHash" ? { jsonrpc: "2.0", id: q.id, result: "AnotherChain11111111111111111111111111111111" } : good.answer(b); })];
  const mainnet = await listen((b) => { const q = JSON.parse(b), a = poolAccounts(60, Math.floor(Date.now() / 1_000)); return { jsonrpc: "2.0", id: q.id, result: { context: { slot: 5 }, value: q.params[0].map((k: string) => a[k] ?? null) } }; }), out: Record<string, { url: string; close(): void }> = {};
  for (const id of ["jupiter", "pyth", "coinbase", "kraken", "bitstamp"] as const) out[id] = await listen(() => answer(id, 60, Date.now(), Math.floor(Date.now() / 400)));
  const hosts = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.url]));
  const robot = (chain: Chain, node: number, mode: "dry" | "live") => files({ keys, robot: 0, settings: (x) => { Object.assign(x, { cluster: "local", genesisHash: GENESIS, program: chain.program.toBase58(), set: chain.set.publicKey.toBase58(), feed: chain.feed.publicKey.toBase58(), tickMs: 1_000, lowBalanceSol: 2 }); }, approval: (a) => { a.mode = mode; a.until = new Date(NOW + 3 * DAY).toISOString().slice(0, 10); }, home: (h) => { h.rpc = [{ url: `${nodes[node]!.url}/` }]; h.poolsNode = { url: `${mainnet.url}/` }; h.hosts = hosts; h.healthFile = "health.json"; } });
  const dry = robot(good, 0, "dry"), far = robot(good, 2, "live"), ruler = robot(ruled, 1, "live");
  good.make(keys, policyOf(parseSettings(dry.settings)).hash); ruled.make(keys, policyOf(parseSettings(ruler.settings)).hash, keys[0]!.publicKey);
  const run = (args: string[]) => new Promise<{ code: number | null; out: string }>((done) => { const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-sol-pusher.ts", ...args], { env: { PATH: process.env.PATH ?? "" } }); let text = ""; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { text += d; }); const t = setTimeout(() => p.kill("SIGKILL"), 60_000); p.on("close", (code) => { clearTimeout(t); done({ code, out: text }); }); });
  try {
    const [a, b, c] = await Promise.all([run([...dry.args, "--once"]), run([...far.args, "--live"]), run([...ruler.args, "--live"])]);
    assert.equal(a.code, 0, a.out); assert.match(a.out, /TICK once=true sent=0 batches=1/); assert.match(a.out, /kind=approval_ends/); assert.match(a.out, /kind=low_balance/);
    await sleep(1_500); assert.equal(good.sent.length, 0, "without --live nothing is sent");
    assert.equal(b.code, 1, b.out); assert.match(b.out, /does not report the expected genesis/);
    assert.equal(c.code, 1, c.out); assert.match(c.out, /admin, guardian or pauser/);
  } finally { for (const s of [...nodes, mainnet, ...Object.values(out)]) s.close(); }
});
