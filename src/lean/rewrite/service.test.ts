/** The entry point and the service script: what they refuse before anything is read from a cluster or signed. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Keypair } from "@solana/web3.js";

const ROOT = path.resolve(import.meta.dirname, "../../.."), key = () => Keypair.generate().publicKey.toBase58();
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "lean-rewrite-")), manifest = (o: Record<string, unknown> = {}) => { const f = path.join(dir(), "manifest.json"); fs.writeFileSync(f, JSON.stringify({ network: "devnet", coreRules: "rewrite-v1", genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", dex: key(), programs: { percolator: { id: key() } }, markets: {}, ...o }, null, 1)); return f; };
// nothing of the caller's environment decides here; port 9 answers nobody
const run = (cmd: string, args: string[], env: Record<string, string>) => { const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, LEAN_RPC_URL: "http://127.0.0.1:9", LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: "/nowhere/key.json", ...env } }); return { code: r.status, text: `${r.stdout}${r.stderr}` }; };
const keeper = (env: Record<string, string>, ...args: string[]) => run("node", ["--import", "tsx/esm", "src/lean-keeper.ts", ...args], env), service = (env: Record<string, string>) => run("bash", ["scripts/lean-rewrite.sh"], { SVC_DIR: dir(), ...env });

test("coreRules rewrite-v1 starts the keeper of the rewritten Core; live without a journal is refused before the network is asked", () => {
  const r = keeper({ LEAN_STACK_MANIFEST: manifest() }, "--live"); assert.notEqual(r.code, 0); assert.match(r.text, /rewrite keeper mode: LIVE/); assert.match(r.text, /refusing to run LIVE without an in-flight journal/);
});
test("a manifest of another cluster, a launcher without its cfg and the retired long/short settings are refused", () => {
  for (const [env, why] of [[{ LEAN_STACK_MANIFEST: manifest({ genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }) }, /genesis/i], [{ LEAN_STACK_MANIFEST: manifest({ programs: { percolator: { id: key() }, launcher: { id: key() }, feed_relay: { id: key() } } }) }, /launcherCfg/], [{ LEAN_STACK_MANIFEST: manifest(), LIQ_PORTFOLIO_LONG: key() }, /LIQ_PORTFOLIO_LONG is not used/]] as [Record<string, string>, RegExp][]) {
    const r = keeper(env); assert.notEqual(r.code, 0); assert.match(r.text, why);
  }
});
test("mainnet needs its explicit confirmation here too", () => {
  const r = keeper({ LEAN_STACK_MANIFEST: manifest({ network: "mainnet-beta", genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }), LEAN_CLUSTER: "mainnet-beta" }, "--live"); assert.notEqual(r.code, 0); assert.match(r.text, /CONFIRM_MAINNET/);
});
test("the service script: settings, dry-run switch, and what it refuses", () => {
  const file = path.join(dir(), "takers.txt"); fs.writeFileSync(file, `# ours\n${key()}\n\n${key()} # second\n`); const M = manifest(), only = { LEAN_STACK_MANIFEST: M, LEAN_SERVICE_CHECK_ONLY: "1" };
  assert.equal(service({ ...only, LIQ_PORTFOLIO_FILE: file }).text.trim(), "lean-rewrite: cluster=devnet mode=--live takeover portfolios=2"); assert.match(service(only).text, /takeover portfolios=0/);
  for (const v of ["1", "true", " yes ", "on"]) assert.match(service({ ...only, DRY_RUN: v }).text, /mode=--dry-run/); for (const v of ["", "0", "false", "OFF"]) assert.match(service({ ...only, KEEPER_DRY_RUN: v }).text, /mode=--live/);
  for (const [env, why] of [[{ ...only, LEAN_CLUSTER: "mainnet-beta" }, /must be devnet or local/], [{ ...only, LEAN_STACK_MANIFEST: manifest({ coreRules: "v2" }) }, /no coreRules/], [{ ...only, LIQ_PORTFOLIO_FILE: "/nowhere/list" }, /no file/]] as [Record<string, string>, RegExp][]) { const r = service(env); assert.equal(r.code, 2); assert.match(r.text, why); }
});
test("the vendored clients are the recorded ones", () => {
  const base = path.join(ROOT, "src/lean/rewrite/vendor"), want = JSON.parse(fs.readFileSync(path.join(base, "PROVENANCE.json"), "utf8")).sha256 as Record<string, string>, have: Record<string, string> = {};
  const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name !== "PROVENANCE.json") have[path.relative(base, p)] = createHash("sha256").update(fs.readFileSync(p)).digest("hex"); } }; walk(base); assert.deepEqual(have, want);
});
