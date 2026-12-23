import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const sh = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/lean-service.sh"), "utf8");

test("lean-service.sh starts the keepers from the last discovery's files BEFORE the first discovery pass (relay first), only when opted in with LEAN_START_FROM_FILES=1", () => {
  const loop = sh.indexOf("\nwhile true; do"), start = sh.indexOf("starting keepers from the files of the last discovery");
  assert.ok(start > 0 && start < loop, "the start-from-files block must come before the discovery loop");
  const block = sh.slice(sh.lastIndexOf("\nif ", start), loop);
  assert.match(block, /LEAN_START_FROM_FILES:-0\}" = 1/, "opt-in: OFF by default (a failing first discovery must not start keepers on old files), LEAN_START_FROM_FILES=1 turns it on");
  assert.match(block, /manifest\.json/);
  assert.match(block, /grep -q '"cfg"' "\$R\/\$SET_FILE"/, "only with a served relay set on disk");
  assert.ok(block.indexOf("start_keeper relay") < block.indexOf("start_keeper rc"), "relay keeper before the rc keeper");
  // it sets the same signature the loop compares with, so an unchanged set is not restarted by the first discovery
  assert.match(block, /LAST=\$\(cat "\$R\/\$SET_FILE" "\$R\/rc\.json"/);
  assert.match(block, /LASTPROG=/);
  assert.match(sh, /LEAN_SERVICE_SET:-relay[\s\S]*relay\) export LEAN_SERVICE_SET=relay; MAIN=relay; SET_FILE=relay\.json ;;/, "unset = the relay set");
});
