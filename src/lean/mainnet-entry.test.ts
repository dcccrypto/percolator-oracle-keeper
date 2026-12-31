/**
 * The real entry point (src/lean-keeper.ts) as a process, against a fake JSON-RPC node: the genesis / manifest / key guards refuse BEFORE anything is signed or sent.
 * The fake node records every method it is asked; a refused run must not have asked for a blockhash, balance, simulation or send, and must not have read the key file
 * (LEAN_KEYPAIR points at a file that does not exist in the genesis cases: if the run got to the key, the error would be about the key).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { GENESIS_HASH } from "../rpc-failover.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "../..");
const FIX = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-opened.json"), "utf8"));

async function fakeNode(genesis: string): Promise<{ url: string; methods: string[]; close: () => void }> {
  const methods: string[] = [];
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const one = (r: any) => { methods.push(r.method); return r.method === "getGenesisHash" ? { jsonrpc: "2.0", id: r.id, result: genesis } : r.method === "getSlot" ? { jsonrpc: "2.0", id: r.id, result: 1000 } : { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "fake node" } }; };
      const q = JSON.parse(b || "{}");
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref(); // a failing assertion must not leave the fake node holding the test process open
  return { url: `http://127.0.0.1:${(srv.address() as any).port}`, methods, close: () => { srv.close(); srv.closeAllConnections(); } };
}

const run = (env: Record<string, string>, args: string[] = [], ms = 15_000) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-keeper.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
  const t = setTimeout(() => p.kill("SIGKILL"), ms);
  p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lean-entry-"));
const manifestFile = (name: string, m: unknown) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(m)); return p; };
const MAIN = (o: Record<string, unknown> = {}) => ({ ...structuredClone(FIX), cluster: "mainnet-beta", genesisHash: GENESIS_HASH.mainnet, ...o });
const DEVM = (o: Record<string, unknown> = {}) => ({ ...structuredClone(FIX), cluster: "devnet", ...o });
const NOKEY = path.join(dir, "no-such-key.json");
const hermes = path.join(dir, "hermes.key"); fs.writeFileSync(hermes, "k\n", { mode: 0o600 });
const mainEnv = (manifest: string, rpc: string, o: Record<string, string> = {}) => ({ LEAN_MANIFEST: manifest, LEAN_CLUSTER: "mainnet-beta", LEAN_RPC_URL: rpc, LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: NOKEY, CONFIRM_MAINNET: "yes", HERMES_KEY_FILE: hermes, LEAN_RPC_PACE: "0", ...o });
const signedNothing = (m: string[]) => !m.some((x) => /sendTransaction|simulateTransaction|getLatestBlockhash|getBalance|sendRawTransaction/.test(x));

test("mainnet manifest + LEAN_CLUSTER=mainnet-beta against a DEVNET rpc: refused before the key, nothing signed", async () => {
  const n = await fakeNode(GENESIS_HASH.devnet);
  const r = await run(mainEnv(manifestFile("m1.json", MAIN()), n.url), ["--live"]);
  n.close();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /genesis/i);
  assert.doesNotMatch(r.out, /LEAN_KEYPAIR: cannot read/);
  assert.ok(signedNothing(n.methods), n.methods.join(","));
});
test("devnet manifest + LEAN_CLUSTER=devnet against a MAINNET rpc: refused before the key, nothing signed", async () => {
  const n = await fakeNode(GENESIS_HASH.mainnet);
  const r = await run({ LEAN_MANIFEST: manifestFile("d1.json", DEVM()), LEAN_CLUSTER: "devnet", LEAN_RPC_URL: n.url, LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: NOKEY, LEAN_RPC_PACE: "0" }, ["--live"]);
  n.close();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /genesis/i);
  assert.doesNotMatch(r.out, /LEAN_KEYPAIR: cannot read/);
  assert.ok(signedNothing(n.methods));
});
test("manifest of the other cluster than LEAN_CLUSTER: refused before any RPC request", async () => {
  const n = await fakeNode(GENESIS_HASH.mainnet);
  const a = await run(mainEnv(manifestFile("m2.json", MAIN()), n.url, { LEAN_CLUSTER: "devnet" }), ["--live"]);
  assert.equal(a.code, 1); assert.match(a.out, /is for mainnet but LEAN_CLUSTER is devnet/);
  const b = await run({ LEAN_MANIFEST: manifestFile("d2.json", DEVM()), LEAN_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "yes", HERMES_KEY_FILE: hermes, LEAN_RPC_URL: n.url, LEAN_KEYPAIR: NOKEY }, ["--live"]);
  assert.equal(b.code, 1); assert.match(b.out, /is for devnet but LEAN_CLUSTER is mainnet/);
  n.close();
  assert.deepEqual(n.methods, [], "no request reached the node");
});
test("mainnet manifest with an UNSET value, or without a genesisHash: refused before any RPC request", async () => {
  const n = await fakeNode(GENESIS_HASH.mainnet);
  const a = await run(mainEnv(manifestFile("m3.json", MAIN({ funder: "UNSET" })), n.url), ["--live"]);
  assert.equal(a.code, 1); assert.match(a.out, /UNSET/);
  const b = await run(mainEnv(manifestFile("m4.json", MAIN({ genesisHash: undefined })), n.url), ["--live"]);
  assert.equal(b.code, 1); assert.match(b.out, /carries no genesisHash/);
  const c = await run(mainEnv(manifestFile("m5.json", MAIN({ genesisHash: GENESIS_HASH.devnet })), n.url), ["--live"]);
  assert.equal(c.code, 1); assert.match(c.out, /is not mainnet's/);
  n.close();
  assert.deepEqual(n.methods, []);
});
test("mainnet: mock price source, mock fixtures, a missing CONFIRM_MAINNET or Hermes credential are each refused before any RPC request", async () => {
  const n = await fakeNode(GENESIS_HASH.mainnet), m = manifestFile("m6.json", MAIN());
  const cases: [Record<string, string>, RegExp][] = [
    [{ LEAN_PRICE_SOURCE: "mock" }, /refused on mainnet/],
    [{ LEAN_TARGETS_FILE: "/x" }, /mock-price fixture/],
    [{ CONFIRM_MAINNET: "no" }, /CONFIRM_MAINNET=yes/],
    [{ HERMES_KEY_FILE: "" }, /Hermes credential/],
  ];
  for (const [o, re] of cases) { const r = await run(mainEnv(m, n.url, o), ["--live"]); assert.equal(r.code, 1, JSON.stringify(o)); assert.match(r.out, re, JSON.stringify(o)); }
  const e = mainEnv(m, n.url) as Record<string, string | undefined>; delete e.LEAN_CLUSTER; // the manifest says mainnet-beta, the environment says nothing
  const noExplicit = await run(e as Record<string, string>, ["--live"]);
  assert.equal(noExplicit.code, 1); assert.match(noExplicit.out, /LEAN_CLUSTER=mainnet-beta|explicitly/);
  n.close();
  assert.deepEqual(n.methods, []);
});
test("mainnet with the right genesis: an open key file (0644) is refused, and a malformed key file never has its content printed", async () => {
  const n = await fakeNode(GENESIS_HASH.mainnet), m = manifestFile("m7.json", MAIN());
  const open = path.join(dir, "open.json"); fs.writeFileSync(open, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o644 }); fs.chmodSync(open, 0o644);
  const a = await run(mainEnv(m, n.url, { LEAN_KEYPAIR: open }), ["--live"]);
  assert.equal(a.code, 1, a.out); assert.match(a.out, /LEAN_KEYPAIR: .* must be 0600/);
  const bad = path.join(dir, "bad.json"); fs.writeFileSync(bad, "TOPSECRETBYTES{{{ not json", { mode: 0o600 });
  const b = await run(mainEnv(m, n.url, { LEAN_KEYPAIR: bad }), ["--live"]);
  assert.equal(b.code, 1, b.out); assert.match(b.out, /is not a JSON keypair file/); assert.doesNotMatch(b.out, /TOPSECRET/);
  n.close();
  assert.ok(signedNothing(n.methods));
});

test("the stack manifest's coreRules wins over the run dir's older copy when the keeper starts", async () => {
  const n = await fakeNode(GENESIS_HASH.devnet), key = path.join(dir, "rules-key.json"); fs.writeFileSync(key, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  for (const [old, now, want] of [["leg-v1", "portfolio-v1", "portfolio-v1"], ["portfolio-v1", undefined, "leg-v1"]] as const) {
    const r = await run({ LEAN_MANIFEST: manifestFile("rules.json", DEVM({ coreRules: old })), LEAN_STACK_MANIFEST: manifestFile("rules-stack.json", DEVM(now ? { coreRules: now } : {})), LEAN_CLUSTER: "devnet", LEAN_RPC_URL: n.url, LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: key, LEAN_RPC_PACE: "0" }, [], 8_000);
    assert.match(r.out, new RegExp(`coreRules ${want} signer`), r.out);
  }
  n.close();
});

test("devnet keeper with a key and a plain http HERMES_URL: refused before any RPC request, neither key nor url printed", async () => {
  const n = await fakeNode(GENESIS_HASH.devnet);
  const r = await run({ LEAN_MANIFEST: manifestFile("d-hermes.json", DEVM()), LEAN_CLUSTER: "devnet", LEAN_RPC_URL: n.url, LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: NOKEY, LEAN_RPC_PACE: "0", PYTH_KEY: "secret-hermes-key", HERMES_URL: "http://hermes.provider.example" });
  n.close();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /HERMES_URL must be https/);
  assert.doesNotMatch(r.out, /secret-hermes-key|hermes\.provider\.example/);
  assert.deepEqual(n.methods, [], "no request reached the node");
});

test("manifest whose network and cluster disagree (LEAN_CLUSTER agreeing with network): refused before any RPC request", async () => {
  const n = await fakeNode(GENESIS_HASH.devnet);
  const r = await run({ LEAN_MANIFEST: manifestFile("d-two.json", DEVM({ network: "devnet", cluster: "mainnet-beta" })), LEAN_CLUSTER: "devnet", LEAN_RPC_URL: n.url, LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: NOKEY, LEAN_RPC_PACE: "0" });
  n.close();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /names two clusters/);
  assert.deepEqual(n.methods, [], "no request reached the node");
});
