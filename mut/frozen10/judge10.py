#!/usr/bin/env python3
"""judge.py of ../frozen with rule 4 of GOAL10.md in place of the old one, and rule 6 for the added scenes (list10.txt). judge10.py LINES [OUT]: "[TREE script args] result @most M mean A five F over S s" for o (5b7098fb), r (1025ce18) and x (the code that is judged; X=r in the environment: r is judged itself)."""
import re, sys, math, json, collections, os
key = lambda s: re.sub(r"[\\']", "", s).strip()
LINE = re.compile(r"^\[([a-z]) (.*?)\] (.*)$")
def split(l):  # the arguments may hold brackets themselves: the list says where they end
    t = l[1]; rest = l[3:]
    for a in ARGS.get(rest.split(" ")[0].rstrip("]"), ()):
        if rest.startswith(a + "] "): return t, a, rest[len(a) + 2:]
    return None
def closes(k, r):
    """[(filled, asked, where)]: where = 'there' for owners in a market whose record is missing, else 'all'"""
    s = k.split()[0]; q = lambda p: re.search(p, r)
    if s in ("risk7-long3", "risk7-long2", "risk7-long"): m = q(r"healthy (\d+)/(\d+).*?missing (\d+)/(\d+)"); return m and [(int(m[3]), int(m[4]), "there"), (int(m[1]), int(m[2]), "elsewhere")]
    if s == "conv7-away": m = q(r"near (\d+)/(\d+); new market (\d+)/(\d+)"); return m and [(int(m[3]), int(m[4]), "there"), (int(m[1]), int(m[2]), "elsewhere")]
    if s in ("attacker6-rec", "omit5", "conv5-left", "conv6-later"): m = q(r"near (\d+)/(\d+) after \S+; (?:market with the missing record|missing market|new market) (\d+)/(\d+)"); return m and [(int(m[3]), int(m[4]), "there"), (int(m[1]), int(m[2]), "elsewhere")]
    if s in ("long7", "attacker5-once"): m = q(r"filled (\d+) of (\d+)"); return m and [(int(m[1]), int(m[2]), "there")]
    if s == "attacker3-flow": m = q(r"owners (\d+) of (\d+).*?flow (\d+) of (\d+)"); return m and [(int(m[1]) + int(m[3]), int(m[2]) + int(m[4]), "all")]
    if s == "attacker-spread": m = q(r": (\d+) filled"); return m and [(int(m[1]), int(k.split()[1]), "all")]
    if s == "attacker-reopen": m = q(r"ran out (\d+) of (\d+)"); return m and [(int(m[2]) - int(m[1]), int(m[2]), "all")]
    if s in ("conv-dry2", "more"): m = q(r"filled after ([\d -]+)"); l = m[1].split() if m else []; return m and [(sum(x.isdigit() for x in l), 10, "all")]
    if s == "attacker3-remade": m = q(r"first ([\d -]+); made again ([\d -]+)"); l = (m[1] + " " + m[2]).split() if m else []; return m and [(sum(x.isdigit() for x in l), len(l), "all")]
    if s in ("conv-idle", "attacker3-end"): return []
    m = q(r"SUM \{.*?\} (\d+)/(\d+)") or q(r"owners (\d+) of (\d+)") or q(r"victims (\d+) of (\d+) filled") or q(r"others (\d+) of (\d+) filled") or q(r"(\d+) of (\d+) (?:owners )?filled") or q(r"filled (\d+)(?: of |/)(\d+)") or q(r"(\d+)/(\d+) filled") or q(r": (\d+) of (\d+) \(")
    return m and [(int(m[1]), int(m[2]), "all")]
