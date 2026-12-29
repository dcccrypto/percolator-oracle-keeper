# only.py BASE HEAD : the faults of list.json that are in a line of src/lean/saver that differs between the two -> only.json
import json,re,subprocess,sys
d=subprocess.run(["git","diff","-U0",sys.argv[1],sys.argv[2],"--","src/lean/saver"],capture_output=True,text=True).stdout; at={}; f=None
for l in d.split("\n"):
    if l.startswith("+++ "): f=l[6:]
    m=re.match(r"@@ -\S+ \+(\d+)(?:,(\d+))? @@",l)
    if m: at.setdefault(f,set()).update(range(int(m[1]),int(m[1])+int(m[2] or 1)))
A=json.load(open("mut/list.json")); o=[m["what"].replace("\n"," ") for m in A if int(re.match(r"\w+:(\d+)",m["what"])[1]) in at.get(m["file"],())]; json.dump(o,open("mut/only.json","w"),indent=0)
n={}
for x in o: n[x.split(":")[0]]=n.get(x.split(":")[0],0)+1
print(len(A),len(o),len(set(o)),n)
