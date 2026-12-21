/**
 * Review fixes for the Lean keeper mainnet guards (review of PR #557, F1 / F2 / F4 / F5). Each case fails on the reviewed head 9b7b83e.
 *   F1  an inherited LEAN_LIVE=1 must not make a mainnet keeper sign (service unsets it unless LEAN_SERVICE_LIVE=1; the keeper itself ignores it on mainnet)
 *   F2  key file: owned by the current uid, no extended ACL (macOS)
 *   F4  mainnet RPC urls: https, or plain http only to a real loopback host (service script: primary and every fallback; buildLeanRpc)
 *   F5  mainnet logs: origin + `/***` only, for every endpoint
 * The helpers are read through a namespace import so a missing export fails the single test, not the whole file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import * as guard from "./mainnet-guard.ts";
import { buildLeanRpc } from "./rpc.ts";
import { GENESIS_HASH, RpcFailover } from "../rpc-failover.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "../..");
const FIX = JSON.parse(fs.readFileSync(path.join(HERE, "__fixtures__/local-opened.json"), "utf8"));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lean-fixes-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const g = guard as any;

// ---------------------------------------------------------------- F1: the service script (a copy in a stub tree: stub tsx = discovery, stub node = the keeper, which prints what it was given)
function stubTree(): string {
  const t = tmp();
  for (const d of ["scripts", "node_modules/.bin", "bin"]) fs.mkdirSync(path.join(t, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "scripts/lean-service.sh"), path.join(t, "scripts/lean-service.sh"));
  const w = (f: string, s: string) => fs.writeFileSync(f, s, { mode: 0o755 });
  w(path.join(t, "node_modules/.bin/tsx"), `#!/bin/sh
out=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done
echo '{"program":"p","markets":[{"cfg":"c"}]}' > "$out/relay.json"; echo '{}' > "$out/rc.json"; echo '{"percolator":"p","dex":"d"}' > "$out/manifest.json"
echo "DISCOVER stub"
`);
  w(path.join(t, "bin/node"), `#!/bin/sh\nshift 3\necho "argv=[$*] LEAN_LIVE=\${LEAN_LIVE-<unset>}"\n`);
  return t;
}
/** run the service in the stub tree until the relay keeper stub has printed, then stop it; returns the keeper stub's line */
async function serviceKeeperLine(env: Record<string, string>): Promise<string> {
  const t = stubTree(), svc = path.join(tmp(), "svc");
  const p = spawn("bash", [path.join(t, "scripts/lean-service.sh")], { cwd: t, env: { PATH: `${path.join(t, "bin")}:${process.env.PATH}`, HOME: process.env.HOME ?? "", LEAN_STACK_MANIFEST: "/x", LEAN_KEYPAIR: "/y", SVC_DIR: svc, DISCOVER_SECS: "60", ...env }, stdio: "ignore" });
  const logf = path.join(svc, "logs/keeper-relay.log");
  let line = "";
  for (let i = 0; i < 100 && !line; i++) { await sleep(100); try { line = fs.readFileSync(logf, "utf8").split("\n").find((l) => l.startsWith("argv=")) ?? ""; } catch { /* not yet */ } }
  const done = new Promise((r) => p.on("exit", r)); p.kill("SIGKILL"); await done; // stub tree: nothing to stop cleanly (SIGTERM would wait for the running `sleep 5`)
  return line;
}
const MAIN = { LEAN_CLUSTER: "mainnet-beta", LEAN_RPC_URL: "https://x.invalid", CONFIRM_MAINNET: "yes" };

