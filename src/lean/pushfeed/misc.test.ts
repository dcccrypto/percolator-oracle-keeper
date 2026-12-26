import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { DEVNET_GENESIS, EndpointRing, MAINNET_GENESIS, expectedGenesis, type PusherConn } from "./endpoints.ts";
import { parseConfig, readHermesKey, secretsOf } from "./config.ts";
import { chunk, ensureLut, LUT_EXTEND_CHUNK, lutMissing, lutPlan } from "./lut.ts";
import { errText, makeMasker, pfp } from "./log.ts";
import { feedAccount, setAccount, PROG, SET } from "./testkit.ts";
import { loadPolicy } from "./policy.ts";
import { PushFeedPusher } from "./pusher.ts";
import { SourceCache } from "./sources/cache.ts";
import { SourceHub } from "./sources/index.ts";
import { PoolReader } from "./sources/pool.ts";

const ROOT = path.join(import.meta.dirname, "..", "..", "..");

test("genesis: mainnet is refused outright (also as an override); devnet is the default", () => {
  assert.equal(expectedGenesis(undefined), DEVNET_GENESIS);
  assert.throws(() => expectedGenesis(MAINNET_GENESIS), /refusing to run on mainnet/);
  assert.equal(expectedGenesis("abc"), "abc");
});
test("the ring says at which slot a blockhash was read, when the node does", async () => {
  const ring = new EndpointRing(["https://a"], DEVNET_GENESIS, async () => DEVNET_GENESIS, () => ({ ...stub(), async getLatestBlockhashAndContext() { return { context: { slot: 77 }, value: { blockhash: "h", lastValidBlockHeight: 9 } }; } }));
  assert.deepEqual(await ring.getLatestBlockhash(), { blockhash: "h", lastValidBlockHeight: 9, slot: 77 });
});
const stub = (): PusherConn => ({ async getMultipleAccountsInfoAndContext() { throw new Error("down"); }, async getBalance(): Promise<number> { throw new Error("down"); }, async getLatestBlockhash() { throw new Error("x"); }, async sendRawTransaction() { throw new Error("x"); }, async getSignatureStatuses() { throw new Error("x"); } });
test("every RPC endpoint is checked at start: a fallback on mainnet (or unreachable) refuses the whole run", async () => {
  const g: Record<string, string> = { "https://a": DEVNET_GENESIS, "https://b": DEVNET_GENESIS };
  const get = async (u: string) => { if (!(u in g)) throw new Error("unreachable"); return g[u]!; };
  await new EndpointRing(["https://a", "https://b"], DEVNET_GENESIS, get, stub).verifyAll();
  g["https://b"] = MAINNET_GENESIS;
  await assert.rejects(new EndpointRing(["https://a", "https://b"], DEVNET_GENESIS, get, stub).verifyAll(), /endpoint #1 does not report/);
  await assert.rejects(new EndpointRing(["https://a", "https://zzz"], DEVNET_GENESIS, get, stub).verifyAll(), /endpoint #1/);
  await assert.rejects(new EndpointRing(["https://b"], DEVNET_GENESIS, get, stub).verifyAll(), /endpoint #0/);
});
test("genesis check retries an unreachable / rate-limited endpoint, but a wrong genesis is final (no retry) and a dead endpoint still refuses", async () => {
  let n = 0; const sleeps: number[] = [];
  const flaky = async () => { if (++n <= 3) throw new Error("429"); return DEVNET_GENESIS; };
  await new EndpointRing(["https://a"], DEVNET_GENESIS, flaky, stub, () => {}, async (ms) => { sleeps.push(ms); }).verifyAll();
  assert.equal(n, 4); assert.deepEqual(sleeps, [500, 1000, 2000]);
  let m = 0; await assert.rejects(new EndpointRing(["https://a"], DEVNET_GENESIS, async () => { m++; return MAINNET_GENESIS; }, stub, () => {}, async () => {}).verifyAll(), /does not report/);
  assert.equal(m, 1);
  let d = 0; await assert.rejects(new EndpointRing(["https://a"], DEVNET_GENESIS, async () => { d++; throw new Error("down"); }, stub, () => {}, async () => {}).verifyAll(), /does not report/);
  assert.equal(d, 6);
});
test("failover: switches only after 2 failures AND only to an endpoint that reports the devnet genesis", async () => {
  const g: Record<string, string> = { "https://a": DEVNET_GENESIS, "https://b": DEVNET_GENESIS };
  const logs: string[] = [];
  const ring = new EndpointRing(["https://a", "https://b"], DEVNET_GENESIS, async (u) => g[u]!, () => stub(), (l) => logs.push(l));
  await assert.rejects(ring.getBalance(SET)); assert.equal(ring.index, 0);
  await assert.rejects(ring.getBalance(SET)); assert.equal(ring.index, 1);
  g["https://a"] = MAINNET_GENESIS; // now the only other endpoint is mainnet: never switch to it
  await assert.rejects(ring.getBalance(SET)); await assert.rejects(ring.getBalance(SET));
  assert.equal(ring.index, 1); assert.ok(logs.some((l) => l.startsWith("PFP RPC no-switch")));
});

test("config: required env, flags, https-only data URLs, mainnet genesis override refused, keyed Jupiter uses api.jup.ag", () => {
  const base = { PFP_RPC_URL: "https://devnet.example", PFP_KEYPAIR: "/k.json", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "/p" };
  const c = parseConfig(base, []);
  assert.equal(c.live, false); assert.equal(c.tickMs, 2000); assert.equal(c.jupiter.url, "https://lite-api.jup.ag"); assert.equal(c.coingecko.url, "https://api.coingecko.com");
  assert.equal(parseConfig(base, ["--live"]).live, true);
  assert.throws(() => parseConfig(base, ["--yolo"]), /unknown argument/);
  assert.throws(() => parseConfig({ ...base, PFP_POLICY_DIR: "" }, []), /PFP_POLICY_DIR is required/);
  assert.throws(() => parseConfig({ ...base, PFP_RPC_URL: "" }, []), /PFP_RPC_URL is required/);
  assert.throws(() => parseConfig({ ...base, HERMES_URL: "http://h" }, []), /must be https/);
  assert.throws(() => parseConfig({ ...base, PFP_EXPECT_GENESIS: MAINNET_GENESIS }, []), /mainnet/);
  assert.throws(() => parseConfig({ ...base, PFP_TICK_MS: "10" }, []), /PFP_TICK_MS/);
  const k = parseConfig({ ...base, JUPITER_API_KEY: "jk-12345678", COINGECKO_API_KEY: "cg-12345678", COINGECKO_PLAN: "pro" }, [], "hermes-key-123");
  assert.equal(k.jupiter.url, "https://api.jup.ag"); assert.equal(k.coingecko.url, "https://pro-api.coingecko.com");
  assert.deepEqual(secretsOf(k).sort(), ["cg-12345678", "hermes-key-123", "jk-12345678"]);
});
test("RPC URL keys are secrets: path segment and query value (council pushfeed-addon-r1 note)", () => {
  const base = { PFP_KEYPAIR: "/k.json", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "/p" };
  const c = parseConfig({ ...base, PFP_RPC_URL: "https://rpc.example/k9x2short", PFP_RPC_FALLBACKS: "https://rpc2.example/?token=abcd1234", PFP_POOL_RPC_URL: "https://m.example/v2/0123456789abcdef" }, []);
  assert.deepEqual(secretsOf(c).sort(), ["0123456789abcdef", "abcd1234", "k9x2short"]);
  // several pool nodes in one setting: the key alone, as a node's answer may quote it, is masked too
  const list = secretsOf(parseConfig({ ...base, PFP_RPC_URL: "https://rpc.example", PFP_POOL_RPC_URL: "https://paid.example/?token=1b2c3d4e-made-up|100, https://free.example, https://b.example/v2/fedcba9876543210|10" }, [])), told = makeMasker(); list.forEach(told.addSecret);
  assert.deepEqual(list.sort(), ["1b2c3d4e-made-up", "fedcba9876543210"]);
  assert.equal(told.mask('401 {"error":"bad key 1b2c3d4e-made-up"} fedcba9876543210'), '401 {"error":"bad key ***"} ***');
  const g = parseConfig({ ...base, PFP_RPC_URL: "http://127.0.0.1:8821/pushfeed" }, []);
  assert.deepEqual(secretsOf(g), []);
  const h = parseConfig({ ...base, PFP_RPC_URL: "https://user:pa55word99@k3y4host9x.rpc.example/a%2Fb%zz/v1%3Dtok3n123?x=1" }, []);
  const sec = secretsOf(h);
  for (const want of ["pa55word99", "k3y4host9x", "v1%3Dtok3n123", "v1=tok3n123"]) assert.ok(sec.includes(want), `${want} in ${sec}`);
  const { mask, addSecret } = makeMasker(); sec.forEach(addSecret);
  assert.equal(mask("fetch failed https://user:pa55word99@k3y4host9x.rpc.example/v1%3Dtok3n123"), "fetch failed https://user:***@***.rpc.example/***");
  const up = secretsOf(parseConfig({ ...base, PFP_RPC_URL: "https://K3Y4HOST9X.rpc.example/" }, []));
  assert.ok(up.includes("K3Y4HOST9X") && up.includes("k3y4host9x"), `${up}`);
});
test("hermes key order: keychain > key file > env; none = keyless", () => {
  const kc = (s: string, a: string) => `kc:${s}:${a}`;
  assert.equal(readHermesKey({ HERMES_KEYCHAIN_SERVICE: "svc", HERMES_API_KEY: "env" }, kc), "kc:svc:percolator");
  assert.equal(readHermesKey({ HERMES_KEYCHAIN_SERVICE: "svc", HERMES_KEYCHAIN_ACCOUNT: "me" }, kc), "kc:svc:me");
  assert.equal(readHermesKey({ HERMES_API_KEY: "env-key-value" }, kc), "env-key-value");
  assert.equal(readHermesKey({}, kc), undefined);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-k-")), "k"); fs.writeFileSync(f, "file-key-value\nsecond\n", { mode: 0o600 });
  assert.equal(readHermesKey({ HERMES_KEY_FILE: f, HERMES_API_KEY: "env" }, kc), "file-key-value");
});
test("masking: registered keys, Bearer tokens, api-key query/header values and long URL path tokens never reach a log line", () => {
  const m = makeMasker(); m.addSecret("SUPERSECRETKEY");
  const out = m.mask("fail SUPERSECRETKEY Authorization: Bearer abc.def-123 https://rpc.example/ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 ?api-key=zzz x-cg-demo-api-key: CGKEY99");
  for (const s of ["SUPERSECRETKEY", "abc.def-123", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123", "zzz", "CGKEY99"]) assert.ok(!out.includes(s), `${s} leaked: ${out}`);
  assert.equal(pfp("SKIP", { market: "A", detail: "has space", n: 3n, u: undefined }), 'PFP SKIP market=A detail="has space" n=3');
});

test("lut: missing addresses, create + extend chunks, never more than the chunk size per transaction", () => {
  const ks = Array.from({ length: 45 }, () => Keypair.generate().publicKey);
  assert.equal(lutMissing(ks.slice(0, 10), ks).length, 35);
  assert.equal(lutMissing([], [ks[0]!, ks[0]!]).length, 1);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  const p = lutPlan({ authority: ks[0]!, recentSlot: 5, existing: null, want: ks });
  assert.equal(p.groups.length, 1 + Math.ceil(45 / LUT_EXTEND_CHUNK));
  const q = lutPlan({ authority: ks[0]!, recentSlot: 5, existing: { address: p.address, have: ks.slice(0, 40) }, want: ks });
  assert.equal(q.groups.length, 1); assert.ok(q.address.equals(p.address));
});
test("lut dry-run: no table and no --live -> no table (legacy txs), and nothing is sent or written", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), file = path.join(dir, "lut.json");
  let sends = 0;
  const r = await ensureLut({ conn: { getSlot: async () => 1, getAddressLookupTable: async () => ({ value: null }) }, payer: Keypair.generate(), want: [SET], file, live: false, log: () => {}, send: async () => { sends++; } });
  assert.equal(r, null); assert.equal(sends, 0); assert.equal(fs.existsSync(file), false);
});
test("lut live: a transient failure of the create send (stale node / 429) is retried with a fresh, older slot; extends are retried too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), file = path.join(dir, "lut.json");
  const { AddressLookupTableAccount } = await import("@solana/web3.js");
  const payer = Keypair.generate(), want = [SET, Keypair.generate().publicKey];
  const slots: number[] = []; let n = 0, createdAt: PublicKey | undefined;
  const conn = { getSlot: async () => { slots.push(1000); return 1000; }, getAddressLookupTable: async (a: PublicKey) => ({ value: new AddressLookupTableAccount({ key: a, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 10, lastExtendedSlotStartIndex: 0, authority: payer.publicKey, addresses: want } }) }) };
  const logs: string[] = [];
  const r = await ensureLut({ conn, payer, want, file, live: true, log: (l) => logs.push(l), sleep: async () => {},
    send: async (ixs) => { n++; if (n === 1) throw new Error("Simulation failed. 1000 is not a recent slot"); if (n === 3) throw new Error("429"); createdAt ??= ixs[0]!.keys[0]!.pubkey; } });
  assert.ok(r); assert.equal(n, 4); // create(fail) create extend(fail) extend
  assert.equal(logs.filter((l) => l.startsWith("PFP LUT retry")).length, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).address, createdAt!.toBase58());
});
test("lut live: creates, extends, writes the address file, waits until the table is active", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), file = path.join(dir, "lut.json");
  const { AddressLookupTableAccount } = await import("@solana/web3.js");
  const payer = Keypair.generate(), want = Array.from({ length: 25 }, () => Keypair.generate().publicKey);
  const sent: number[] = []; let slot = 10, addr: PublicKey | undefined;
  const conn = { getSlot: async () => slot, getAddressLookupTable: async (a: PublicKey) => { addr = a; slot++; return { value: new AddressLookupTableAccount({ key: a, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 10, lastExtendedSlotStartIndex: 0, authority: payer.publicKey, addresses: want } }) }; } };
  const r = await ensureLut({ conn, payer, want, file, live: true, log: () => {}, send: async (ixs) => { sent.push(ixs.length); }, sleep: async () => {} });
  assert.ok(r); assert.equal(sent.length, 3); // create + 2 extends (20 + 5)
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).address, addr!.toBase58());
});

