import json,subprocess,sys
from concurrent.futures import ThreadPoolExecutor
sc=json.load(open(sys.argv[1])); f=sys.argv[2] if len(sys.argv)>2 else "who.ts"
def r(x):
    try:
        p=subprocess.run(["node","--import","tsx/esm","src/lean/saver/e2e/"+f,json.dumps(x)],capture_output=True,text=True,timeout=400)
        return p.stdout.strip() or "ERR "+x["name"]+x["saver"]+" "+p.stderr[-160:].replace(chr(10)," ")
    except Exception as e: return "ERR "+x["name"]+str(e)[:200]
with ThreadPoolExecutor(6) as ex:
    for o in ex.map(r,sc): print(o,flush=True)
