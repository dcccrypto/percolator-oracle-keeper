"""Each rule is taken out alone, in a copy; a named test row has to go red. The untouched copy of each group has to stay green."""
import concurrent.futures as cf, hashlib, json, os, re, shutil, subprocess, sys, tempfile
ROOT = os.getcwd()
S = "src/lean/solprice/"
PURE = [S + f for f in ("orders.test.ts", "decide.test.ts", "sources.test.ts", "settings.test.ts", "setback.test.ts")]
GROUPS = {
    "pure": (["--test-skip-pattern=the process as it runs"], PURE),
    "feed": (["--test-name-pattern=the process as it runs"], [S + "orders.test.ts"]),
    "payouts": ([], ["src/lean/rewrite/e2e/pool-share.test.ts"]),
    "pusher": ([], ["src/lean/pushfeed/pusher.test.ts", "src/lean/pushfeed/misc.test.ts"]),
    "node": ([], [S + "sources.test.ts", "src/lean/price/corpus/price.test.ts"]),
    "robot": (["--test-name-pattern=the robot as it starts"], [S + "chain.test.ts"]),
}
LIST = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "list.json")))


def copy():
    d = tempfile.mkdtemp(prefix="mut-")
    shutil.copytree(os.path.join(ROOT, "src"), os.path.join(d, "src"), symlinks=True)
    for f in ("package.json", "tsconfig.json"):
        shutil.copy(os.path.join(ROOT, f), d)
    os.symlink(os.path.join(ROOT, "node_modules"), os.path.join(d, "node_modules"))
    return d


def test(d, group):
    flags, files = GROUPS[group]
    env = dict(os.environ, TSX_DISABLE_CACHE="1", LEAN_REAL_PROGRAMS="1")
    try:
        r = subprocess.run(["node", "--import", "tsx/esm", "--test", "--test-reporter=tap", *flags, *files], cwd=d, env=env, capture_output=True, text=True, timeout=900)
    except subprocess.TimeoutExpired:
        return 124, ["TIMEOUT"], "", ""
    rows = [m.group(1).strip() for m in re.finditer(r"^\s*not ok \d+ - (.*?)(?: # .*)?$", r.stdout, re.M)]
    n = re.search(r"^# pass (\d+)", r.stdout, re.M)
    # what the first failed assertion said: a row with many steps can go red at another one than the rule's
    e = re.search(r"^\s*error: (?:\|-?\n\s*)?(.+)$", r.stdout, re.M)
    return r.returncode, rows, n.group(1) if n else "?", e.group(1).strip("'\" ")[:140] if e else ""


def one(job):
    ident, name, path, old, new, group = job
    d = copy()
    try:
        if path:
            p = os.path.join(d, path)
            s = open(p).read()
            if s.count(old) != 1:
                return f"{ident} {name} NOT-APPLIED {path}"
            line = s[: s.index(old)].count("\n") + 1
            open(p, "w").write(s.replace(old, new))
        code, rows, passed, said = test(d, group)
        if not path:
            return f"{ident} {name} group={group} exit={code} pass={passed} failed={rows[:3]}" + (" CONTROL-GREEN" if code == 0 else " CONTROL-RED")
        if code == 124:
            return f"{ident} {name} {path}:{line} NO-ANSWER group={group}"  # a run that hangs shows nothing about a row
        if code == 0:
            return f"{ident} {name} {path}:{line} SURVIVED group={group}"
        named = [x for x in rows if not x.endswith(".ts")]
        return f"{ident} {name} {path}:{line} KILLED row=\"{named[0]}\"" + (f" at=\"{said}\"" if group == "feed" else "") if named else f"{ident} {name} {path}:{line} FATAL setup exit={code}"
    finally:
        shutil.rmtree(d, ignore_errors=True)


def main():
    head = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    print("head", head)
    for f in sorted({f for _, files in GROUPS.values() for f in files} | {m[1] for m in LIST}):
        print("sha256", hashlib.sha256(open(os.path.join(ROOT, f), "rb").read()).hexdigest(), f)
    sys.stdout.flush()
    jobs = [(f"C{i:03d}", "untouched", None, "", "", g) for i, g in enumerate(GROUPS)]
    only = [x for x in os.environ.get("ONLY", "").split(",") if x]
    jobs += [(f"M{i:03d}", n, p, a, b, g) for i, (n, p, a, b, g) in enumerate(LIST, 1) if not only or n in only]
    if only:
        print("only", ",".join(only))
    with cf.ThreadPoolExecutor(3) as ex:
        out = []
        for line in ex.map(one, jobs):
            out.append(line)
            print(line, flush=True)
    bad = [x for x in out if re.search(r"SURVIVED|NO-ANSWER|FATAL|NOT-APPLIED|CONTROL-RED", x)]
    print(f"{len(jobs) - len(GROUPS)} mutants of {len(LIST)}, {sum(' KILLED ' in x for x in out)} killed, {len(bad)} to look at")
    sys.exit(1 if bad else 0)


main()