test("F1 service: mainnet-beta with an inherited LEAN_LIVE=1 and no LEAN_SERVICE_LIVE starts the keeper dry (no --live, LEAN_LIVE unset in its environment)", async () => {
  assert.equal(await serviceKeeperLine({ ...MAIN }), "argv=[] LEAN_LIVE=<unset>");
  assert.equal(await serviceKeeperLine({ ...MAIN, LEAN_LIVE: "1" }), "argv=[] LEAN_LIVE=<unset>");
  assert.equal(await serviceKeeperLine({ ...MAIN, LEAN_LIVE: "1", LEAN_SERVICE_LIVE: "0" }), "argv=[] LEAN_LIVE=<unset>");
});
test("F1 service: LEAN_SERVICE_LIVE=1 on mainnet-beta passes --live; devnet keeps --live", async () => {
  assert.match(await serviceKeeperLine({ ...MAIN, LEAN_SERVICE_LIVE: "1" }), /^argv=\[--live\]/);
  assert.match(await serviceKeeperLine({ LEAN_CLUSTER: "devnet", LEAN_RPC_URL: "https://x.invalid", LEAN_RPC_FALLBACKS: "off" }), /^argv=\[--live\]/);
});
const checkOnly = (env: Record<string, string>) => {
  const r = spawnSync("bash", [path.join(ROOT, "scripts/lean-service.sh")], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LEAN_STACK_MANIFEST: "/x", LEAN_KEYPAIR: "/y", SVC_DIR: path.join(tmp(), "svc"), LEAN_SERVICE_CHECK_ONLY: "1", ...env } });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};
test("F1 service: CHECK_ONLY reports the effective mode (mainnet: dry whatever LEAN_LIVE says; live only with LEAN_SERVICE_LIVE=1)", () => {
  assert.match(checkOnly({ ...MAIN, LEAN_LIVE: "1" }).out, /cluster=mainnet-beta mode=dry /);
  assert.match(checkOnly({ ...MAIN, LEAN_LIVE: "1", LEAN_SERVICE_LIVE: "1" }).out, /cluster=mainnet-beta mode=live /);
});

// ---------------------------------------------------------------- F1: the keeper entry itself (the real process against a fake node)
async function fakeNode(genesis: string, echo = false): Promise<{ url: string; methods: string[]; close: () => void }> {
  const methods: string[] = [];
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const one = (r: any) => { methods.push(r.method); return r.method === "getGenesisHash" ? { jsonrpc: "2.0", id: r.id, result: genesis } : r.method === "getSlot" ? { jsonrpc: "2.0", id: r.id, result: 1000 } : { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "fake node" + (echo ? ` for ${req.url}` : "") } }; };
      const q = JSON.parse(b || "{}");
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  srv.unref();
  return { url: `http://127.0.0.1:${(srv.address() as any).port}`, methods, close: () => { srv.close(); srv.closeAllConnections(); } };
}
const runKeeper = (env: Record<string, string>, args: string[] = [], ms = 20_000) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-keeper.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
  const t = setTimeout(() => p.kill("SIGKILL"), ms);
  p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
});
test("F1 keeper: on mainnet LEAN_LIVE=1 without --live stays DRY; --live signs-mode; LEAN_LIVE=1 still works on devnet", async () => {
  const d = tmp();
  const mf = path.join(d, "m.json"); fs.writeFileSync(mf, JSON.stringify({ ...structuredClone(FIX), cluster: "mainnet-beta", genesisHash: GENESIS_HASH.mainnet }));
  const key = path.join(d, "k.json"); fs.writeFileSync(key, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 }); fs.chmodSync(key, 0o600);
  const hk = path.join(d, "h.key"); fs.writeFileSync(hk, "k\n", { mode: 0o600 });
  const n = await fakeNode(GENESIS_HASH.mainnet);
  const env = { LEAN_MANIFEST: mf, LEAN_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "yes", HERMES_KEY_FILE: hk, LEAN_RPC_URL: n.url, LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: key, LEAN_RPC_PACE: "0" };
  const a = await runKeeper({ ...env, LEAN_LIVE: "1" });
  assert.match(a.out, /DRY on mainnet/, a.out); assert.doesNotMatch(a.out, /LIVE on mainnet/, a.out);
  assert.match(a.out, /LEAN_LIVE=1 is ignored on mainnet/);
  const b = await runKeeper(env, ["--live"]);
  assert.match(b.out, /LIVE on mainnet/, b.out);
  const c = await runKeeper({ ...env, LEAN_LIVE: "1", CONFIRM_MAINNET: "no" }, []);
  assert.equal(c.code, 1); assert.match(c.out, /CONFIRM_MAINNET=yes/);
  n.close();
  assert.deepEqual(g.resolveLive("devnet", [], { LEAN_LIVE: "1" }), { live: true, ignoredLiveEnv: false });
  assert.deepEqual(g.resolveLive("mainnet", [], { LEAN_LIVE: "1" }), { live: false, ignoredLiveEnv: true });
  assert.deepEqual(g.resolveLive("mainnet", ["--live"], {}), { live: true, ignoredLiveEnv: false });
});

