#!/usr/bin/env python3
"""Summarise commit-lag-chain.ts output (J12 r3). Run with python3 -I <file.jsonl>.
Per market: pushes landed in window; how each was committed; commit lag in slots over committed pushes
(same-tx = 0); 'superseded' = a newer push of ours landed before any commit (that mark never was the engine target);
'uncommitted' = not committed by window end + 120 s."""
import json, sys, collections
def pct(xs, p):
    if not xs: return None
    s = sorted(xs); k = max(0, min(len(s)-1, int(round(p/100*len(s)+0.5))-1)); return s[k]
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
order = []
per = collections.defaultdict(list)
for r in rows:
    if r['m'] not in per: order.append(r['m'])
    per[r['m']].append(r)
print("| market | pushes | heartbeat (mark already committed) | same-tx | later crank | superseded | uncommitted | lag p50/p95/max (slots, committed pushes) | over 2 slots |")
print("|---|---|---|---|---|---|---|---|---|")
tot = collections.Counter(); alll = []
for m in order:
    rs = per[m]; c = collections.Counter(r['how'] for r in rs)
    lags = [r['lag'] for r in rs if r['lag'] is not None and r['how'] in ('same-tx', 'later-crank')]
    alll += lags
    over = sum(1 for x in lags if x > 2)
    tot.update(c); tot['over'] += over; tot['n'] += len(rs)
    print(f"| {m} | {len(rs)} | {c['already-committed']} | {c['same-tx']} | {c['later-crank']} | {c['superseded']} | {c['uncommitted']} | {pct(lags,50)}/{pct(lags,95)}/{max(lags) if lags else None} | {over} |")
print(f"| all | {tot['n']} | {tot['already-committed']} | {tot['same-tx']} | {tot['later-crank']} | {tot['superseded']} | {tot['uncommitted']} | {pct(alll,50)}/{pct(alll,95)}/{max(alll) if alll else None} | {tot['over']} |")
late = [r for r in rows if r['lag'] is not None and r['lag'] > 2]
for r in late: print("late:", r['m'], r['slot'], r['how'], r['lag'], r['sig'][:16])
