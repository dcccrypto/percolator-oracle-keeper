// Temporary folders for tests. Use testDir() instead of fs.mkdtempSync: the folder and what is in it are removed when the
// process that made it ends. A process that is killed by a signal gets no chance to do that.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const made: string[] = [];
process.on("exit", () => {
  for (const dir of made) {
    // never throw here: it would change how the test file ends
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { process.stderr.write(`testDir: ${dir} stays: ${(e as Error).message}\n`); }
  }
});

/** A new empty folder in the system's temporary folder, named `prefix` and six random characters. */
export function testDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}
