#!/usr/bin/env node
// node keeper-kit/start.mjs, from any folder. No options: see README.md beside this file
import os from "node:os";
import path from "node:path";
import { register } from "tsx/esm/api";

register();
const { main } = await import("../src/lean/kit/kit.ts");
await main(path.join(os.homedir(), ".percolator-keeper"), process.argv.slice(2));
