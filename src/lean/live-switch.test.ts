// K-5: the Lean keeper honours the shared fail-safe dry-run switch (src/dry-run-switch.ts): DRY_RUN / KEEPER_DRY_RUN / --dry-run make it dry even with --live or LEAN_LIVE=1,
// both in the entry point (lean-keeper.ts) and in the service script (scripts/lean-service.sh), which used to hard-code --live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, "../..");
const SERVICE = path.join(ROOT, "scripts/lean-service.sh");
const CLEAN = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };

/** run the REAL entry point up to its first lines: it reads the fixture manifest (the cluster is needed for the mainnet guards), logs the mode decision, then fails on the missing LEAN_RPC_URL before any network */
const FIXTURE_MANIFEST = path.join(HERE, "__fixtures__/local-opened.json");
function entry(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, ["--import", "tsx/esm", path.join(ROOT, "src/lean-keeper.ts"), ...args], { cwd: ROOT, env: { ...CLEAN, LEAN_MANIFEST: FIXTURE_MANIFEST, ...env }, encoding: "utf8", timeout: 30_000 });
  return `${r.stdout}\n${r.stderr}`;
}
test("lean-keeper entry: --live with DRY_RUN=true / KEEPER_DRY_RUN=1 / an unrecognised value is DRY and says so", () => {
  for (const env of [{ DRY_RUN: "true" }, { KEEPER_DRY_RUN: "1" }, { DRY_RUN: "yes" }, { DRY_RUN: "banana" }, { LEAN_LIVE: "1", KEEPER_DRY_RUN: "true" }] as Record<string, string>[]) {
    const out = entry(env.LEAN_LIVE ? [] : ["--live"], env);
    assert.match(out, /lean keeper mode: DRY/, JSON.stringify(env) + "\n" + out);
    assert.doesNotMatch(out, /lean keeper mode: LIVE/);
  }
  assert.match(entry(["--live", "--dry-run"], {}), /lean keeper mode: DRY/);
  assert.match(entry(["--live"], { DRY_RUN: "banana" }), /unrecognised value/);
});
test("lean-keeper entry: --live alone is LIVE, DRY_RUN=0 / off / empty does not turn it dry, no flag is DRY", () => {
  for (const env of [{}, { DRY_RUN: "0" }, { KEEPER_DRY_RUN: "off" }, { DRY_RUN: "" }] as Record<string, string>[]) assert.match(entry(["--live"], env), /lean keeper mode: LIVE/, JSON.stringify(env));
  assert.match(entry([], { LEAN_LIVE: "1" }), /lean keeper mode: LIVE/);
  assert.match(entry([], {}), /lean keeper mode: DRY/);
});

