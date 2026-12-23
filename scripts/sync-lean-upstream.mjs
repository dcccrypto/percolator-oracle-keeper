#!/usr/bin/env node
// Vendoring of aeyakovenko/percolator-cli src/lean (read-only upstream; we never push there).
//   node scripts/sync-upstream.mjs --check            verify vendor/ == UPSTREAM.json (sha256 per file): no local edits allowed
//   node scripts/sync-upstream.mjs --from <clone>     copy <clone>/src/lean/*.ts + bs58.d.ts + LICENSE, record the clone's HEAD sha
// Files are copied byte for byte; changes to behaviour belong in src/, never in vendor/.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, copyFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const V = join(root, "src/lean/vendor/percolator-cli");
const MANIFEST = join(V, "UPSTREAM.json");
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const listVendored = () => [
  ...readdirSync(join(V, "lean")).filter((f) => f.endsWith(".ts")).sort().map((f) => `lean/${f}`),
  "bs58.d.ts", "LICENSE",
];

// ---- companions (dcccrypto/percolator-lean companions clients), vendored from a git COMMIT, never from a working tree
const C = join(root, "src/lean/vendor/companions");
const CPROV = join(C, "PROVENANCE.json");
const COMPANION_FILES = ["feedrelay.ts", "launcher.ts", "risk.ts", "risk-keeper.ts", "risk-plan.ts", "risk-exit.ts", "earn-tranche.ts"];
// where a file lives in the companions tree when it is not client/<f> (the vendored name is the SDK's)
const SOURCE_PATH = { "earn-tranche.ts": "earn-tranche/client/tranche.ts" };
// the head clients import Toly's lean/ parsers through a path of the companions dev tree; the keeper has them vendored
const IMPORT_FROM = "../../work/percolator-cli-local/src/lean/", IMPORT_TO = "../percolator-cli/lean/";
const rewrite = (txt) => txt.split(IMPORT_FROM).join(IMPORT_TO);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
/** LEAN_REV of the vendored percolator-cli lean/abi.ts (never hardcoded here) */
const leanRev = () => { const m = /export const LEAN_REV = "([0-9a-f]+)"/.exec(readFileSync(join(V, "lean/abi.ts"), "utf8")); if (!m) throw new Error("LEAN_REV not found in vendored abi.ts"); return m[1]; };
const checkCompanions = () => {
  const m = JSON.parse(readFileSync(CPROV, "utf8")), problems = [];
  if (!m.files) { console.error("companions check FAILED: PROVENANCE.json has no files map"); process.exit(1); }
  for (const f of COMPANION_FILES) {
    const e = m.files[f];
    if (!e) { problems.push(`unrecorded ${f}`); continue; }
    if (!existsSync(join(C, f))) { problems.push(`missing ${f}`); continue; }
    const got = readFileSync(join(C, f));
    if (sha256(got) !== e.sha256) problems.push(`modified ${f}`);
    if (rewrite(Buffer.from(got).toString("utf8")) !== Buffer.from(got).toString("utf8")) problems.push(`${f} still has the dev-tree import path`);
  }
  if (problems.length) { console.error(`companions check FAILED (${m.commit}):\n  ${problems.join("\n  ")}`); process.exit(1); }
  console.log(`companions check ok: ${COMPANION_FILES.length} files == ${m.repo} ${String(m.commit).slice(0, 8)}; Core LEAN_REV ${leanRev()}`);
};

const args = process.argv.slice(2);
if (args[0] === "--check") {
  const m = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const have = listVendored(), want = Object.keys(m.files).sort();
  const problems = [];
  for (const f of have) if (!(f in m.files)) problems.push(`unrecorded file ${f}`);
  for (const f of want) if (!have.includes(f)) problems.push(`missing file ${f}`);
  for (const f of have) if (f in m.files && sha(join(V, f)) !== m.files[f]) problems.push(`modified ${f}`);
  if (problems.length) { console.error(`vendor check FAILED (pin ${m.commit}):\n  ${problems.join("\n  ")}`); process.exit(1); }
  console.log(`vendor check ok: ${have.length} files == percolator-cli ${m.commit.slice(0, 8)}`);
  checkCompanions();
} else if (args[0] === "--from" && args[1]) {
  const src = resolve(args[1]);
  const git = (...a) => execFileSync("git", ["-C", src, ...a], { encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--", "src")) { console.error("upstream clone has local changes under src/: refusing"); process.exit(1); }
  rmSync(join(V, "lean"), { recursive: true, force: true }); mkdirSync(join(V, "lean"), { recursive: true });
  for (const f of readdirSync(join(src, "src/lean")).filter((x) => x.endsWith(".ts"))) copyFileSync(join(src, "src/lean", f), join(V, "lean", f));
  copyFileSync(join(src, "src/bs58.d.ts"), join(V, "bs58.d.ts"));
  copyFileSync(join(src, "LICENSE"), join(V, "LICENSE"));
  const files = Object.fromEntries(listVendored().map((f) => [f, sha(join(V, f))]));
  writeFileSync(MANIFEST, JSON.stringify({ repo: "aeyakovenko/percolator-cli", commit, leanRev: `${leanRev()} (src/lean/abi.ts LEAN_REV)`, files }, null, 2) + "\n");
  console.log(`vendored ${Object.keys(files).length} files from ${commit.slice(0, 8)}`);
} else if (args[0] === "--companions" && args[1]) {
  // node scripts/sync-lean-upstream.mjs --companions <companions clone> [ref]   (default ref: HEAD of the clone; the files come from `git show ref:client/<f>`)
  const src = resolve(args[1]);
  const git = (...a) => execFileSync("git", ["-C", src, ...a], { encoding: "utf8", maxBuffer: 64 << 20 });
  const ref = args[2] ?? "HEAD", commit = git("rev-parse", ref).trim(), branch = git("rev-parse", "--abbrev-ref", ref).trim();
  mkdirSync(C, { recursive: true });
  const files = {};
  for (const f of COMPANION_FILES) {
    const orig = git("show", `${commit}:${SOURCE_PATH[f] ?? `client/${f}`}`);
    writeFileSync(join(C, f), rewrite(orig));
    files[f] = { sha256: sha256(readFileSync(join(C, f))), sourceSha256: sha256(Buffer.from(orig)), importRewritten: rewrite(orig) !== orig, ...(SOURCE_PATH[f] ? { sourcePath: SOURCE_PATH[f] } : {}) };
  }
  writeFileSync(CPROV, JSON.stringify({ repo: "local git ~/leanmig/companions-int (dcccrypto/percolator-lean companions, not yet a published package)", branch, commit,
    transform: `"${IMPORT_FROM}" -> "${IMPORT_TO}" in import paths only (the dev-tree path of Toly's lean/ parsers -> the keeper's vendored copy); nothing else is edited`,
    coreLeanRev: leanRev(), files }, null, 2) + "\n");
  console.log(`vendored ${COMPANION_FILES.length} companion clients from ${commit.slice(0, 8)} (${branch})`);
} else { console.error("usage: --check | --from <percolator-cli clone> | --companions <companions clone> [ref]"); process.exit(2); }
