/**
 * lean/runlock.ts — a tiny cross-process lock for the service's run directory (mkdir is atomic).
 *
 * Why: the full discover pass (slow, minutes) and the new-market fast path (seconds) both write relay.json / admitted.json. Each critical section is a few file
 * reads and one atomic rename (never an RPC call), so a plain directory lock is enough. A lock whose holder died is broken after `staleMs`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

export async function withDirLock<T>(lockDir: string, fn: () => T | Promise<T>, o: { staleMs?: number; waitMs?: number } = {}): Promise<T> {
  const staleMs = o.staleMs ?? 20_000, waitMs = o.waitMs ?? 15_000, until = Date.now() + waitMs, me = String(process.pid);
  for (;;) {
    try { fs.mkdirSync(lockDir); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let age = 0, holder = NaN;
      try { age = Date.now() - fs.statSync(lockDir).mtimeMs; holder = Number(fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim()); } catch { /* released or not yet written */ }
      // dead holder (pid known and gone) or a lock nobody has refreshed for staleMs: break it. Breaking is itself exclusive (a `.break` mutex) and re-checks, under that mutex, that the lock
      // is STILL the stale one that was judged: a waiter that lost the race finds a fresh live lock (or none) and does not touch it.
      if (age > staleMs || (Number.isFinite(holder) && holder !== process.pid && !alive(holder) && age > 1_000)) {
        const brk = `${lockDir}.break`;
        try { if (Date.now() - fs.statSync(brk).mtimeMs > staleMs) fs.rmSync(brk, { recursive: true, force: true }); } catch { /* none */ }
        let got = false; try { fs.mkdirSync(brk); got = true; } catch { /* another waiter is breaking */ }
        if (got) {
          try {
            let age2 = 0, holder2 = NaN, exists = true;
            try { age2 = Date.now() - fs.statSync(lockDir).mtimeMs; } catch { exists = false; }
            if (exists) { try { holder2 = Number(fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim()); } catch { /* no pid file (holder died before writing it): stale by age alone */ } }
            const stillStale = exists && (age2 > staleMs || (Number.isFinite(holder2) && holder2 !== process.pid && !alive(holder2) && age2 > 1_000)) && (!Number.isFinite(holder) || holder2 === holder || age2 > staleMs);
            if (stillStale) fs.rmSync(lockDir, { recursive: true, force: true });
          } finally { fs.rmSync(brk, { recursive: true, force: true }); }
        } else await sleep(25);
        await sleep(2);
        if (Date.now() > until) throw new Error(`run lock ${path.basename(lockDir)} could not be taken over (stale, pid ${Number.isFinite(holder) ? holder : "?"})`);
        continue;
      }
      if (Date.now() > until) throw new Error(`run lock ${path.basename(lockDir)} is held (pid ${Number.isFinite(holder) ? holder : "?"}, ${Math.round(age)} ms)`);
      await sleep(25);
    }
  }
  try { fs.writeFileSync(path.join(lockDir, "pid"), me); } catch { /* the dir may have been broken under us; fn still runs once */ }
  try { return await fn(); }
  finally { try { if (fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim() === me) fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* gone */ } }
}

/** atomic JSON write (tmp + rename); returns false when the file already holds exactly this text */
export function putJson(file: string, o: unknown): boolean {
  const s = JSON.stringify(o, null, 1) + "\n";
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === s) return false;
  fs.writeFileSync(file + ".tmp", s); fs.renameSync(file + ".tmp", file); return true;
}
