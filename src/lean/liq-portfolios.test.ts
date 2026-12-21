import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { loadLeanConfig, MAX_TAKEOVER_PORTFOLIOS } from "./config.ts";

const FIX = () => JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__/local-opened.json"), "utf8"));
const keys = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey.toBase58());

test("LIQ_PORTFOLIOS: a comma list of takeover portfolios (one has only 8 leg slots), merged with LIQ_PORTFOLIO, without duplicates", () => {
  const ks = keys(12);
  const cfg = loadLeanConfig(FIX(), { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0], LIQ_PORTFOLIOS: ` ${ks.join(" , ")} ,` });
  assert.equal(cfg.liqMode, "takeover");
  assert.deepEqual(cfg.takeoverPortfolios.map((k) => k.toBase58()), ks);
  assert.equal(loadLeanConfig(FIX(), { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0] }).takeoverPortfolios.length, 1, "single LIQ_PORTFOLIO unchanged");
});

test("LIQ_PORTFOLIOS: more than MAX_TAKEOVER_PORTFOLIOS or a malformed key is refused at boot", () => {
  assert.equal(MAX_TAKEOVER_PORTFOLIOS, 64);
  assert.throws(() => loadLeanConfig(FIX(), { LEAN_CLUSTER: "local", LIQ_PORTFOLIOS: keys(65).join(",") }), /at most 64/);
  assert.equal(loadLeanConfig(FIX(), { LEAN_CLUSTER: "local", LIQ_PORTFOLIOS: keys(64).join(",") }).takeoverPortfolios.length, 64);
  assert.throws(() => loadLeanConfig(FIX(), { LEAN_CLUSTER: "local", LIQ_PORTFOLIOS: `${keys(1)[0]},not-a-key` }), /takeover portfolio/);
});

test("takeover portfolio cap counts the deduped union of all four variables", () => {
  const ks = keys(66);
  assert.throws(() => loadLeanConfig(FIX(), { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0], LIQ_PORTFOLIO_LONG: ks[1], LIQ_PORTFOLIO_SHORT: ks[2], LIQ_PORTFOLIOS: ks.slice(3, 3 + 62).join(",") }), /at most 64/);
  assert.equal(loadLeanConfig(FIX(), { LEAN_CLUSTER: "local", LIQ_PORTFOLIO: ks[0], LIQ_PORTFOLIOS: ks.slice(0, 64).join(",") }).takeoverPortfolios.length, 64, "duplicates do not count twice");
});

test("lean-service.sh LIQ_PORTFOLIO_FILE parsing: comments, blank lines, tabs, CRLF, inline notes", () => {
  const sh = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/lean-service.sh"), "utf8");
  const m = sh.match(/if \[ -n "\$\{LIQ_PORTFOLIO_FILE:-\}" \][\s\S]*?\n  fi\n/);
  assert.ok(m, "block present");
  const [a, b] = keys(2);
  const f = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "liqf-")), "pf.txt");
  fs.writeFileSync(f, `# takeover portfolios\r\n\r\n  ${a}\t# first\r\n${b}\r\n\r\n`);
  const { execFileSync } = require_cp();
  const out = execFileSync("bash", ["-c", `set -u; extra=(); f() { local role=relay; ${m![0]} printf '%s\\n' "\${extra[@]}"; }; f`], { env: { ...process.env, LIQ_PORTFOLIO_FILE: f }, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(out, [`LIQ_PORTFOLIO=${a}`, `LIQ_PORTFOLIOS=${a},${b}`]);
  fs.writeFileSync(f, `${a}\n`);
  const one = execFileSync("bash", ["-c", `set -u; extra=(); f() { ${m![0]} printf '%s\\n' "\${extra[@]}"; }; f`], { env: { ...process.env, LIQ_PORTFOLIO_FILE: f }, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(one, [`LIQ_PORTFOLIO=${a}`, `LIQ_PORTFOLIOS=${a}`], "old single-line file still works");
});
import { createRequire } from "node:module";
function require_cp() { return createRequire(import.meta.url)("node:child_process"); }
