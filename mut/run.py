# run.py SHARD OF [only.json]: (first the fast tests at the lines) each fault of mut/list.json in a copy of the tree; it counts as found when a fixed case, a helper's scene or one of ten random worlds fails.
# "time" counts only when the tests ran for five times as long as they take without a fault, on this machine, as many at once (before 27 Dec the limit was a fixed 240 s, which `cases` alone could reach without any fault)
import json,os,shutil,signal,subprocess,sys,threading,time
from concurrent.futures import ThreadPoolExecutor
from queue import Queue
shard,of=int(sys.argv[1]),int(sys.argv[2]); A=json.load(open('mut/list.json'))
if len(sys.argv)>3: only=set(json.load(open(sys.argv[3]))); A=[m for m in A if m['what'].replace('\n',' ') in only]
L=[m for i,m in enumerate(A) if i%of==shard]; root=os.getcwd(); W=Queue(); FAST=[f'src/lean/saver/{f}.test.ts' for f in ('saver','tried','nodes','lanes','drains','e2e/work','e2e/reader')]; LIMIT={}
for k in range(4):
    d=f'/tmp/w{k}'; os.makedirs(d,exist_ok=True)
    for x in ('src','package.json','tsconfig.json'): (shutil.copytree if os.path.isdir(x) else shutil.copy)(x,f'{d}/{x}')
    os.symlink(f'{root}/node_modules',f'{d}/node_modules'); W.put(d)
env={**os.environ,'LEAN_REAL_PROGRAMS':'1'}
def run(d,name,cmd,bad,more={}):
    """the first line that says what broke; stops there"""
    t0=time.time(); p=subprocess.Popen(cmd,cwd=d,env={**env,**more},stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,start_new_session=True); late=[]
    def end(): # (with the processes that node --test starts)
        try: os.killpg(p.pid,signal.SIGKILL)
        except ProcessLookupError: pass
    h=threading.Timer(LIMIT.get(name,3000),lambda:(late.append(1),end())); h.start(); why=None
    for l in p.stdout:
        if bad(l): why=l.strip()[:60]; end(); break
    p.stdout.close(); code=p.wait(); h.cancel(); return why or (f'time {name} {round(time.time()-t0)} s' if late else None if code==0 else f'failed {name}')
node=['node','--import','tsx/esm']; no=lambda l:l.strip().startswith('not ok')
def test(d,f): return run(d,f,[*node,'--test','--test-reporter=tap',f'src/lean/saver/e2e/{f}.test.ts'],no)
def quick(d): return run(d,'fast',[*node,'--test','--test-reporter=tap',*FAST],no)
def seeds(d): return run(d,'worlds',[*node,'src/lean/saver/e2e/machine.ts'],lambda l:'BROKEN' in l or 'ERROR' in l,{'SEEDS':'1000001-1000040','STEP':'4','MOST':'60'})
def base(k):
    d=W.get(); out=[]
    for n,f in (('fast',quick),('cases',lambda d:test(d,'cases')),('helper',lambda d:test(d,'helper')),('wishes',lambda d:test(d,'wishes')),('watched',lambda d:test(d,'watched')),('crowds',lambda d:test(d,'crowds')),('worlds',seeds)): t=time.time(); why=f(d); out.append((n,time.time()-t,why))
    W.put(d); return out
def one(m):
    d=W.get(); p=f"{d}/{m['file']}"; s=open(p).read(); u=s.encode('utf-16-le')
    try:
        open(p,'w').write((u[:2*m['from']]+m['text'].encode('utf-16-le')+u[2*m['to']:]).decode('utf-16-le')); h='helper.ts' in m['file']; why=quick(d) or (test(d,'wishes') or test(d,'helper') if h else test(d,'cases') or ('work.ts' in m['file'] and test(d,'crowds')) or (test(d,'watched') or test(d,'wishes') or test(d,'helper') if 'outsider' in m['file'] else test(d,'wishes') or seeds(d)))
        print(('@K ' if why else '@S ')+m['what'].replace('\n',' ')+f" @{m['from']}"+(f' | {why}' if why else ''),flush=True)
    finally: open(p,'w').write(s); W.put(d)
with ThreadPoolExecutor(4) as ex:
    for out in ex.map(base,range(4)):
        for n,t,why in out:
            assert not why,(n,why); LIMIT[n]=max(LIMIT.get(n,0) if n in LIMIT else 0,5*t)
    print('@B without a fault, four at once, limits in s:',{n:round(t) for n,t in LIMIT.items()},flush=True); list(ex.map(one,L))
