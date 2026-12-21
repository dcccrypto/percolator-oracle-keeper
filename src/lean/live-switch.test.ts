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

/** run the REAL entry point up to its first lines: it fails on the missing manifest right after the mode decision, before any network */
function entry(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, ["--import", "tsx/esm", path.join(ROOT, "src/lean-keeper.ts"), ...args], { cwd: ROOT, env: { ...CLEAN, ...env }, encoding: "utf8", timeout: 30_000 });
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
  // stub node: records its arguments, then waits
  fs.writeFileSync(path.join(d, "bin/node"), `#!/bin/bash\necho "$@" >> "${d}/node-args.txt"\nexec sleep 30\n`, { mode: 0o755 });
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
