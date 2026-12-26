# run.py SHARD OF: (first the fast tests at the lines) each fault of mut/list.json in a copy of the tree; it counts as found when a fixed case, a helper's scene or one of ten random worlds fails
import json,os,shutil,subprocess,sys
from concurrent.futures import ThreadPoolExecutor
from queue import Queue
shard,of=int(sys.argv[1]),int(sys.argv[2]); L=[m for i,m in enumerate(json.load(open('mut/list.json'))) if i%of==shard]; root=os.getcwd(); W=Queue()
for k in range(4):
    d=f'/tmp/w{k}'; os.makedirs(d,exist_ok=True)
    for x in ('src','package.json','tsconfig.json'): (shutil.copytree if os.path.isdir(x) else shutil.copy)(x,f'{d}/{x}')
    os.symlink(f'{root}/node_modules',f'{d}/node_modules'); W.put(d)
env={**os.environ,'LEAN_REAL_PROGRAMS':'1'}
def test(d,f):
    try: r=subprocess.run(['node','--import','tsx/esm','--test','--test-reporter=tap',f'src/lean/saver/e2e/{f}.test.ts'],cwd=d,env=env,capture_output=True,text=True,timeout=240)
    except subprocess.TimeoutExpired: return 'time'
    return None if r.returncode==0 else next((l.strip()[:60] for l in r.stdout.split('\n') if l.strip().startswith('not ok')),'failed')
def quick(d):
    try: r=subprocess.run(['node','--import','tsx/esm','--test','--test-reporter=tap',*[f'src/lean/saver/{f}.test.ts' for f in ('saver','nodes','lanes','e2e/work','e2e/reader')]],cwd=d,env=env,capture_output=True,text=True,timeout=120)
    except subprocess.TimeoutExpired: return 'time'
    return None if r.returncode==0 else next((l.strip()[:60] for l in r.stdout.split('\n') if l.strip().startswith('not ok')),'failed')
def seeds(d):
    try: r=subprocess.run(['node','--import','tsx/esm','src/lean/saver/e2e/machine.ts'],cwd=d,env={**env,'SEEDS':'1000001-1000040','STEP':'4','MOST':'60'},capture_output=True,text=True,timeout=300)
    except subprocess.TimeoutExpired: return 'time'
    return None if r.returncode==0 else 'world: '+next((l[:50] for l in r.stdout.split('\n') if 'BROKEN' in l or 'ERROR' in l),'')
def one(m):
    d=W.get(); p=f"{d}/{m['file']}"; s=open(p).read(); u=s.encode('utf-16-le')
    try:
        open(p,'w').write((u[:2*m['from']]+m['text'].encode('utf-16-le')+u[2*m['to']:]).decode('utf-16-le')); h='helper.ts' in m['file']; why=quick(d) or (test(d,'helper') if h else test(d,'cases') or (seeds(d) if 'outsider' not in m['file'] else None))
        print(('@K ' if why else '@S ')+m['what'].replace('\n',' ')+(f' | {why}' if why else ''),flush=True)
    finally: open(p,'w').write(s); W.put(d)
with ThreadPoolExecutor(4) as ex: list(ex.map(one,L))
