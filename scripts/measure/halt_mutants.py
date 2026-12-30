# halt_mutants.py FROM TO : the planted faults of break.py (halt only) with the numbers FROM to TO, each in a copy of its own, four at a time. Only for measuring
import concurrent.futures as cf, importlib, os, re, shutil, subprocess, sys
sys.path.insert(0, 'scripts/measure')
M = importlib.import_module('break').M
P = 'src/lean/price/'

def one(i):
    kind, what, f, a, b = M[i]; key = f'H{i:02d}'; root = f'/tmp/mutant-{key}'
    shutil.copytree('.', root, symlinks=True, ignore=shutil.ignore_patterns('.git', 'node_modules'))
    os.symlink(os.path.abspath('node_modules'), root + '/node_modules')
    s = open(f'{root}/{P}{f}').read(); a, b = (a, b) if isinstance(a, tuple) else ((a,), (b,)); assert all(s.count(x) == 1 for x in a), (key, what)
    line = s[:s.index(a[0])].count('\n') + 1
    for x, y in zip(a, b): s = s.replace(x, y)
    open(f'{root}/{P}{f}', 'w').write(s)
    o = subprocess.run(['node', '--import', 'tsx/esm', '--test', P + 'halt.test.ts'], cwd=root, capture_output=True, text=True).stdout
    red, green = [], sum(l.startswith('✔') for l in o.split('\n'))
    for l in o.split('\n'):
        r = re.sub(r' \([\d.]+m?s\)$', '', l[2:])
        if l.startswith('✖') and 'failing tests' not in l and r not in red: red.append(r)
    return f'{key} {P}{f}:{line} {what}: ' + (f'KILLED, {len(red)} red, {green} green, by: ' + ' || '.join(red[:6]) if red else f'SURVIVED, {green} green')

todo = [i for i in range(int(sys.argv[1]), int(sys.argv[2]) + 1) if i < len(M) and M[i][0] == 'halt' and M[i][2] not in (None, 'OLD')]
with cf.ThreadPoolExecutor(4) as ex:
    for x in ex.map(one, todo): print('MUT ' + x, flush=True)
