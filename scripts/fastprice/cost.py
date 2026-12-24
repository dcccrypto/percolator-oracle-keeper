#!/usr/bin/env python3
"""cost.py METRICS.jsonl [more.jsonl ...] : per-round duration, transactions, requests and fees from a fast pusher metrics file (fast-price-1224)."""
import json, sys, statistics, collections
def pct(a, p): a = sorted(a); return a[min(len(a) - 1, int(round(p / 100 * (len(a) - 1))))]
for f in sys.argv[1:]:
    rows = [json.loads(l) for l in open(f)]
    ok = [r for r in rows if r["ok"]]
    if not ok: print(f, "no ok rounds"); continue
    d = [(r["doneMs"] - r["decidedMs"]) / 1000 for r in ok]
    span = (max(r["doneMs"] for r in rows) - min(r["decidedMs"] for r in rows)) / 1000
    calls = collections.Counter()
    for r in rows:
        for k, v in r["rpcCalls"].items(): calls[k] += v
    tx = sum(len(r["txs"]) for r in ok); sends = calls["sendTransaction"]
    # per-feed: seconds from the Hermes payload used to the LAST transaction confirmed
    print(f"{f.split('/')[-1]}: rounds {len(rows)} (ok {len(ok)}, failed {len(rows)-len(ok)}, pipeline retries {sum(1 for r in rows if r.get('retried'))}) over {span/60:.1f} min = {len(rows)/span:.3f} rounds/s")
    print(f"  round time s: median {statistics.median(d):.2f} p95 {pct(d,95):.2f} max {max(d):.2f}; tx per round {tx/len(ok):.2f}; feeds per round {statistics.mean(len(r['feeds']) for r in ok):.2f}")
    first = [ (r['txs'][0]['confirmedMs']-r['decidedMs'])/1000 for r in ok if r['txs']]
    print(f"  to first confirmed tx s (A): median {statistics.median(first):.2f}; urgent feed lands with tx B: median {statistics.median([(r['txs'][1]['confirmedMs']-r['decidedMs'])/1000 for r in ok if len(r['txs'])>1]):.2f}")
    print(f"  requests/s: sends {sends/span:.3f}, statuses {calls['getSignatureStatuses']/span:.2f} (answered by the gateway websocket plane when behind it), other {(sum(calls.values())-sends-calls['getSignatureStatuses'])/span:.3f}; per round: sends {sends/len(rows):.2f}, other {(sum(calls.values())-sends-calls['getSignatureStatuses'])/len(rows):.2f}")
    print(f"  fee: {sends*5000/span*86400/1e9:.3f} SOL/day base (5000 lamports per signature, {sends/span:.2f} sends/s)")
