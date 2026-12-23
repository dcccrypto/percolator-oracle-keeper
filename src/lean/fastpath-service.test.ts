/**
 * The full discover pass (scripts/lean-discover.ts, a real process) against a fake chain served over HTTP: it must not drop a market the fast path admitted while it was running, and its output shape is unchanged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { FastPath } from "./fastpath.ts";
import { relayEntry } from "./discover.ts";
import { FakeChain, key, newIds, recordBytes, serveRpc } from "./fastpath-test-helpers.ts";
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

test("RACE: a market the fast path admits while a full pass is in flight is NOT dropped when that pass (older snapshot) writes relay.json", { timeout: 60_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), srv = await rpc(chain), dir = tmp(), run = path.join(dir, "run"); fs.mkdirSync(run);
  const old = chain.launch({ verified: 2 });
  fs.writeFileSync(path.join(run, "relay.json"), JSON.stringify({ program: ids.relayProgram.toBase58(), markets: [relayEntry(old.market, old.relay)] }));   // already served by an earlier pass
  fs.writeFileSync(path.join(run, "admitted.json"), JSON.stringify([old.market.toBase58()]));
  chain.delayMs.getProgramAccounts = 700;      // a slow pass: the snapshot is taken early, the write comes late
  const stackFile = manifestFile(chain, dir);
  const pass = spawn(process.execPath, ["--import", "tsx/esm", "scripts/lean-discover.ts", "--stack", stackFile, "--out", run], { cwd: ROOT, env: ENV(srv.url), stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; pass.stdout!.on("data", (c) => (out += c)); pass.stderr!.on("data", (c) => (out += c));
  const done = new Promise<number | null>((r) => pass.on("exit", (c) => r(c)));
  try {
    // wait until the pass has taken its relay snapshot (first getProgramAccounts answered), then launch + activate + fast-admit
    assert.ok(await until(() => chain.reads("getProgramAccounts") >= 1, 20_000, 20));
    await sleep(900);
    const m = chain.launch({ verified: 2 });
    chain.delayMs.getProgramAccounts = 0;
    const fp = new FastPath({ conn: chain, outDir: run, log: () => {}, stack: { percolator: ids.percolator, relayProgram: ids.relayProgram, dex: ids.dex, launcher: ids.launcher, cfgs: [ids.cfg, ids.cfg2], protocolOwner: ids.owner.toBase58(), max: 40 } });
    const r = await fp.tick();
    assert.deepEqual(r.admitted, [m.market.toBase58()], "the fast path admitted it while the pass was running");
    assert.equal(await done, 0, out);
    assert.deepEqual(new Set(served(run)), new Set([old.market.toBase58(), m.market.toBase58()]), `the slow pass must keep the fast admission\n${out}`);
    assert.match(out, /fast-admitted kept 1/);
    // and the admitted.json the pass wrote still has it (sticky admission)
    assert.ok(JSON.parse(fs.readFileSync(path.join(run, "admitted.json"), "utf8")).includes(m.market.toBase58()));
  } finally { pass.kill("SIGKILL"); await srv.close(); }
});

test("full pass equivalence: with no fast.json the pass writes exactly the entries relayEntry() builds (the keeper's relay.json shape is unchanged)", { timeout: 60_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), srv = await rpc(chain), dir = tmp(), run = path.join(dir, "run");
  const a = chain.launch({ verified: 2 }), b = chain.launch({ verified: 0 }), c = chain.launch({ verified: 2, guardian: ids.relayProgram });
  // async spawn: the fake RPC server lives in THIS process, a spawnSync would block it and deadlock the child
  const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/lean-discover.ts", "--stack", manifestFile(chain, dir), "--out", run], { cwd: ROOT, env: ENV(srv.url), stdio: ["ignore", "pipe", "pipe"] });
  let so = ""; child.stdout!.on("data", (x) => (so += x)); child.stderr!.on("data", (x) => (so += x));
  const status = await new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
  await srv.close();
  assert.equal(status, 0, so);
  const got = JSON.parse(fs.readFileSync(path.join(run, "relay.json"), "utf8"));
  assert.deepEqual(got, { program: ids.relayProgram.toBase58(), markets: [relayEntry(a.market, a.relay)] }, "only the activated, canonical, owner-guarded market; b is not activated, c has a stranger guardian");
  void b; void c;
});

test("STICKY: a market the fast path admitted and Unverify then reset to verified 0 stays served after the next full pass", { timeout: 60_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), srv = await rpc(chain), dir = tmp(), run = path.join(dir, "run"); fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, "relay.json"), JSON.stringify({ program: ids.relayProgram.toBase58(), markets: [] }));
  try {
    const m = chain.launch({ verified: 2 });
    const fp = new FastPath({ conn: chain, outDir: run, log: () => {}, stack: { percolator: ids.percolator, relayProgram: ids.relayProgram, dex: ids.dex, launcher: ids.launcher, cfgs: [ids.cfg, ids.cfg2], protocolOwner: ids.owner.toBase58(), max: 40 } });
    assert.deepEqual((await fp.tick()).admitted, [m.market.toBase58()]);
    chain.activate(m.record, 0);      // Unverify: the pass has NEVER seen this record verified
    const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/lean-discover.ts", "--stack", manifestFile(chain, dir), "--out", run], { cwd: ROOT, env: ENV(srv.url), stdio: ["ignore", "pipe", "pipe"] });
    let so = ""; child.stdout!.on("data", (x) => (so += x)); child.stderr!.on("data", (x) => (so += x));
    assert.equal(await new Promise<number | null>((res) => child.on("exit", (c) => res(c))), 0, so);
    assert.deepEqual(served(run), [m.market.toBase58()], `sticky admission carried over from the fast path\n${so}`);
  } finally { await srv.close(); }
});

test("B4: a second, un-activated record for the same market (held by a stranger) never displaces the activated one in the full pass", { timeout: 60_000 }, async () => {
  const ids = newIds(), chain = new FakeChain(ids), srv = await rpc(chain), dir = tmp(), run = path.join(dir, "run");
  try {
    const a = chain.launch({ verified: 2 });
    chain.set(key(), ids.launcher, recordBytes({ cfg: ids.cfg, market: a.market, adapterCfg: key(), verified: 0, launchSlot: 1n }));   // later in scan order, un-activated, other relay cfg
    const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/lean-discover.ts", "--stack", manifestFile(chain, dir), "--out", run], { cwd: ROOT, env: ENV(srv.url), stdio: ["ignore", "pipe", "pipe"] });
    let so = ""; child.stdout!.on("data", (x) => (so += x)); child.stderr!.on("data", (x) => (so += x));
    assert.equal(await new Promise<number | null>((res) => child.on("exit", (c) => res(c))), 0, so);
    assert.deepEqual(served(run), [a.market.toBase58()], so);
  } finally { await srv.close(); }
});

test("a full pass hands the stack manifest's coreRules on to the keepers; without the key none is written", { timeout: 60_000 }, async () => {
  for (const rules of ["portfolio-v1", undefined]) {
    const ids = newIds(), chain = new FakeChain(ids), srv = await rpc(chain), dir = tmp(), run = path.join(dir, "run"); chain.launch({ verified: 2 });
    const f = manifestFile(chain, dir); if (rules) fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), coreRules: rules }));
    const child = spawn(process.execPath, ["--import", "tsx/esm", "scripts/lean-discover.ts", "--stack", f, "--out", run], { cwd: ROOT, env: ENV(srv.url), stdio: ["ignore", "pipe", "pipe"] });
    let so = ""; child.stdout!.on("data", (x) => (so += x)); child.stderr!.on("data", (x) => (so += x));
    const status = await new Promise<number | null>((res) => child.on("exit", (code) => res(code))); await srv.close(); assert.equal(status, 0, so);
    const got = JSON.parse(fs.readFileSync(path.join(run, "manifest.json"), "utf8")); assert.equal(got.coreRules, rules); assert.equal("coreRules" in got, rules !== undefined);
  }
});