/** run the REAL lean-service.sh in a scratch tree with a stub tsx (discovery) and a stub node (the keeper): returns the arguments the keeper process was started with */
async function serviceArgs(env: Record<string, string>): Promise<string[]> {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lean-svc-"));
  fs.mkdirSync(path.join(d, "scripts")); fs.mkdirSync(path.join(d, "node_modules/.bin"), { recursive: true }); fs.mkdirSync(path.join(d, "bin")); fs.mkdirSync(path.join(d, "svc"));
  fs.copyFileSync(SERVICE, path.join(d, "scripts/lean-service.sh"));
  // stub discovery: one relay market, no RC
  fs.writeFileSync(path.join(d, "node_modules/.bin/tsx"), `#!/bin/bash
out=""; while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done
mkdir -p "$out"; echo '{"program":"RP","markets":[{"name":"relay-m","cfg":"C","market":"M"}]}' > "$out/relay.json"; echo '{"program":"RC","markets":[]}' > "$out/rc.json"; echo '{"percolator":"P","dex":"D"}' > "$out/manifest.json"
`, { mode: 0o755 });
  // stub node: records the arguments of the KEEPER (the service also starts the new-market fast path with node: not recorded), then waits
  fs.writeFileSync(path.join(d, "bin/node"), `#!/bin/bash\ncase "$*" in *lean-keeper.ts*) echo "$@" >> "${d}/node-args.txt";; esac\nexec sleep 30\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(d, "key.json"), "[]"); fs.writeFileSync(path.join(d, "stack.json"), "{}");
  const p = spawn("bash", [path.join(d, "scripts/lean-service.sh")], { cwd: d, env: { ...CLEAN, PATH: `${path.join(d, "bin")}:${CLEAN.PATH}`, LEAN_STACK_MANIFEST: path.join(d, "stack.json"), LEAN_KEYPAIR: path.join(d, "key.json"), SVC_DIR: path.join(d, "svc"), DISCOVER_SECS: "600", ...env }, stdio: "ignore" });
  const f = path.join(d, "node-args.txt");
  for (let i = 0; i < 100 && !fs.existsSync(f); i++) await new Promise((r) => setTimeout(r, 100));
  p.kill("SIGTERM"); await new Promise((r) => { p.on("exit", r); setTimeout(r, 8_000); });
  const line = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n")[0] : "";
  fs.rmSync(d, { recursive: true, force: true });
  return line.split(/\s+/).filter(Boolean);
}
test("lean-service.sh: the keepers get --live by default and only then", async () => {
  const a = await serviceArgs({});
  assert.ok(a.includes("--live"), a.join(" ")); assert.ok(!a.includes("--dry-run"));
});
test("lean-service.sh: DRY_RUN=true / KEEPER_DRY_RUN=1 / yes / an unrecognised value start the keepers WITHOUT --live", async () => {
  for (const env of [{ DRY_RUN: "true" }, { KEEPER_DRY_RUN: "1" }, { DRY_RUN: "YES" }, { KEEPER_DRY_RUN: "banana" }] as Record<string, string>[]) {
    const a = await serviceArgs(env);
    assert.ok(a.length > 0, "the keeper was started");
    assert.ok(!a.includes("--live"), `${JSON.stringify(env)} -> ${a.join(" ")}`);
    assert.ok(a.includes("--dry-run"));
  }
});
test("lean-service.sh: DRY_RUN=0 / off / empty keep the service live", async () => {
  for (const env of [{ DRY_RUN: "0" }, { KEEPER_DRY_RUN: "off" }, { DRY_RUN: "" }] as Record<string, string>[]) assert.ok((await serviceArgs(env)).includes("--live"), JSON.stringify(env));
});
// K-5 x mainnet guards (#557): the two switches compose. resolveLive decides whether the run is ASKED to sign (mainnet: only --live); the dry-run switch then wins over it.
import { leanLiveDecision } from "./live-switch.ts";
import { resolveLive } from "./mainnet-guard.ts";
test("composed: mainnet ignores LEAN_LIVE=1 and the dry-run switch still wins over --live on every cluster", () => {
  for (const cluster of ["devnet", "local", "mainnet"] as const) {
    const live = (env: Record<string, string>, argv: string[]) => { const a = resolveLive(cluster, argv, env); return leanLiveDecision(env, argv, a.live).live; };
    assert.equal(live({}, ["--live"]), true, `${cluster} --live`);
    assert.equal(live({ DRY_RUN: "1" }, ["--live"]), false, `${cluster} DRY_RUN wins`);
    assert.equal(live({ KEEPER_DRY_RUN: "banana" }, ["--live"]), false, `${cluster} stray value is dry`);
    assert.equal(live({}, ["--live", "--dry-run"]), false, `${cluster} --dry-run wins`);
    assert.equal(live({ LEAN_LIVE: "1" }, []), cluster !== "mainnet", `${cluster} LEAN_LIVE alone`);
    assert.equal(live({ LEAN_LIVE: "1", DRY_RUN: "true" }, []), false, `${cluster} LEAN_LIVE + DRY_RUN`);
  }
});
test("lean-service.sh: the dry-run switch wins in the reported mode too (devnet and mainnet-beta with LEAN_SERVICE_LIVE=1)", () => {
  const run = (env: Record<string, string>) => spawnSync("bash", [SERVICE], { cwd: ROOT, env: { ...CLEAN, LEAN_STACK_MANIFEST: "x", LEAN_KEYPAIR: "x", SVC_DIR: "x", LEAN_SERVICE_CHECK_ONLY: "1", ...env }, encoding: "utf8" }).stdout;
  assert.match(run({}), /cluster=devnet mode=live/);
  assert.match(run({ DRY_RUN: "1" }), /cluster=devnet mode=dry/);
  assert.match(run({ KEEPER_DRY_RUN: "banana" }), /cluster=devnet mode=dry/);
  const main = { LEAN_CLUSTER: "mainnet-beta", LEAN_RPC_URL: "https://rpc.example", CONFIRM_MAINNET: "yes", LEAN_SERVICE_LIVE: "1" };
  assert.match(run(main), /cluster=mainnet-beta mode=live/);
  assert.match(run({ ...main, DRY_RUN: "true" }), /cluster=mainnet-beta mode=dry/);
});
