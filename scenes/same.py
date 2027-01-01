import json,os,sys
load=lambda v,f: json.load(open(f"/tmp/out-{v}/{f}"))
names=[set(os.listdir(f"/tmp/out-{x}")) for x in ("base","again","head")]; assert names[0]==names[1]==names[2],names
bad=n=landed=lines=0
for f in sorted(names[0]):
    x,z,y=load("base",f),load("again",f),load("head",f)
    if x!=z: print(f"not compared, two runs of the base differ there too: {f} ({len(x)} worlds)"); continue
    n+=len(x); landed+=sum(len(p["landed"]) for p in x); lines+=sum(len(p["lines"]) for p in x); print(f"{'same' if x==y else 'DIFFERENT'}: {f}, {len(x)} worlds, {sum(len(p['landed']) for p in x)} landed")
    if x!=y:
        bad+=1; d=[i for i,(p,q) in enumerate(zip(x,y)) if p!=q] or [min(len(x),len(y))-1]; i=d[0]; print(f"  {len(d)} worlds differ, the first is {i} (seed {x[i]['seed']})")
        for k in ("lines","landed"):
            for j,(p,q) in enumerate(zip(x[i][k],y[i][k])):
                if p!=q: print(f"  {k}[{j}]\n    {p[:300]}\n    {q[:300]}"); break
print(f"TOTAL {n} worlds, {landed} landed transactions, {lines} lines: {'all the same' if not bad else str(bad)+' files differ'}"); sys.exit(bad>0)
