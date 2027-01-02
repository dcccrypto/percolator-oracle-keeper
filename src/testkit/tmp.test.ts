import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";

const helper = new URL("./tmp.ts", import.meta.url).href;
/** makes a folder with something in it in a process of its own, says its path, and ends the way `end` says */
const child = (end: string) => spawnSync(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e",
  `import fs from "node:fs"; const { testDir } = await import(${JSON.stringify(helper)});
   const d = testDir("testkit-"); fs.mkdirSync(d + "/a"); fs.writeFileSync(d + "/a/f", "x", { mode: 0o400 });
   process.stdout.write(d + " " + fs.existsSync(d + "/a/f")); ${end}`], { encoding: "utf8" });

for (const [how, end, status] of [["runs out", "", 0], ["calls process.exit", "process.exit(3);", 3], ["throws", `throw new Error("boom");`, 1]] as const) {
  test(`testDir: the folder is in the temporary folder while the process runs and gone after one that ${how}`, () => {
    const r = child(end), [dir, there] = r.stdout.split(" ");
    assert.equal(r.status, status, r.stderr);
    assert.ok(dir!.startsWith(os.tmpdir()) && /testkit-.{6}$/.test(dir!), r.stdout);
    assert.equal(there, "true");
    assert.equal(fs.existsSync(dir!), false);
  });
}
