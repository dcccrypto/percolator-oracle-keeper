#!/usr/bin/env node
/**
 * One-command launcher for the Percolator devnet keeper kit.
 * Works from any working directory (including an empty folder) by resolving tsx from this repository.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const tsxLoader = pathToFileURL(require.resolve("tsx/esm")).href;
const cliPath = fileURLToPath(new URL("../src/lean/kit/cli.ts", import.meta.url));

const res = spawnSync(
  process.execPath,
  ["--import", tsxLoader, cliPath, ...process.argv.slice(2)],
  { stdio: "inherit", env: process.env },
);

if (res.error) {
  console.error(`keeper-kit: failed to launch (${res.error.message})`);
  process.exit(1);
}
process.exit(res.status ?? (res.signal ? 1 : 0));
