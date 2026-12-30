import subprocess, sys
p = "src/lean/price/index.ts"; v = sys.argv[1]; s = open(p).read()
B = {
 "now": [],
 "third-waits-for-second": [("every(THIRD_EVERY_MS, third);", "every(THIRD_EVERY_MS, async () => { await reading[1]; await third(); });")],
 "minute-waits-without-limit": [("await Promise.race([Promise.all(reading), env.sleep(MINUTE_WAIT_MS)]);", "await Promise.all(reading);")],
 "minute-waits-for-first-without-limit": [("await Promise.race([Promise.all(reading), env.sleep(MINUTE_WAIT_MS)]);", "await reading[0]; await Promise.race([reading[1], env.sleep(MINUTE_WAIT_MS)]);")],
 "third-only-when-gone": [("THIRD_AHEAD_MS = 15_000", "THIRD_AHEAD_MS = 0")],
 "third-once-a-minute": [("THIRD_EVERY_MS = 5_000", "THIRD_EVERY_MS = 60_000")],
 "third-never": [("every(THIRD_EVERY_MS, third);", "void third;")],
 "second-reads-once": [("for (const i of [0, 1]) every(ROOM_MS, () => (reading[i] = read(i)));", "every(ROOM_MS, () => (reading[0] = read(0))); reading[1] = read(1);")],
 "first-reads-once": [("for (const i of [0, 1]) every(ROOM_MS, () => (reading[i] = read(i)));", "every(ROOM_MS, () => (reading[1] = read(1))); reading[0] = read(0);")],
}
if v == "old-14d75385": s = subprocess.run(["git", "show", "14d75385:" + p], capture_output=True, text=True, check=True).stdout
else:
    for a, b in B[v]:
        assert s.count(a) == 1, a
        s = s.replace(a, b)
open(p, "w").write(s)
