/**
 * Service-level tests of the new-market path against a fake chain served over HTTP: the REAL scripts/lean-service.sh runs as a process (only the keepers are stubbed).
 * This file imports nothing from the fast path, so it loads on a head without it: the headline test FAILS there (a market launched right after a full pass is not in relay.json until the NEXT pass).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChain, newIds, serveRpc } from "./fastpath-test-helpers.ts";
import { GENESIS_HASH } from "../rpc-failover.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fastpath-svc-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms: number, step = 100) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(step); } return f(); };
const served = (d: string): string[] => { try { return JSON.parse(fs.readFileSync(path.join(d, "relay.json"), "utf8")).markets.map((m: { market: string }) => m.market); } catch { return []; } };

function manifestFile(chain: FakeChain, dir: string): string {
  const f = path.join(dir, "stack.json");
  fs.writeFileSync(f, JSON.stringify(chain.stackManifest({ network: "devnet", genesisHash: GENESIS_HASH.devnet, programs: { ...chain.stackManifest().programs } })));
  return f;
}
/** the fake RPC answers the devnet genesis hash (the scripts check it) */
async function rpc(chain: FakeChain) {
  const s = await serveRpc(chain);
  return s;
}
const ENV = (url: string) => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LEAN_CLUSTER: "devnet", LEAN_RPC_URL: url, LEAN_RPC_FALLBACKS: "off" });

/** a `node` shim: the keeper stub for src/lean-keeper.ts, the real node for everything else (tsx, the fast path) */
function nodeShim(): string {
  const bin = path.join(tmp(), "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\ncase "$*" in *lean-keeper.ts*) echo "keeper stub reload=$LEAN_RELOAD_MS $*"; exec sleep 600;; esac\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  return bin;
}

async function withService<T>(chain: FakeChain, o: { env?: Record<string, string>; fast?: boolean; seed?: (run: string) => void }, f: (ctx: { run: string; svc: string; log: () => string }) => Promise<T>): Promise<T> {
  const srv = await rpc(chain), dir = tmp(), svc = path.join(dir, "svc"), bin = nodeShim();
  const keypair = path.join(dir, "k.json"); fs.writeFileSync(keypair, "[]");
  if (o.seed) { fs.mkdirSync(path.join(svc, "run"), { recursive: true }); o.seed(path.join(svc, "run")); }
  let out = "";
  const p: ChildProcess = spawn("bash", [path.join(ROOT, "scripts/lean-service.sh")], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...ENV(srv.url), PATH: `${bin}:${process.env.PATH}`, LEAN_STACK_MANIFEST: manifestFile(chain, dir), LEAN_KEYPAIR: keypair, SVC_DIR: svc, DISCOVER_SECS: "120", LEAN_FASTPATH_MS: "300", LEAN_DISCOVER_MAX: "40", ...(o.fast === false ? { LEAN_FASTPATH: "0" } : {}), ...o.env } });
  p.stdout!.on("data", (c) => (out += c)); p.stderr!.on("data", (c) => (out += c));
  const exited = new Promise<void>((r) => p.on("exit", () => r()));
  try { return await f({ run: path.join(svc, "run"), svc, log: () => out }); }
  finally {
    p.kill("SIGTERM"); await Promise.race([exited, sleep(12_000)]);
    if (p.exitCode === null) p.kill("SIGKILL");
    // the SIGKILL path would leave the fast path and keepers behind: stop exactly the pids the service printed
    for (const m of out.matchAll(/started (?:fast path|relay keeper|rc keeper) pid (\d+)/g)) { try { process.kill(Number(m[1])); } catch { /* gone */ } }
    await srv.close();
  }
}

test("SERVICE: a market launched right after a full pass is in relay.json within seconds (the base head waits for the next pass, minutes later)", { timeout: 90_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids);
  const first = chain.launch({ verified: 2 });
  await withService(chain, {}, async ({ run, log }) => {
    assert.ok(await until(() => served(run).includes(first.market.toBase58()), 30_000), `first pass serves the old market\n${log()}`);
    const t0 = Date.now();
    const m = chain.launch({ verified: 0 }); await sleep(400); chain.activate(m.record, 2);   // Activate lands a moment after the launch
    const ok = await until(() => served(run).includes(m.market.toBase58()), 15_000, 50);
    const dt = Date.now() - t0;
    assert.ok(ok, `the new market must be served within 15 s of its launch; the next full pass is 120 s away\n${log()}`);
    assert.ok(dt < 8_000, `served ${dt} ms after launch`);
    assert.ok(served(run).includes(first.market.toBase58()), "the old market is still served");
  });
});

test("SERVICE: LEAN_FASTPATH=0 is the old behaviour (the rollback switch): the new market waits for the next pass", { timeout: 60_000 }, async () => {
  const chain = new FakeChain(newIds()); const first = chain.launch({ verified: 2 });
  await withService(chain, { fast: false }, async ({ run, log }) => {
    assert.ok(await until(() => served(run).includes(first.market.toBase58()), 30_000), log());
    const m = chain.launch({ verified: 2 });
    assert.equal(await until(() => served(run).includes(m.market.toBase58()), 6_000), false, "no fast path: not served before the next pass");
    assert.equal(fs.existsSync(path.join(run, "fastpath-health.json")), false);
  });
});