// ---------------------------------------------------------------- F2: key file owner and ACL
const keyFile = (mode = 0o600) => { const p = path.join(tmp(), "k.json"); fs.writeFileSync(p, JSON.stringify([...Keypair.generate().secretKey]), { mode }); fs.chmodSync(p, mode); return p; };
const hasUid = typeof process.getuid === "function";
test("F2 key file: a file owned by another uid is refused on mainnet (warned elsewhere)", { skip: !hasUid }, () => {
  const p = keyFile(), real = fs.statSync(p), other = (process.getuid!() + 1) as number;
  const fsx = { statSync: () => Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: other }) as fs.Stats, readFileSync: fs.readFileSync } as any;
  assert.throws(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR", fsx }), /LEAN_KEYPAIR: .* owned by uid \d+, not the current user/);
  const warns: string[] = [];
  assert.ok(guard.loadKeypairFile(p, { cluster: "devnet", what: "LEAN_KEYPAIR", fsx, warn: (l) => warns.push(l) }));
  assert.match(warns[0] ?? "", /WARNING .*owned by uid/);
  assert.doesNotThrow(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR" })); // our own 0600 file is still fine
});
test("F2 key file: an extended-ACL verdict refuses on mainnet, warns elsewhere; a failed probe fails closed on mainnet", () => {
  const p = keyFile();
  assert.throws(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR", acl: () => true } as any), /extended ACL/);
  assert.throws(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR", acl: () => { throw new Error("ls failed"); } } as any), /cannot check .* for an extended ACL/);
  const warns: string[] = [];
  assert.ok(guard.loadKeypairFile(p, { cluster: "devnet", what: "LEAN_KEYPAIR", acl: () => true, warn: (l: string) => warns.push(l) } as any));
  assert.match(warns[0] ?? "", /WARNING .*extended ACL/);
  assert.doesNotThrow(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR", acl: () => false } as any));
});
test("F2 key file: `ls -led` output parsing (a + after the mode, or numbered ACL entry lines)", () => {
  assert.equal(g.lsShowsAcl("-rw-------+ 1 u staff 64 Dec 21 10:00 k.json\n 0: group:everyone allow read\n"), true);
  assert.equal(g.lsShowsAcl("-rw-------@ 1 u staff 64 Dec 21 10:00 k.json\n 0: group:everyone allow read\n"), true);
  assert.equal(g.lsShowsAcl("-rw-------  1 u staff 64 Dec 21 10:00 k.json\n"), false);
  assert.equal(g.lsShowsAcl("-rw-------@ 1 u staff 64 Dec 21 10:00 k.json\n"), false);
});
test("F2 key file (macOS): chmod 600 plus an `everyone allow read` ACL is refused on mainnet", { skip: process.platform !== "darwin" }, () => {
  const p = keyFile();
  assert.doesNotThrow(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR" }));
  const r = spawnSync("/bin/chmod", ["+a", "everyone allow read", p]); assert.equal(r.status, 0, String(r.stderr));
  assert.equal(fs.statSync(p).mode & 0o077, 0, "the mode bits alone still say 0600");
  assert.throws(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR" }), /extended ACL/);
  const warns: string[] = [];
  assert.ok(guard.loadKeypairFile(p, { cluster: "devnet", what: "LEAN_KEYPAIR", warn: (l) => warns.push(l) }));
  assert.match(warns[0] ?? "", /extended ACL/);
  spawnSync("/bin/chmod", ["-N", p]);
  assert.doesNotThrow(() => guard.loadKeypairFile(p, { cluster: "mainnet", what: "LEAN_KEYPAIR" }));
});

test("N1 key file (macOS): a symlink to a 0600 + ACL file is refused on mainnet (the probe runs on the resolved target); same for HERMES_KEY_FILE", { skip: process.platform !== "darwin" }, () => {
  const p = keyFile(); const link = path.join(tmp(), "link.json"); fs.symlinkSync(p, link);
  assert.equal(spawnSync("/bin/chmod", ["+a", "everyone allow read", p]).status, 0);
  assert.throws(() => guard.loadKeypairFile(link, { cluster: "mainnet", what: "LEAN_KEYPAIR" }), /extended ACL/);
  assert.throws(() => guard.withHermesKey({ HERMES_KEY_FILE: link }, "mainnet"), /extended ACL/);
  // symlink chain and a symlinked parent directory
  const l2 = path.join(tmp(), "l2.json"); fs.symlinkSync(link, l2);
  assert.throws(() => guard.loadKeypairFile(l2, { cluster: "mainnet", what: "LEAN_KEYPAIR" }), /extended ACL/);
  spawnSync("/bin/chmod", ["-N", p]);
  assert.doesNotThrow(() => guard.loadKeypairFile(link, { cluster: "mainnet", what: "LEAN_KEYPAIR" })); // a clean symlinked 0600 key still loads
});
test("N1 key file (macOS): a relative path starting with '-' is not read as an ls option (it is resolved first)", { skip: process.platform !== "darwin" }, () => {
  const d = tmp(); const old = process.cwd();
  fs.writeFileSync(path.join(d, "-1"), JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  assert.equal(spawnSync("/bin/chmod", ["+a", "everyone allow read", path.join(d, "-1")]).status, 0);
  try { process.chdir(d); assert.throws(() => guard.loadKeypairFile("-1", { cluster: "mainnet", what: "LEAN_KEYPAIR" }), /extended ACL/); } finally { process.chdir(old); }
});
test("N1 key file: the checks and the read act on the resolved target (a symlink to a 0644 file is refused; a dangling link is refused)", () => {
  const p = keyFile(0o644), link = path.join(tmp(), "l.json"); fs.symlinkSync(p, link);
  assert.throws(() => guard.loadKeypairFile(link, { cluster: "mainnet", what: "LEAN_KEYPAIR", acl: () => false } as any), /mode 644/);
  assert.throws(() => guard.loadKeypairFile(path.join(tmp(), "nope.json"), { cluster: "mainnet", what: "LEAN_KEYPAIR" }), /cannot read/);
  const seen: string[] = [];
  const good = keyFile(), gl = path.join(tmp(), "g.json"); fs.symlinkSync(good, gl);
  guard.loadKeypairFile(gl, { cluster: "mainnet", what: "LEAN_KEYPAIR", acl: (q: string) => { seen.push(q); return false; } } as any);
  assert.equal(seen[0], fs.realpathSync(good), "the ACL probe gets the realpath");
});

// ---------------------------------------------------------------- F4: https rule
test("F4 service: mainnet-beta primary must be https or a real loopback host (anchored patterns)", () => {
  for (const u of ["http://localhost.example.com/", "http://localhost.example.com:8899", "http://127.0.0.1.example.com", "http://localhostevil.com", "http://127.0.0.1evil.com", "http://plain.example.com"]) {
    const r = checkOnly({ ...MAIN, LEAN_RPC_URL: u });
    assert.equal(r.code, 2, `${u}: ${r.out}`); assert.match(r.out, /must be https/, u);
  }
  for (const u of ["https://x.invalid", "http://127.0.0.1", "http://127.0.0.1:8899", "http://127.0.0.1/", "http://localhost", "http://localhost:8899/", "http://localhost/rpc"]) {
    const r = checkOnly({ ...MAIN, LEAN_RPC_URL: u });
    assert.equal(r.code, 0, `${u}: ${r.out}`);
  }
});
test("F4 service: the https rule covers every fallback (LEAN_RPC_FALLBACKS and LEAN_RPC_FALLBACK_FILE)", () => {
  const bad = checkOnly({ ...MAIN, LEAN_RPC_FALLBACKS: "http://plain.example.com" });
  assert.equal(bad.code, 2, bad.out); assert.match(bad.out, /fallback url must be https/);
  assert.equal(checkOnly({ ...MAIN, LEAN_RPC_FALLBACKS: "https://a.invalid,http://localhost.example.com" }).code, 2);
  assert.equal(checkOnly({ ...MAIN, LEAN_RPC_FALLBACKS: "https://a.invalid, http://127.0.0.1:8899" }).code, 0);
  const f = path.join(tmp(), "fb.txt"); fs.writeFileSync(f, "http://plain.example.com/key123\n", { mode: 0o600 });
  const viaFile = checkOnly({ ...MAIN, LEAN_RPC_FALLBACK_FILE: f });
  assert.equal(viaFile.code, 2, viaFile.out); assert.ok(!viaFile.out.includes("key123"), "the url is never printed");
  fs.writeFileSync(f, "https://ok.invalid/key123\n", { mode: 0o600 });
  assert.match(checkOnly({ ...MAIN, LEAN_RPC_FALLBACK_FILE: f }).out, /fallbacks=1/);
  // devnet is unchanged: its fallbacks keep the keeper's own rule
  assert.match(checkOnly({ LEAN_CLUSTER: "devnet" }).out, /cluster=devnet mode=live price=pyth fallbacks=1/);
});
test("N3 service: a userinfo '@' in an http url is refused for the primary and every fallback; exact loopback hosts still pass", () => {
  for (const u of ["http://localhost:1@evil.example.com/", "http://127.0.0.1:80@evil.example.com/k", "http://localhost@evil.example.com", "http://127.0.0.1:8899@evil.invalid", "http://user:pw@localhost/", "http://localhost\\@evil.example.com"]) {
    const a = checkOnly({ ...MAIN, LEAN_RPC_URL: u }); assert.equal(a.code, 2, `primary ${u}: ${a.out}`);
    const b = checkOnly({ ...MAIN, LEAN_RPC_FALLBACKS: `https://a.invalid,${u}` }); assert.equal(b.code, 2, `fallback ${u}: ${b.out}`);
    const f = path.join(tmp(), "fb.txt"); fs.writeFileSync(f, `${u}\n`, { mode: 0o600 });
    assert.equal(checkOnly({ ...MAIN, LEAN_RPC_FALLBACK_FILE: f }).code, 2, `file ${u}`);
  }
  assert.equal(checkOnly({ ...MAIN, LEAN_RPC_URL: "http://127.0.0.1:8899/p@th" }).code, 0, "an @ in the path is not userinfo");
  assert.equal(checkOnly({ ...MAIN, LEAN_RPC_URL: "http://localhost:8899/?a=b@c" }).code, 0, "an @ in the query is not userinfo");
});
const okFetch = async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: GENESIS_HASH.mainnet }), { status: 200, headers: { "content-type": "application/json" } });
test("F4 buildLeanRpc: mainnet refuses a plain-http primary or fallback (loopback http allowed); devnet unchanged", async () => {
  const b = (cluster: any, primary: string, fb = "off") => buildLeanRpc({ cluster, primary, env: { LEAN_RPC_FALLBACKS: fb, LEAN_RPC_PACE: "0", LEAN_RPC_KEEPALIVE: "0" }, base: okFetch as any });
  await assert.rejects(() => b("mainnet", "http://plain.example.com/x"), /LEAN_RPC_URL must be https on mainnet/);
  await assert.rejects(() => b("mainnet", "http://localhost.example.com"), /must be https/);
  await assert.rejects(() => b("mainnet", "http://127.0.0.1.example.com"), /must be https/);
  await assert.rejects(() => b("mainnet", "https://ok.invalid", "http://plain.example.com"), /(must be https|http only for localhost)/);
  assert.ok(await b("mainnet", "https://ok.invalid"));
  assert.ok(await b("mainnet", "http://127.0.0.1:8899"));
  assert.ok(await b("devnet", "http://plain.example.com"));
});

// ---------------------------------------------------------------- F5: redaction
const TOKEN = "Zk3pQ9xLw2Vb7"; // 13 characters: below the 16-character path-token rule
test("F5 buildLeanRpc on mainnet: the endpoint log line carries origin + /*** only (a short path token and a query never appear)", async () => {
  const lines: string[] = [];
  await buildLeanRpc({ cluster: "mainnet", primary: `https://rpc.invalid/v2/${TOKEN}`, env: { LEAN_RPC_FALLBACKS: `https://fb.invalid/${TOKEN}x/?k=${TOKEN}y`, LEAN_RPC_PACE: "0", LEAN_RPC_KEEPALIVE: "0" }, base: okFetch as any, log: (l) => lines.push(l) });
  const all = lines.join("\n");
  assert.match(all, /ordered endpoints: https:\/\/rpc\.invalid\/\*\*\* > https:\/\/fb\.invalid\/\*\*\*$/m, all);
  assert.ok(!all.includes(TOKEN), all);
  const dev: string[] = [];
  await buildLeanRpc({ cluster: "devnet", primary: "https://rpc.invalid/v2/short", env: { LEAN_RPC_FALLBACKS: "off", LEAN_RPC_PACE: "0", LEAN_RPC_KEEPALIVE: "0" }, base: okFetch as any, log: (l) => dev.push(l) });
  assert.match(dev.join("\n"), /ordered endpoints: https:\/\/rpc\.invalid\/v2\/short/, "devnet keeps its (long-token) redaction as before");
});
test("F5 rpc-failover on mainnet (strictRedact): DOWN / REFUSED lines and error texts hold no path token, labels in the health snapshot are origin + /***", async () => {
  const lines: string[] = [];
  const url = `https://rpc.invalid/v2/${TOKEN}?x=${TOKEN}q`;
  const f = new RpcFailover({ cluster: "mainnet", strictRedact: true, urls: [url], base: (async () => { throw new Error(`connect ECONNREFUSED ${url} (path /v2/${TOKEN})`); }) as any, log: (l) => lines.push(l), backoffBaseMs: 1, sleep: async () => {} });
  await assert.rejects(() => f.fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }) }) as any);
  const all = lines.join("\n");
  assert.match(all, /DOWN/, all);
  assert.ok(!all.includes(TOKEN), all);
  assert.match(all, /https:\/\/rpc\.invalid\/\*\*\*/);
  assert.ok(!JSON.stringify(f.snapshot()).includes(TOKEN));
  // default (not strict): the existing behaviour is unchanged for other callers
  const l2: string[] = [];
  const f2 = new RpcFailover({ cluster: "mainnet", urls: [`https://rpc.invalid/v2/${TOKEN}`], base: (async () => { throw new Error("boom"); }) as any, log: (l) => l2.push(l), backoffBaseMs: 1, sleep: async () => {} });
  await assert.rejects(() => f2.fetch(`https://rpc.invalid/v2/${TOKEN}`, { method: "POST", body: "{}" }) as any);
  assert.ok(l2.join("\n").includes(`/v2/${TOKEN}`), "non-strict keeps short path segments (existing behaviour)");
});
test("N2 buildLeanRpc on mainnet turns strict redaction on for the failover itself: DOWN lines and snapshot labels hold no short path token", async () => {
  const lines: string[] = [];
  const url = `https://rpc.invalid/v2/${TOKEN}`;
  const r = await buildLeanRpc({ cluster: "mainnet", primary: url, env: { LEAN_RPC_FALLBACKS: "off", LEAN_RPC_PACE: "0", LEAN_RPC_KEEPALIVE: "0" }, base: (async () => { throw new Error(`connect ECONNREFUSED ${url}`); }) as any, log: (l) => lines.push(l) });
  await assert.rejects(() => r.failover!.fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }) }) as any);
  const all = lines.join("\n");
  assert.match(all, /DOWN|ECONNREFUSED|REFUSED/, all);
  assert.ok(!all.includes(TOKEN), all);
  assert.ok(!JSON.stringify(r.failover!.snapshot()).includes(TOKEN));
});
test("N4 mainnet log scrub: an RPC error that echoes the request path / query / password of a known endpoint is cut out of the line", () => {
  const urls = [`https://rpc.invalid/v2/${TOKEN}?k=${TOKEN}z`, `https://u:pw0rdSecret@fb.invalid/${TOKEN}y`];
  const line = `failed to get info: fake node for /v2/${TOKEN} and ?k=${TOKEN}z and /${TOKEN}y pw0rdSecret`;
  const out = g.scrubMainnetLine(line, urls);
  for (const bad of [TOKEN, "pw0rdSecret"]) assert.ok(!out.includes(bad), out);
  assert.match(g.scrubMainnetLine(`x https://rpc.invalid/v2/${TOKEN}`, urls), /https:\/\/rpc\.invalid\/\*\*\*/);
});
test("N4 keeper (real process): mainnet FATAL / log lines do not carry a short path token echoed in an RPC error", async () => {
  const d = tmp();
  const mf = path.join(d, "m.json"); fs.writeFileSync(mf, JSON.stringify({ ...structuredClone(FIX), cluster: "mainnet-beta", genesisHash: GENESIS_HASH.mainnet }));
  const key = path.join(d, "k.json"); fs.writeFileSync(key, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 }); fs.chmodSync(key, 0o600);
  const hk = path.join(d, "h.key"); fs.writeFileSync(hk, "k\n", { mode: 0o600 });
  const n = await fakeNode(GENESIS_HASH.mainnet, true);
  const r = await runKeeper({ LEAN_MANIFEST: mf, LEAN_CLUSTER: "mainnet-beta", CONFIRM_MAINNET: "yes", HERMES_KEY_FILE: hk, LEAN_RPC_URL: `${n.url}/v2/${TOKEN}`, LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: key, LEAN_RPC_PACE: "0" });
  n.close();
  assert.match(r.out, /DRY on mainnet|FATAL/, r.out);
  assert.ok(!r.out.includes(TOKEN), r.out);
});
test("F5 lean-discover masking: on mainnet origin + /*** for every url, api-key values always", () => {
  const t = `DISCOVER FAILED on all 1 endpoint(s): fetch failed https://rpc.invalid/v2/${TOKEN}?api-key=abc123 and https://b.invalid/${TOKEN}`;
  const strict = g.maskUrls(t, true);
  assert.ok(!strict.includes(TOKEN) && !strict.includes("abc123"), strict);
  assert.match(strict, /https:\/\/rpc\.invalid\/\*\*\* and https:\/\/b\.invalid\/\*\*\*$/);
  const loose = g.maskUrls(t, false);
  assert.ok(loose.includes(TOKEN), "non-mainnet masking is unchanged (short path kept)"); assert.ok(!loose.includes("abc123"));
});
