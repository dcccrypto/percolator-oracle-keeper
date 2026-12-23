#!/bin/bash
# lean-health.sh SVC_DIR  — exit 0 healthy, 1 degraded (keepers up, some warning), 2 down. Prints one JSON line. Used by launchd (com.percolator.lean-keeper-health) and by hand.
SVC=${1:-}; [ -n "$SVC" ] || { echo '{"status":"DOWN","problems":["usage: lean-health.sh SVC_DIR"]}'; exit 2; }; R="$SVC/run"
python3 - "$R" <<'PY'
import json,sys,time,os
R=sys.argv[1]; now=time.time(); out={"checkedAt":time.strftime("%FT%TZ",time.gmtime(now)),"problems":[],"warnings":[]}
def rd(f):
    try: return json.load(open(os.path.join(R,f)))
    except Exception as e: return None
def served(f,key="markets"):
    d=rd(f); return len(d.get(key,[])) if d else 0
out["relayMarkets"]=served("relay.json"); out["rcMarkets"]=served("rc.json")
# a user instance (LEAN_SERVICE_SET=user) has adapter.json and an empty relay.json
user=os.path.exists(os.path.join(R,"adapter.json"))
if user: out["userMarkets"]=served("adapter.json")
try: ts=int(open(os.path.join(R,"last-discover-ok-ts")).read()); out["discoverOkAgeSec"]=int(now-ts)
except Exception: ts=None
if ts is None or now-ts>600: out["problems"].append("no successful discovery for >10 min (new markets are not picked up)")
try: out["lastDiscover"]=open(os.path.join(R,"last-discover.txt")).read().strip()[:200]
except Exception: pass
cut=0
try: cut=int(open(os.path.join(R,"discover-cut")).read().strip())
except FileNotFoundError: pass
except Exception: out["warnings"].append("discover-cut is unreadable: cannot tell whether eligible markets are being cut")
if cut<0: cut=0; out["warnings"].append("discover-cut is negative: cannot tell whether eligible markets are being cut")
out["cutMarkets"]=cut
if cut>0: out["warnings"].append(f"{cut} eligible market(s) are NOT served and NOT cranked (served set capped by LEAN_DISCOVER_MAX): raise it")
# new-market fast path (scripts/lean-fastpath.ts): absent file = not enabled (LEAN_FASTPATH=0 / older service); present but stale or failing = new markets wait for the next full pass (minutes; a market goes stale after maxStaleness slots)
fp=rd("fastpath-health.json")
if fp is not None:
    fage=now-os.path.getmtime(os.path.join(R,"fastpath-health.json")); out["fastPath"]={"fileAgeSec":int(fage),"admittedTotal":fp.get("admittedTotal"),"pending":fp.get("pending"),"errors":fp.get("errors")}
    lok=fp.get("lastOkMs") or 0
    if fage>60: out["warnings"].append(f"fast path is not running (health file {int(fage)}s old): a new market is served only by the next full discover pass")
    elif lok and now*1000-lok>60000: out["warnings"].append(f"fast path has had no successful poll for {int((now*1000-lok)/1000)}s ({str(fp.get('lastErr') or '')[:80]}): a new market is served only by the next full discover pass")
for role,n in (("relay",out["relayMarkets"]),("user",out.get("userMarkets",0)),("rc",out["rcMarkets"])):
    if n==0: continue
    d=rd(f"health-{role}.json")
    if not d: out["problems"].append(f"{role}: no health file"); continue
    age=now-os.path.getmtime(os.path.join(R,f"health-{role}.json")); h=d.get("health",d)
    out[role]={"fileAgeSec":int(age),"code":h.get("code"),"uptimeSec":h.get("uptimeSec"),"reasons":(h.get("reasons") or [])[:3]}
    if age>90: out["problems"].append(f"{role}: health file stale {int(age)}s")
    elif h.get("code") in (2,3): out["problems"].append(f"{role}: code {h.get('code')} {(h.get('reasons') or [''])[0][:100]}")
    elif h.get("code")==1: out["warnings"].append(f"{role}: degraded {(h.get('reasons') or [''])[0][:100]}")
out["status"]="DOWN" if out["problems"] else ("DEGRADED" if out["warnings"] else "OK")
print(json.dumps(out)); sys.exit(2 if out["problems"] else (1 if out["warnings"] else 0))
PY