test("SERVICE: the fast path is restarted when it dies, and a market launched while it was dead is served after the restart (missed event + process restart)", { timeout: 90_000 }, async () => {
  const chain = new FakeChain(newIds()); chain.launch({ verified: 2 });
  await withService(chain, { env: { DISCOVER_SECS: "120" } }, async ({ run, log }) => {
    assert.ok(await until(() => fs.existsSync(path.join(run, "fastpath-health.json")), 30_000), log());
    const pid = Number(/started fast path pid (\d+)/.exec(log())![1]);
    process.kill(pid, "SIGKILL");
    const m = chain.launch({ verified: 2 });   // launched while the fast path is dead
    assert.ok(await until(() => /fast path died: restarting/.test(log()), 45_000, 250), `ensure_children restarts it (every 30 s)\n${log()}`);
    assert.ok(await until(() => served(run).includes(m.market.toBase58()), 20_000), `served after the restart\n${log()}`);
  });
});


test("SERVICE: the first market of an EMPTY stack (no keeper running yet) is served by the fast path: relay.json AND a started relay keeper within ~15 s", { timeout: 90_000 }, async () => {
  const chain = new FakeChain(newIds());   // no market at all: the first pass finds nothing to serve, no keeper is started
  await withService(chain, {}, async ({ run, svc, log }) => {
    assert.ok(await until(() => fs.existsSync(path.join(run, "last-discover-ok-ts")) && fs.existsSync(path.join(run, "relay.json")), 30_000), log());
    assert.equal(served(run).length, 0); assert.equal(fs.existsSync(path.join(svc, "logs/keeper-relay.log")), false, "no keeper while nothing is served");
    const m = chain.launch({ verified: 2 });
    assert.ok(await until(() => served(run).includes(m.market.toBase58()), 15_000, 50), `fast path admits it\n${log()}`);
    assert.ok(await until(() => { try { return /keeper stub/.test(fs.readFileSync(path.join(svc, "logs/keeper-relay.log"), "utf8")); } catch { return false; } }, 15_000), `the relay keeper is started on the current files, not after the next pass\n${log()}`);
  });
});

test("SERVICE: LEAN_FASTPATH=0 leaves nothing of the fast path behind (stale health file and fast.json removed) and keeps the old 5 s keeper reload; enabled it is 2 s", { timeout: 90_000 }, async () => {
  for (const fast of [false, true]) {
    const chain = new FakeChain(newIds()); const first = chain.launch({ verified: 2 });
    await withService(chain, { fast, seed: (run) => { fs.writeFileSync(path.join(run, "fastpath-health.json"), "{}"); fs.writeFileSync(path.join(run, "fast.json"), JSON.stringify({ markets: [{ name: "relay-x", symbol: "X", cfg: "c", market: "x", atMs: Date.now() }] })); fs.writeFileSync(path.join(run, "fast-state.json"), "{}"); } }, async ({ run, svc, log }) => {
      assert.ok(await until(() => served(run).includes(first.market.toBase58()), 30_000), log());
      assert.ok(await until(() => { try { return /keeper stub/.test(fs.readFileSync(path.join(svc, "logs/keeper-relay.log"), "utf8")); } catch { return false; } }, 15_000), log());
      const k = fs.readFileSync(path.join(svc, "logs/keeper-relay.log"), "utf8");
      assert.match(k, new RegExp(`reload=${fast ? 2000 : 5000} `));
      if (!fast) { assert.equal(fs.existsSync(path.join(run, "fastpath-health.json")), false); assert.equal(fs.existsSync(path.join(run, "fast.json")), false); assert.ok(!served(run).includes("x")); }
    });
  }
});

test("SERVICE: a FAILING first discovery does not start keepers on files an earlier run left behind (the fast-path keeper start waits for one successful pass)", { timeout: 60_000 }, async () => {
  const chain = new FakeChain(newIds()); chain.launch({ verified: 2 }); chain.fail = { n: 100_000, status: 500 };
  await withService(chain, { seed: (run) => { fs.writeFileSync(path.join(run, "relay.json"), JSON.stringify({ program: "p", markets: [{ name: "relay-x", symbol: "X", cfg: "c", market: "x" }] })); fs.writeFileSync(path.join(run, "manifest.json"), JSON.stringify({ percolator: "p", dex: "d", markets: { X: { market: "x" } } })); } }, async ({ svc, log }) => {
    assert.ok(await until(() => /discover rc=/.test(log()), 30_000), log());
    await sleep(8_000);   // > one 5 s step of the sleep loop
    assert.equal(fs.existsSync(path.join(svc, "logs/keeper-relay.log")), false, `no keeper while discovery has never succeeded in this run\n${log()}`);
  });
});
