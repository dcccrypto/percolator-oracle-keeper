#!/usr/bin/env node
/**
 * One-command launcher for the Percolator devnet keeper kit.
 * Works from any working directory (including an empty folder) by registering tsx in-process,
 * and scrubs the OS process title immediately so RPC URLs or mistyped values never sit in `ps`.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

process.title = "percolator-keeper";

const require = createRequire(import.meta.url);
const tsxApiUrl = pathToFileURL(require.resolve("tsx/esm/api")).href;
const { register } = await import(tsxApiUrl);
register();

await import("../src/lean/kit/cli.ts");
