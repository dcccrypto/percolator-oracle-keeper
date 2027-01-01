#!/usr/bin/env node
// node keeper-kit/start.mjs [--dry], from any folder. See README.md beside this file
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// an older Node can not load one of the libraries and would end in a page of its own errors
const [major, minor] = process.versions.node.split(".").map(Number);
if (!(major >= 23 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19))) { console.log(`This needs Node 20.19 or newer in line 20, or Node 22.12 or newer. This is Node ${process.versions.node}. Nothing was started.`); process.exit(1); }

// the first start of a fresh clone installs what it needs, as the lockfile says it
const root = fileURLToPath(new URL("..", import.meta.url));
if (![".modules.yaml", ".package-lock.json"].some((f) => fs.existsSync(path.join(root, "node_modules", f)))) {
  console.log("First start: installing what it needs (up to a minute or so).");
  const r = spawnSync("npx", ["-y", "pnpm@9", "--dir", root, "install", "--prod", "--frozen-lockfile"], { stdio: "inherit", env: { ...process.env, npm_config_update_notifier: "false" } });
  if (r.status !== 0) { console.log("The installation failed (see above). Nothing was started."); process.exit(1); }
}

const { register } = await import("tsx/esm/api");
register();
const { main } = await import("../src/lean/kit/kit.ts");
await main(path.join(os.homedir(), ".percolator-keeper"), process.argv.slice(2));
