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