FAULT = re.compile(r'"(short|hangs|fails|loses|nulls|perSec|takes|perMin)"|"kind":"(fails|lists|reads|slow)"')
def group(k):
    s = k.split()[0]; bad = bool(FAULT.search(k)) or s == "attacker-loss"; j = {}
    m = re.search(r"\{.*\}", k)
    if m:
        try: j = json.loads(m[0])
        except ValueError: pass
    if s in ("attacker7-byhand", "conv7-roll"):
        if not j.get("K"): return "crowd, the node has faults" if bad else "crowd, the node is well"
        return "a stranger's markets without our launcher, the node has faults" if bad else "a stranger's markets without our launcher, the node is well"
    if s in ("attacker6-rec", "omit5", "conv5-left", "conv6-later", "attacker5-once"): return "one record is missing from some answers"
    if s in ("long7", "conv7-away"): return "one record is away for seconds or minutes"
    if s in ("risk7-long3", "risk7-long2", "risk7-long", "attacker7-windows"): return "several records are away together"
    if s == "conv4-part": return "start, the node is slow"
    if s in ("risk4-start", "conv3-start", "attacker4-start", "attacker4-none", "starts", "risk4-400"): return "start, the node has faults" if bad else "start, the node is well"
    if s in ("attacker-dry", "attacker-newdry", "attacker-reopen", "attacker3-refused", "attacker3-remade", "attacker3-stand", "attacker3-end", "conv-dry2", "conv-issue623", "crowd", "more", "drain", "risk-limit", "risk-stale"): return "a stranger's or a hopeless wish beside others"
    if s in ("conv-back", "conv3-turn", "risk2-window", "risk3-mix"): return "a price, a node or a helper that comes back"
    return "crowd, the node has faults" if bad else "crowd, the node is well"
STRANGER = {"attacker7-byhand", "conv7-roll", "attacker-dry", "attacker-newdry", "attacker-reopen", "attacker3-refused", "attacker3-remade", "attacker3-stand", "conv-issue623", "crowd", "more", "attacker4-start"}
def kind(k):  # the same scene without its seeds
    k = re.sub(r'"seed":\d+,?', "", k).replace(",}", "}"); a = k.split(); s = a[0]
    if "}" in k and not s in ("lossy", "risk2-flow", "risk-many", "conv3-turn"): return k[: k.rindex("}") + 1]
    if s in ("conv4-part", "attacker5-once", "omit5"): return " ".join(x for x in a if "," not in x or "=" in x) if s != "omit5" else " ".join(a[:2])
    if s == "conv3-start": return " ".join(a[:5] + ["*"] + a[6:7])
    if s == "lossy": return " ".join(a[:5] + a[6:])
    if s == "risk2-flow": return " ".join(a[:5] + a[6:])
    if s == "attacker3-flow": return " ".join(a[:6])
    if s in ("conv-back", "risk2-window", "conv-stream", "conv-atonce", "starts", "conv3-turn", "attacker-reopen", "attacker-loss"): return " ".join(a[:3] if s == "conv-back" else a[:-1])
    return k
