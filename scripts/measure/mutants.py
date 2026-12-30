# mutants.py OUT.tsv OUT.log : each mutant of room.ts and pools.ts in a copy of its own, four at a time, then the rows that must notice it. Only for measuring
import concurrent.futures as cf, hashlib, os, re, shutil, subprocess, sys
P = "src/lean/price/"
TESTS = ["room-volume", "pools", "golden", "price", "corpus/room"]
M = [
 ("M01", "room.ts", "VOLUME_MOST = 1;", "VOLUME_MOST = 2;", "the volume counts twice the depth"),
 ("M02", "room.ts", "Math.min(VOLUME_MOST * own, VOLUME_SHARE * fee * dexVol24hUsd)", "VOLUME_SHARE * fee * dexVol24hUsd", "no tie to the depth"),
 ("M03", "room.ts", "VOLUME_SHARE * fee * dexVol24hUsd", "VOLUME_SHARE * dexVol24hUsd", "the volume is not weighed by the fee"),
 ("M04", "room.ts", "VOLUME_MOST = 1;", "VOLUME_MOST = 0;", "the volume does not count at all"),
 ("M05", "room.ts", "own = l.share * fee * depthUsd", "own = l.share * depthUsd", "the depth is not weighed by the fee"),
 ("M06", "room.ts", "Math.min(VOLUME_MOST * own, VOLUME_SHARE * fee", "Math.min(VOLUME_MOST * own, 2 * VOLUME_SHARE * fee", "a dollar of fees makes 40 cents"),
 ("M07", "room.ts", "Math.min(1, feeBp / l.fullFeeBp)", "feeBp / l.fullFeeBp", "a fee of over 25 bp counts for more"),
 ("M08", "room.ts", "s.rule === this.rule ? {}", "true ? {}", "words by the rule before count"),
 ("M09", "room.ts", "rule: this.rule, rooms:", "rooms:", "the rule is not written to disk"),
 ("M10", "room.ts", "(s.mark === this.mark && s.rooms)", "(s.mark === this.mark && s.rule === this.rule && s.rooms)", "the whole memory of the rule before is dropped"),
 ("M11", "pools.ts", "Math.max(0, first - (steps * cut) / 1e3)", "first", "a fee that falls by amounts counts by the first one"),
 ("M12", "pools.ts", "Math.max(0, 1 - cut / 1e4) ** steps", "1", "a fee that falls by parts counts by the first one"),
 ("M13", "pools.ts", "** steps : 0;", "** steps : first;", "a kind that nobody knows counts by its first fee"),
 ("M14", "pools.ts", "kind === 2 ? first", "kind === 2 ? 0", "kind 2 counts as none"),
 ("M15", "pools.ts", "kind === 0 || kind === 3", "kind === 0", "kind 3 is not known"),
 ("M16", "pools.ts", "kind === 1 || kind === 4", "kind === 1", "kind 4 is not known"),
 ("M17", "pools.ts", "Math.max(0, first - (steps * cut) / 1e3)", "first - (steps * cut) / 1e3", "a fee can fall under nothing"),
 ("M18", "pools.ts", "steps = d.readUInt16LE(22)", "steps = d.readUInt16LE(20)", "the steps are read from another place"),
 ("M19", "pools.ts", "cut = Number(u64(d, 32))", "cut = Number(u64(d, 24))", "the cut is read from another place"),
 ("M20", "pools.ts", "fee: leastFee(d) }", "fee: d.subarray(16, 40).every((x) => x === 0) ? Number(u64(d, 8)) / 1e3 : 0 }", "a falling fee counts as none, as before"),
 ("M21", "../../../scripts/room-examples.md", "| $62,821 | 3.14 |", "| $62,821 | 1.65 |", "a swapped figure in the examples file"),
 ("M22", "room.ts", "VOLUME_SHARE = 0.0005", "VOLUME_SHARE = 0.0004", "the volume counts for a fifth less"),
]
def one(m):
    key, f, a, b, what = m; root = f"/tmp/mutant-{key}"
    shutil.copytree(".", root, symlinks=True, ignore=shutil.ignore_patterns(".git", "node_modules", "mutant-*"))
    os.symlink(os.path.abspath("node_modules"), root + "/node_modules")
    s = open(f"{root}/{P}{f}").read(); assert s.count(a) == 1, (key, s.count(a))
    line = s[:s.index(a)].count("\n") + 1; open(f"{root}/{P}{f}", "w").write(s.replace(a, b))
    o = subprocess.run(["node", "--import", "tsx/esm", "--test", *[f"{P}{t}.test.ts" for t in TESTS]], cwd=root, capture_output=True, text=True).stdout
    red = []
    for l in o.split("\n"):
        r = re.sub(r" \([\d.]+m?s\)$", "", l[2:])
        if l.startswith("✖") and "failing tests" not in l and r not in red: red.append(r)
    return key, f"{os.path.normpath(P + f)}:{line}", what, red, sum(l.startswith("✔") for l in o.split("\n"))
if __name__ == "__main__":
    out = []
    with cf.ThreadPoolExecutor(4) as ex: out = list(ex.map(one, M))
    with open(sys.argv[1], "w") as t, open(sys.argv[2], "w") as g:
        t.write("mutant\tfile:line\tkilling row\texpected\twhat\n")
        for f in ("room.ts", "pools.ts", "../../../scripts/room-examples.md"): g.write(f"{hashlib.sha256(open(P + f, 'rb').read()).hexdigest()}  {os.path.normpath(P + f)} (before each mutant)\n")
        for f in TESTS: g.write(f"{hashlib.sha256(open(f'{P}{f}.test.ts', 'rb').read()).hexdigest()}  {P}{f}.test.ts\n")
        for key, at, what, red, green in out:
            t.write(f"{key}\t{at}\t{red[0] if red else '-'}\tred\t{what}\n")
            g.write(f"{key} {at} {what}: " + (f"KILLED, {len(red)} red, {green} green, by: " + " || ".join(red) if red else f"SURVIVED, {green} green") + "\n")
        g.write(f"{len(out)} mutants, {sum(1 for x in out if not x[3])} left alive\n")
