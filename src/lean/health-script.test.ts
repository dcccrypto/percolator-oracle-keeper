import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/lean-health.sh");

/** a service dir with a fresh successful discovery and one healthy relay keeper; `cut` = the discover-cut file content (null = file absent) */
function svc(cut: string | null) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lean-health-")), r = path.join(d, "run"); fs.mkdirSync(r);
  fs.writeFileSync(path.join(r, "relay.json"), JSON.stringify({ program: "x", markets: [{ cfg: "c" }] }));
  fs.writeFileSync(path.join(r, "rc.json"), JSON.stringify({ program: "x", markets: [] }));
  fs.writeFileSync(path.join(r, "last-discover-ok-ts"), String(Math.floor(Date.now() / 1000)));
  fs.writeFileSync(path.join(r, "health-relay.json"), JSON.stringify({ health: { code: 0, uptimeSec: 5, reasons: [] } }));
  if (cut !== null) fs.writeFileSync(path.join(r, "discover-cut"), cut);
  const res = spawnSync("bash", [SCRIPT, d], { encoding: "utf8" });
  return { code: res.status, out: JSON.parse(res.stdout.trim().split("\n").pop()!) };
}

test("lean-health: no market cut by the discovery cap = OK", () => {
  for (const c of [null, "0\n"]) { const r = svc(c); assert.equal(r.code, 0); assert.equal(r.out.status, "OK"); }
});
test("lean-health: markets cut by LEAN_DISCOVER_MAX (not cranked) make the service DEGRADED and say how many", () => {
  const r = svc("10\n");
  assert.equal(r.code, 1); assert.equal(r.out.status, "DEGRADED"); assert.equal(r.out.cutMarkets, 10);
  assert.match(r.out.warnings.join(" "), /10 eligible market\(s\) are NOT served and NOT cranked/);
});
test("lean-health: an unreadable or negative discover-cut file is a warning, not a silent OK", () => {
  for (const c of ["abc\n", "", "-3\n"]) { const r = svc(c); assert.equal(r.code, 1, JSON.stringify(c)); assert.equal(r.out.status, "DEGRADED"); }
});
test("lean-health: a failing discovery (no discovery for over 10 min) is DOWN even when discover-cut is non-zero", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lean-health-")), r = path.join(d, "run"); fs.mkdirSync(r);
  fs.writeFileSync(path.join(r, "relay.json"), JSON.stringify({ markets: [] })); fs.writeFileSync(path.join(r, "rc.json"), JSON.stringify({ markets: [] }));
  fs.writeFileSync(path.join(r, "last-discover-ok-ts"), String(Math.floor(Date.now() / 1000) - 3600)); fs.writeFileSync(path.join(r, "discover-cut"), "10\n");
  const res = spawnSync("bash", [SCRIPT, d], { encoding: "utf8" });
  assert.equal(res.status, 2); assert.equal(JSON.parse(res.stdout.trim().split("\n").pop()!).status, "DOWN");
});