// ---- end to end: the real entry point against a fake JSON-RPC server
function fakeRpc(genesis: string, accounts: Map<string, AccountInfo<Buffer>>) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const j = JSON.parse(body), one = (q: any) => {
        seen.push(q.method);
        const ctx = { slot: 5000, apiVersion: "2.0.0" };
        let result: unknown = null;
        if (q.method === "getGenesisHash") result = genesis;
        else if (q.method === "getMultipleAccounts") result = { context: ctx, value: q.params[0].map((k: string) => { const a = accounts.get(k); return a ? { data: [a.data.toString("base64"), "base64"], executable: false, lamports: a.lamports, owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length } : null; }) };
        else if (q.method === "getBalance") result = { context: ctx, value: 5_000_000_000 };
        else if (q.method === "getLatestBlockhash") result = { context: ctx, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 } };
        return { jsonrpc: "2.0", id: q.id, result };
      };
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
  });
  return { server, seen, listen: () => new Promise<string>((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as any).port}`))) };
}
function runEntry(env: Record<string, string>, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", ...env } });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill("SIGKILL"), 60_000);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}
function entryFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-e2e-"));
  const kp = Keypair.generate(), keyFile = path.join(dir, "key.json"); fs.writeFileSync(keyFile, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  const pdir = path.join(dir, "policies"); fs.mkdirSync(pdir);
  const pol = loadPolicy({ market: "FIX-USD", feed: Keypair.generate().publicKey.toBase58(), class: "major", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8, sources: [{ kind: "fixed", price: 50, maxAgeSec: 10 }, { kind: "fixed", price: 50.1, maxAgeSec: 10 }] });
  fs.writeFileSync(path.join(pdir, "FIX-USD.json"), JSON.stringify(pol.policy));
  const accounts = new Map<string, AccountInfo<Buffer>>([[SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }, { key: kp.publicKey }, { key: Keypair.generate().publicKey }] })], [pol.policy.feed, feedAccount({ policyHash: pol.hash })]]);
  const env = (rpc: string) => ({ PFP_RPC_URL: rpc, PFP_KEYPAIR: keyFile, PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_POLICY_DIR: pdir, PFP_ALLOW_FIXED: "1", PFP_HEALTH_FILE: path.join(dir, "h.json"), PFP_LUT_FILE: path.join(dir, "lut.json") });
  return { dir, kp, accounts, env, pol };
}
test("entry: an RPC that reports the MAINNET genesis is refused before anything else happens (exit != 0, no account read)", async () => {
  const f = entryFixture(), rpc = fakeRpc(MAINNET_GENESIS, f.accounts); const url = await rpc.listen();
  try {
    const r = await runEntry(f.env(url), ["--once"]);
    assert.notEqual(r.code, 0); assert.match(r.out, /refusing to run/);
    assert.deepEqual([...new Set(rpc.seen)], ["getGenesisHash"]);
    assert.ok(!r.out.includes(Buffer.from(f.kp.secretKey).toString("base64")));
  } finally { rpc.server.close(); }
});
test("entry: a fallback endpoint on mainnet refuses the run even when the primary is devnet", async () => {
  const f = entryFixture(), good = fakeRpc(DEVNET_GENESIS, f.accounts), bad = fakeRpc(MAINNET_GENESIS, f.accounts);
  const [u1, u2] = [await good.listen(), await bad.listen()];
  try {
    const r = await runEntry({ ...f.env(u1), PFP_RPC_FALLBACKS: u2 }, ["--once"]);
    assert.notEqual(r.code, 0); assert.match(r.out, /endpoint #1/);
  } finally { good.server.close(); bad.server.close(); }
});
test("entry: refuses to start when its key is not in the set", async () => {
  const f = entryFixture(); f.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }] }));
  const rpc = fakeRpc(DEVNET_GENESIS, f.accounts), url = await rpc.listen();
  try { const r = await runEntry(f.env(url), ["--once"]); assert.notEqual(r.code, 0); assert.match(r.out, /not a live key in the set/); assert.ok(!rpc.seen.includes("sendTransaction")); }
  finally { rpc.server.close(); }
});
test("entry dry-run (no --live): reads, prints PFP DRYRUN with the value, writes health, sends NOTHING (no sendTransaction call), creates no files besides health", async () => {
  const f = entryFixture(), rpc = fakeRpc(DEVNET_GENESIS, f.accounts), url = await rpc.listen();
  try {
    const r = await runEntry(f.env(url), ["--once"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /PFP DRYRUN .*FIX-USD:50050000/);
    assert.ok(!rpc.seen.includes("sendTransaction")); assert.ok(!rpc.seen.includes("getLatestBlockhash"));
    assert.ok(rpc.seen.includes("getMultipleAccounts"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, "h.json"), "utf8")).dryRun, true);
    assert.equal(fs.existsSync(path.join(f.dir, "lut.json")), false);
  } finally { rpc.server.close(); }
});

import { isTransient, retryTransient } from "./rpcfetch.ts";
test("start-up retry: rate limits / network blips are retried with backoff; a refusal is final and never retried", async () => {
  let n = 0; const sleeps: number[] = [];
  const r = await retryTransient("x", async () => { if (++n < 4) throw new Error("429 Too Many Requests"); return "ok"; }, { sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(r, "ok"); assert.deepEqual(sleeps, [1000, 2000, 3000]);
  let m = 0;
  await assert.rejects(retryTransient("x", async () => { m++; throw new Error("refusing to start: pusher key is not a live key in the set"); }, { sleep: async () => {} }), /refusing to start/);
  assert.equal(m, 1);
  let k = 0;
  await assert.rejects(retryTransient("x", async () => { k++; throw new Error("fetch failed"); }, { attempts: 3, sleep: async () => {} }), /fetch failed/);
  assert.equal(k, 3);
  assert.ok(isTransient(new Error("failed to get recent blockhash: x")) && !isTransient(new Error("not a PushFeed set account")));
});
test("masking: a key that was cut off with the message is masked too", () => {
  const m = makeMasker(), key = "k3y-made-up-0123456789abcdef"; m.addSecret(key); const said = `401 Unauthorized: bad key ${key} in /?token=${key}`;
  for (let n = 0; n <= said.length; n++) { const t = m.mask(said.slice(0, n)); for (let i = 0; i + 8 <= key.length; i++) assert.ok(!t.includes(key.slice(i, i + 8)), t); }
  assert.equal(m.mask("a k3y-mad of nothing"), "a k3y-mad of nothing");
  for (let n = 1; n < 12; n++) assert.ok(!errText(new Error("x".repeat(300 - n) + key)).includes("k3"), "an error is masked before it is cut");
});
test("a node or a service that quotes our key puts it in no file: health, the cache that the robots share", async () => {
  const key = "made-up-key-1234abcd5678", dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfk-")), now = Date.now(), { mask, addSecret } = makeMasker(); addSecret(key);
  const mint = Keypair.generate().publicKey.toBase58(), usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", kp = Keypair.generate(), logs: string[] = [], said = `${"x".repeat(105)} invalid api key ${key}`;
  const lp = loadPolicy({ market: "M", feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8, sources: [
    { kind: "pool", dex: "orca-whirlpool", pool: Keypair.generate().publicKey.toBase58(), baseMint: mint, quoteMint: usdc, baseDecimals: 6, quoteDecimals: 6, twapSec: 20, maxAgeSec: 20 }, { kind: "jupiter-v3", mint, maxAgeSec: 30 }] } as never);
  const bad = async () => { throw new Error(said); }, hub = new SourceHub({ fetchFn: bad as never, nowMs: () => now, timeoutMs: 1_000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, pool: new PoolReader({ getMultipleAccountsInfo: bad }), allowFixed: false }, undefined, undefined, new SourceCache(path.join(dir, "cache")));
  let down = false; const conn = { async getMultipleAccountsInfoAndContext(ks: PublicKey[]) { if (down) throw new Error(said); return { context: { slot: 1 }, value: ks.map((k) => (k.equals(SET) ? setAccount({ keys: [{ key: kp.publicKey }] }) : k.toBase58() === lp.policy.feed ? feedAccount({ policyHash: lp.hash }) : null)) }; }, async getBalance() { return 2e9; } };
  const p = new PushFeedPusher({ conn: conn as never, programId: PROG, set: SET, payer: kp, policies: [lp], hub, live: false, log: (l) => logs.push(mask(l)), healthFile: path.join(dir, "health.json") }); await p.init();
  const files = () => [path.join(dir, "health.json"), ...fs.readdirSync(path.join(dir, "cache")).map((f) => path.join(dir, "cache", f))].map((f) => fs.readFileSync(f, "utf8"));
  await p.tick(); assert.equal(files().length, 2); down = true; for (const text of files()) { assert.match(text, /invalid api key/); assert.ok(!text.includes(key.slice(0, 9)), text); }
  await p.tick(); const h = JSON.parse(files()[0]!); assert.match(h.lastError, /invalid api key \*\*\*/); assert.ok(![...files(), ...logs].join().includes(key.slice(0, 9)));
});