def kind10(k): return " ".join(k.split()[:6]) if k.startswith("attacker3-flow") else k[: k.rindex("}") + 1]
def se(d): return math.sqrt(sum(x * x for x in d))
def main():
    global ARGS
    here = os.path.dirname(os.path.abspath(sys.argv[0])); want = [l.split(" ", 1) for l in open(here + "/../frozen/list.txt").read().split("\n") if l]; more = [l.split(" ", 1) for l in open(here + "/list10.txt").read().split("\n") if l]; X = os.environ.get("X", "x"); ARGS = collections.defaultdict(list)
    for _, a in want + more: ARGS[key(a).split(" ")[0]].append(key(a))
    for l in ARGS.values(): l.sort(key=len, reverse=True)
    R = {}
    for l in open(sys.argv[1]):
        m = l.startswith("[") and split(key(l.rstrip("\n")))
        if m: R[m[0], m[1]] = m[2]
    if X != "x": R.update({("x", k): v for (t, k), v in list(R.items()) if t == X})
    out = []; p = lambda x="": out.append(x); lost = [f"{t} {key(a)}" for t, a in want if (t, key(a)) not in R or closes(key(a), R[t, key(a)]) is None]; bad = []
    scenes = sorted({key(a) for t, a in want if t == "x"}); G = collections.OrderedDict(); K = collections.defaultdict(lambda: collections.defaultdict(list)); M = []
    for k in scenes:
        if ("o", k) not in R or ("x", k) not in R: continue
        o, x = closes(k, R["o", k]), closes(k, R["x", k])
        if o is None or x is None: continue
        for (fo, no, w), (fx, nx, _) in zip(o, x):
            no = max(no, nx)  # (a scene may end before the last one has asked)
            if not no: continue
            name = group(k) + (": closes in that market" if w == "there" else ": closes in the other markets" if w == "elsewhere" else ""); G.setdefault(name, []).append((k, fo, fx, no)); K[name][kind(k)].append((fo, fx, no))
        for t in "ox":
            m = re.search(r"@most ([\d.]+) mean ([\d.]+)(?: five ([\d.-]+))?", R[t, k]); 
            if m: M.append((t, float(m[1]), float(m[3]) if m[3] and m[3] != "-" else None, k))
    p(f"scenes on both codes: {len(scenes)}; lines without a figure: {len(lost)}"); out += ["    " + x for x in lost[:20]]
    if lost: bad.append("lines without a figure")
    p(); p("1. every group: closes filled, o = 5b7098fb, x = the head; the difference and the noise (one standard error of the paired differences); least = the least that rule 1 allows")
    T = [0, 0, 0]; D = []
    for g, l in sorted(G.items()):
        o, x, n = (sum(y[i] for y in l) for i in (1, 2, 3)); d = [y[2] - y[1] for y in l]; least = -min(2 * se(d), 0.02 * n); ok = x - o >= least; T = [T[0] + o, T[1] + x, T[2] + n]; D += d
        p(f"  {'ok  ' if ok else 'FAIL'} {g}: o {o} of {n}, x {x} of {n}; {x - o:+d}, noise {se(d):.1f}, least {least:.1f}   ({len(l)} scenes: {sum(y > 0 for y in d)} better, {sum(y < 0 for y in d)} worse)")
        if not ok: bad.append(f"group: {g}")
    ok = T[1] - T[0] >= 3 * se(D) and T[1] - T[0] >= 0.05 * T[2]; p(); p(f"2. {'ok' if ok else 'FAIL'} in all: o {T[0]} of {T[2]}, x {T[1]} of {T[2]}: {T[1] - T[0]:+d}, noise {se(D):.1f}")
    if not ok: bad.append("in all")
    p(); p("3. scenes with a stranger, by kind (the same arguments, all seeds): x may not be below o by more than two standard errors of a count of that size, 2*sqrt(n*q*(1-q)*2), and at least by one close where q is 0 or 1"); f = 0; c = 0
    for g, ks in sorted(K.items()):
        for k, l in sorted(ks.items()):
            if k.split()[0] not in STRANGER or (k.split()[0] in ("attacker7-byhand", "conv7-roll") and '"K":0' in k) or (k.split()[0] == "attacker4-start" and '"X"' not in k): continue
            o, x, n = (sum(y[i] for y in l) for i in (0, 1, 2)); q = (o + x) / 2 / n; c += 1; a = max(1, 2 * math.sqrt(2 * n * q * (1 - q)))
            if x - o < -a: f += 1; p(f"  FAIL {k}: o {o} of {n}, x {x} of {n}")
    p(f"  {'ok' if not f else 'FAIL'}: {c} kinds, {f} below"); ys = [(k, *[closes(k, R[t, k])[0][0] for t in "oyx"], closes(k, R["x", k])[0][1]) for k in scenes if all((t, k) in R and closes(k, R[t, k]) for t in "oyx")]
    for w, z in (("the node is well", [y for y in ys if not FAULT.search(y[0])]), ("the node has faults", [y for y in ys if FAULT.search(y[0])])):
        for v, u in (("with his markets", [y for y in z if '"K":0' not in y[0]]), ("without", [y for y in z if '"K":0' in y[0]])): p(f"     {w}, {v}: o {sum(y[1] for y in u)}, round 6 {sum(y[2] for y in u)}, x {sum(y[3] for y in u)} of {sum(y[4] for y in u)}")
    if f: bad.append("a stranger")
    Q = collections.OrderedDict()
    for a in dict.fromkeys(key(a) for _, a in more):
        have = {t: R.get((t, a)) for t in "orx"}; c = {t: v and closes(a, v) for t, v in have.items()}
        if any(not v for v in c.values()): lost.append(a); continue
        z = c["x"][0]; Q.setdefault(kind10(a), []).append((c["o"][0][0], c["r"][0][0], z[0], max(v[0][1] for v in c.values())))
        for t in "orx":
            m = re.search(r"@most ([\d.]+) mean ([\d.]+) five ([\d.-]+)", have[t]); M.append((t, float(m[1]), float(m[3]) if m[3] != "-" else None, a))
    p(); p(f"4. requests of the helper, as a part of its set rate, on both lists: the most in any 60 s, and in any 5 minutes (runs of five minutes or more only)"); lim = 0
    for t in "orx":
        for w, y in (("the node is well", [m for m in M if m[0] == t and not FAULT.search(m[3].replace('"pm"', "")) and m[3].split()[0] not in ("conv4-part", "attacker-loss")]), ("the node has faults", [m for m in M if m[0] == t and (FAULT.search(m[3].replace('"pm"', "")) or m[3].split()[0] in ("conv4-part", "attacker-loss"))])):
            if y:
                a = max(y, key=lambda m: m[1]); l5 = [m for m in y if m[2] is not None]; b = max(l5, key=lambda m: m[2]) if l5 else (0, 0, 0, "-"); s = t == "x" and w == "the node is well"; ok = a[1] <= 2.0 and b[2] <= 1.35; lim += s and not ok
                p(f"  {('ok  ' if ok else 'FAIL') if s else '    '} {t}, {w}: most in 60 s {a[1]:.2f} ({a[3][:120]}), in 5 minutes {b[2]:.2f} ({b[3][:120]})   ({len(y)} scenes, {len(l5)} of five minutes or more)")
                if s: out.extend(f"         {'above 2.0 in 60 s' if m[1] > 2 else 'above 1.35 in 5 minutes'}: {m[1]:.2f} {m[2]}  {m[3][:150]}" for m in y if m[1] > 2.0 or (m[2] or 0) > 1.35)
    if lim: bad.append("requests")
    p(); p("6. the added scenes, by kind (all seeds together): closes filled by o = 5b7098fb, r = 1025ce18 and x; x may not be below either by more than two standard errors of a count of that size, and at least one close"); g = 0
    for k, l in Q.items():
        o, r_, x, n = (sum(y[i] for y in l) for i in range(4)); tag = "ok  "
        for u in (o, r_):
            q = (u + x) / 2 / n
            if x - u < -max(1, 2 * math.sqrt(2 * n * q * (1 - q))): tag = "FAIL"
        g += tag == "FAIL"; p(f"  {tag} {k}: o {o}, r {r_}, x {x} of {n}{'   below r by ' + str(r_ - x) if x < r_ else ''}{'   below o by ' + str(o - x) if x < o else ''}   ({len(l)} scenes)")
    if g: bad.append("added scenes")
    if lost: p(f"lines without a figure: {len(lost)}"); out += ["    " + str(x) for x in lost[:20]]; bad.append("lines without a figure") if "lines without a figure" not in bad else None
    p(); p("5. every kind in which x filled fewer than o (no rule, all are named), largest first"); less = []
    for g, ks in K.items():
        for k, l in ks.items():
            o, x, n = (sum(y[i] for y in l) for i in (0, 1, 2))
            if x < o: less.append((x - o, f"  {x - o:+d}  o {o} of {n}, x {x} of {n}   {k}   [{g}]"))
    out += [s for _, s in sorted(less)]; p(f"  {len(less)} of {sum(len(v) for v in K.values())} kinds, {sum(d for d, _ in less)} closes")
    p(); p("VERDICT: " + ("the goal is met" if not bad else "NOT met: " + "; ".join(bad))); t = "\n".join(out)
    print(t); len(sys.argv) > 2 and open(sys.argv[2], "w").write(t + "\n")
if __name__ == "__main__": main()
