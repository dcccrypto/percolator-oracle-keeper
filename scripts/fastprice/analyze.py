#!/usr/bin/env python3
"""analyze.py TRUTH OBS [--skip 60] [--out file.json] : staleness, price error and jump lag per shard, from the mock Hermes tick log and the observer log."""
import json, sys, bisect, statistics, collections
args = sys.argv[1:]; truth_f, obs_f = args[0], args[1]
skip = float(args[args.index("--skip") + 1]) if "--skip" in args else 60.0
outf = args[args.index("--out") + 1] if "--out" in args else None
labels = dict(x.split("=") for x in args[args.index("--labels") + 1].split(",")) if "--labels" in args else {}
ticks = collections.defaultdict(list)  # feed -> [(t_ms, price)]
NOTRUTH = truth_f == "-"   # devnet: no exchange truth, only the age of the price on chain
if not NOTRUTH:
    for l in open(truth_f):
        r = json.loads(l); ticks[r["feed"]].append((r["t"], int(r["price"])))
else:
    for l in open(obs_f):
        r = json.loads(l)
        if r["kind"] == "chain": ticks[r["feed"]].append((r["t"], int(r["price"])))
chain = collections.defaultdict(list)  # (shard, feed) -> [(t_seen, publish, price)]
bal = {}; first_t = None; last_t = None
for l in open(obs_f):
    r = json.loads(l)
    if r["kind"] == "chain":
        chain[(r["shard"], r["feed"])].append((r["t"], r["publish"], int(r["price"])))
        first_t = r["t"] if first_t is None else first_t; last_t = r["t"]
    elif r["kind"] == "balance": bal[(r["tag"], r["shard"])] = r["lamports"]
t_start = max(min(v[0][0] for v in chain.values()), min(v[0][0] for v in ticks.values())) + skip * 1000
t_end = min(max(v[-1][0] for v in chain.values()), max(v[-1][0] for v in ticks.values()))
def pct(a, p):
    a = sorted(a); i = min(len(a) - 1, int(round(p / 100 * (len(a) - 1)))); return a[i]
def summ(a):
    return {"n": len(a), "median": round(statistics.median(a), 3), "p95": round(pct(a, 95), 3), "p99": round(pct(a, 99), 3), "max": round(max(a), 3)} if a else {"n": 0}
res = {"window_s": round((t_end - t_start) / 1000, 1)}
shards = sorted({k[0] for k in chain})
for sh in shards:
    stale, err = [], []
    for feed in ticks:
        ch = chain.get((sh, feed));
        if not ch: continue
        ct = [c[0] for c in ch]; tt = [x[0] for x in ticks[feed]]
        t = t_start
        while t < t_end:
            i = bisect.bisect_right(ct, t) - 1
            if i >= 0:
                stale.append(t / 1000 - ch[i][1])  # seconds since the publish time of the price on chain (whole seconds, floor)
                if not NOTRUTH:
                    j = bisect.bisect_right(tt, t) - 1
                    tp = ticks[feed][j][1]; err.append(abs(ch[i][2] - tp) * 10000 / tp)
            t += 250
    # jump lag: truth ticks that moved >= 40 bps in one tick = injected jumps; lag = first chain observation within 25 % of the jump's price level
    lags = []
    for feed in (ticks if not NOTRUTH else []):
        tk = ticks[feed]; ch = chain.get((sh, feed), [])
        for k in range(1, len(tk)):
            mv = (tk[k][1] - tk[k-1][1]) * 10000 / tk[k-1][1]
            if abs(mv) >= 40 and t_start <= tk[k][0] <= t_end - 60000:
                tgt = tk[k][1]; base = tk[k-1][1]; th = abs(tgt - base) * 0.25
                for (ts, pub, pr) in ch:
                    if ts >= tk[k][0] and abs(pr - tgt) <= th: lags.append((ts - tk[k][0]) / 1000); break
                else: lags.append(float("nan"))
    lags = [x for x in lags if x == x]
    res[labels.get(str(sh), str(sh))] = {"staleness_s": summ(stale), "price_error_bps": summ(err), "jump_lag_s": summ(lags),
        "posts_seen": len(chain.get((sh, "BTC"), [])) + len(chain.get((sh, "SOL"), [])) + len(chain.get((sh, "ETH"), [])),
        "lamports_spent": (bal.get(("start", sh), 0) - bal.get(("end", sh), 0)) if ("end", sh) in bal else None}
print(json.dumps(res, indent=1))
if outf: json.dump(res, open(outf, "w"), indent=1)
