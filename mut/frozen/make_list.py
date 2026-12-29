"""Makes list.txt: every scene of rounds 1 to 7 (old.txt: what was run in round 7; council7.txt: what its council ran besides) and the new ones below, each on o = 5b7098fb and x = the head; those with a stranger's markets on y = cd0d18f3 (round 6) too, for comparison only.
The new seeds are 97001 and up, counted on from scene to scene: none was run before."""
import json
old = [l.split(" ", 1)[1] for l in (open("old.txt").read() + open("council7.txt").read()).split("\n") if l]; new = []; n = [97000]
def seeds(k): n[0] += k; return " ".join(str(i) for i in range(n[0] - k + 1, n[0] + 1))
def J(d): return "\\'" + json.dumps(d, separators=(",", ":")).replace('"', '\\"') + "\\'"
add = lambda s, *a: new.append(" ".join([s, *map(str, a)]))
# starts
for kind in ("clean", "fails", "lists", "reads", "slow", "launch", "none"):
    for N, pm, left in ((10, 60, 26), (10, 60, 35), (10, 60, 50), (20, 120, 20), (20, 120, 35)): add("risk4-start", J({"N": N, "M": 10, "pm": pm, "left": left, "kind": kind}), seeds(3))
for o in ({}, {"M": 24, "S": 2, "gap": 4, "pm": 120}, {"M": 16, "S": 2, "gap": 10, "N": 16}, {"X": 120, "XM": 8, "his": "worst"}, {"X": 240, "XM": 8, "his": "unit", "pm": 120}, {"habit": {"short": 0.5}}, {"habit": {"hangs": 0.2}}, {"habit": {"perSec": 1}}, {"habit": {"fails": 0.3}}):
    for _ in range(3): add("attacker4-start", J({"seed": int(seeds(1)), **o}))
for a in ("10 5 0 10 105 60", "10 5 0 10 116 60", "10 5 0 10 124 60", "20 3 0 20 112 120", "20 3 0 20 124 120"):
    for _ in range(2): add("conv3-start", a, seeds(1))
for a in ("2 4 0 112 120 0 200 1500", "2 4 1 112 120 0 200 1500", "2 4 0 118 120 0 200 1500", "2 4 1 118 120 0 200 2000", "2 4 0 100 120 0 200 2000", "3 6 0 100 120 0 200 1500"):
    for _ in range(2): add("conv4-part", a, seeds(8).replace(" ", ","))
for k in ("node", "outage-hang", "outage-reads", "two-outage-hang", "two-outage-reads"):
    for pm in (60, 120): add("starts", k, pm, seeds(1))
# crowds
for a, b in (("120 40 60 8", ""), ("120 40 60 6", ""), ("100 30 120 4", '240 {"short":0.5}'), ("100 30 60 10", '240 {"fails":0.3}'), ("100 30 60 10", '240 {"perSec":1}')):
    for _ in range(3): add("risk2-flow", a, seeds(1), *([b.split(" ")[0], J(json.loads(b.split(" ")[1]))] if b else []))
for _ in range(4): add("attacker3-flow 90 40 60 8 new", seeds(1))
for a in ("30 25 60 0", "40 30 120 0"):
    for h in ({"loses": 0.4}, {"nulls": 0.1}, {"perSec": 1}, {"short": 0.5}):
        for _ in range(3): add("lossy", a, seeds(1), J(h))
for a in ("40 40 60 0", "60 60 60 0", "80 80 120 0"):
    for _ in range(3): add("conv-atonce", a, seeds(1))
for a in ("80 40 120 6", "60 30 60 10"): add("conv-stream", a, seeds(1))
# one record
for p in ("m", "mm", "mmm", "mmmm", "mmmmmm", "kmm", "kmmmm"):
    for near, left in ((0, 60), (1, 100)): add("attacker6-rec", J({"pat": p, "near": near, "left": left}), seeds(4))
for o, w, pm in ((1, 0, 60), (2, 5, 60), (3, 25, 120), (5, 40, 60), (6, 80, 120)): add("conv6-later", J({"omit": o, "wait": w, "pm": pm}), seeds(4))
for a in ("left=100,mode=dice,sick=60000,part=0.5,M=4,near=3,far=3", "left=100,mode=dice,sick=60000,part=0.5,lists=0.5"): add("omit5", a, seeds(8))
for gone in (12, 40, 90, 170, 260):
    for near, pm, left in ((0, 60, 30), (25, 60, 30), (25, 120, 30), (25, 60, 60)): add("long7", J({"gone": gone, "near": near, "left": left, "pm": pm}), seeds(4))
for g, pm in ((80, 60), (100, 120), (150, 60)): add("conv7-away", J({"gone": g, "left": 36, "near": 2, "pm": pm}), seeds(3))
# several
for X, pm, N, gap in ((1, 60, 50, 10), (2, 60, 50, 10), (3, 60, 50, 10), (3, 60, 25, 20), (5, 60, 50, 10), (2, 120, 100, 5), (4, 120, 100, 5)):
    for gone in (90, 530, 610, 900): add("risk7-long3", J({"M": 12 + X, "X": X, "pm": pm, "N": N, "gap": gap, "gone": gone}), seeds(3))
for X in (1, 3): add("risk7-long3", J({"M": 12 + X, "X": X, "pm": 60, "N": 50, "gap": 10, "gone": 400, "when": "launch"}), seeds(3))
for h in ({}, {"fails": 0.4}, {"hangs": 0.15}, {"takes": [200, 1200]}): add("attacker7-windows", J({"begin": -60, "M": 4, "gone": {"1": [[0, 5000]], "2": [[2000, 11000]], "3": [[0, 16000]]}, **({"habit": h} if h else {})}), seeds(6))
# a stranger
for K in (0, 1, 2, 4, 8): add("attacker7-byhand", J({"K": K, "M": 30, "N": 60, "gap": 4, "alone": True}), seeds(3))
for K in (0, 1, 2, 4):
    for h in ({"perSec": 1}, {"fails": 0.3}, {"short": 0.5}): add("attacker7-byhand", J({"K": K, "M": 12, "N": 36, "gap": 6, "alone": True, "habit": h}), seeds(3))
for K, roll in ((40, 12), (40, 24), (80, 12)): add("conv7-roll", J({"K": K, "roll": roll, "asks": False}), seeds(2))
add("conv7-roll", J({"K": 40, "roll": 12, "asks": False, "habit": {"perSec": 1}}), seeds(2))
for k in ("new", "flat"): add("attacker-reopen 60 4 60", k, seeds(1))
for _ in range(2): add("attacker3-refused 60 60 0.7", seeds(1), "1 8"); add("more reopen 40 60", seeds(1))
# what comes back
for k, at in (("price", 95), ("price", 112), ("worst", 75)): add("conv-back", k, at, seeds(1), "0 6")
for pm in (60, 120): add("conv3-turn", J({"hangs": 1}), "40 8", pm, seeds(1)); add("risk2-window", pm, "limit 20 60", seeds(1))
for M in (2, 4): add("risk3-mix", J({"N": 24, "M": M, "pm": 120, "gap": 5, "restart": 80, "seed": int(seeds(1))}))
S = list(dict.fromkeys(old + new)); y = [s for s in S if s.split()[0] in ("attacker7-byhand", "conv7-roll")]
import random; L = ["x " + s for s in S] + ["o " + s for s in S] + ["y " + s for s in y]; random.Random(1).shuffle(L); open("list.txt", "w").write("\n".join(L) + "\n"); print(len(old), "old,", len(new), "new,", len(L), "lines, seeds to", n[0])
