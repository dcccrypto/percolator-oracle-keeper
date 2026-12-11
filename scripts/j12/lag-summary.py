#!/usr/bin/env python3
"""Summarise a commit-lag-probe jsonl (J12). Run with python3 -I.

Per market:
  clock lag       = readSlot - slotLast at every sample (engine clock behind the chain)
  pending         = readSlot - markSlot at samples where the pushed mark is not yet committed (target != mark)
  commit lag/push = for each new push (markSlot changes), slotLast - markSlot at the FIRST sample where that mark is
                    committed (target == mark, slotLast >= markSlot). An UPPER bound: a later crank before the sample
                    moves slotLast further. A bundled commit lands in the push slot, so its lag is 0. A push superseded
                    before it was seen committed counts as inf (a miss). Samples are ~2.5 slots apart, so this cannot
                    resolve a 2-slot SLO and misses pushes superseded between samples: the commit SLO is measured from
                    chain truth by commit-lag-chain.ts + chain-summary.py.
  committed vs pushed bps at every sample (target - mark) / mark.
"""
import json, sys
from collections import defaultdict

def pct(xs, p):
    if not xs:
        return None
    s = sorted(xs)
    k = max(0, min(len(s) - 1, int(round(p / 100 * len(s) + 0.5)) - 1))
    return s[k]

def main(path):
    samples = [json.loads(l) for l in open(path) if l.strip()]
    if not samples:
        print("no samples"); return
    per = defaultdict(lambda: {"clock": [], "pending": [], "push": [], "bps": [], "pushes": 0, "uncommitted_pushes": 0})
    state = {}
    for s in samples:
        slot = s["slot"]
        for r in s["rows"]:
            if r.get("undecodable"):
                continue
            m = r["m"]
            P = per[m]
            sl, tg, mk, ms = int(r["slotLast"]), int(r["target"]), int(r["mark"]), int(r["markSlot"])
            hi = P.setdefault("hi", [0, 0])
            if ms < hi[0] or sl < hi[1]:
                P["stale_reads"] = P.get("stale_reads", 0) + 1  # a lagging RPC node answered with older account state: not a sample
                continue
            hi[0], hi[1] = ms, sl
            P["clock"].append(slot - sl)
            if mk:
                P["bps"].append((tg - mk) * 10000 / mk)
            if tg != mk:
                P["pending"].append(slot - ms)
            st = state.setdefault(m, {"ms": ms, "open": None})  # the state at the first sample is not a push we saw land
            if st["ms"] != ms:
                if st["open"] is not None:
                    P["uncommitted_pushes"] += 1  # superseded before we saw it committed
                    P["push"].append(float("inf"))  # r3 (clerk): counted as a miss in the percentiles, never dropped
                st["ms"] = ms
                st["open"] = (ms, mk)
                P["pushes"] += 1
            if st["open"] is not None and tg == st["open"][1] and sl >= st["open"][0]:
                P["push"].append(sl - st["open"][0])
                st["open"] = None
    span = (samples[-1]["t"] - samples[0]["t"]) / 60000
    print(f"samples {len(samples)} over {span:.1f} min, slots {samples[0]['slot']}..{samples[-1]['slot']}")
    hdr = "market      clock lag p50/p95/max   commit lag/push p50/p95/max (n)   pushes seen  superseded-uncommitted  pending-samples  |committed-pushed| bps p50/p95/max"
    print(hdr)
    out = {}
    for m, P in per.items():
        ab = [abs(x) for x in P["bps"]]
        row = {
            "clock_p50": pct(P["clock"], 50), "clock_p95": pct(P["clock"], 95), "clock_max": max(P["clock"]) if P["clock"] else None,
            "commit_p50": pct(P["push"], 50), "commit_p95": pct(P["push"], 95), "commit_max": max(P["push"]) if P["push"] else None, "commit_n": len(P["push"]),
            "pushes": P["pushes"], "superseded_uncommitted": P["uncommitted_pushes"], "pending_samples": len(P["pending"]), "samples": len(P["clock"]),
            "pending_max": max(P["pending"]) if P["pending"] else 0, "stale_reads_dropped": P.get("stale_reads", 0),
            "bps_p50": round(pct(ab, 50), 2) if ab else None, "bps_p95": round(pct(ab, 95), 2) if ab else None, "bps_max": round(max(ab), 2) if ab else None,
        }
        out[m] = row
        print(f"{m:<11} {row['clock_p50']}/{row['clock_p95']}/{row['clock_max']:<12} {row['commit_p50']}/{row['commit_p95']}/{row['commit_max']} ({row['commit_n']})"
              f"{'':<8}{row['pushes']:<12} {row['superseded_uncommitted']:<23} {row['pending_samples']}/{row['samples']} (max {row['pending_max']}){'':<3} {row['bps_p50']}/{row['bps_p95']}/{row['bps_max']}")
    if len(sys.argv) > 2:
        json.dump(out, open(sys.argv[2], "w"), indent=1)

if __name__ == "__main__":
    main(sys.argv[1])
