import json,os,sys
bad=0; n=landed=lines=0
for other in ("again","head"):
    a,b=(set(os.listdir(f"/tmp/out-{x}")) for x in ("base",other)); assert a==b,(a^b)
    for f in sorted(a):
        x,y=(json.load(open(f"/tmp/out-{v}/{f}")) for v in ("base",other))
        if len(x)!=len(y): print(f"{other} {f}: {len(x)} and {len(y)} worlds"); bad+=1; continue
        d=[i for i,(p,q) in enumerate(zip(x,y)) if p!=q]
        if other=="head": n+=len(x); landed+=sum(len(p["landed"]) for p in x); lines+=sum(len(p["lines"]) for p in x)
        if d:
            bad+=1; i=d[0]; print(f"{other} {f}: {len(d)} of {len(x)} worlds differ, the first is {i} (seed {x[i]['seed']})")
            for k in ("lines","landed"):
                for j,(p,q) in enumerate(zip(x[i][k],y[i][k])):
                    if p!=q: print(f"  {k}[{j}]\n    {p[:300]}\n    {q[:300]}"); break
print(f"{n} worlds, {landed} landed transactions, {lines} lines: {'all the same' if not bad else str(bad)+' files differ'}"); sys.exit(bad>0)
