# slow_mutants.py : each break of slow.py in a copy of its own, four at a time, on the two rows of #662. Only for measuring
import concurrent.futures as cf, os, re, shutil, subprocess
P = 'src/lean/price/'; src = open('scripts/measure/slow.py').read(); ns = {}; exec(src[src.index('B = {'):src.index('if v == "old-14d75385"')], ns); B = {k: v for k, v in ns['B'].items() if v}
B['minute-never-waits'] = [("env.sleep(MINUTE_WAIT_MS)", "env.sleep(0)")]
def one(x):
    i, (name, edits) = x; key = f'S{i + 1:02d}'; root = f'/tmp/mutant-{key}'; shutil.copytree('.', root, symlinks=True, ignore=shutil.ignore_patterns('.git', 'node_modules')); os.symlink(os.path.abspath('node_modules'), root + '/node_modules')
    f = f'{root}/{P}index.ts'; s = open(f).read(); line = 0
    for a, b in edits: assert s.count(a) == 1, (key, a, s.count(a)); line = s[:s.index(a)].count('\n') + 1; s = s.replace(a, b)
    open(f, 'w').write(s); o = subprocess.run(['node', '--import', 'tsx/esm', '--test', '--test-name-pattern=provider that refuses everything, 10 s', P + 'price.test.ts'], cwd=root, capture_output=True, text=True).stdout
    red = []; said = ' / '.join(re.findall(r'at worst .*|the room rises by .*', o))
    for l in o.split('\n'):
        r = re.sub(r' \([\d.]+m?s\)$', '', l[2:])
        if l.startswith('✖') and 'failing tests' not in l and r not in red: red.append(r)
    return f'{key} {P}index.ts:{line} {name}: ' + (f'KILLED, {len(red)} red, {sum(l.startswith("✔") for l in o.split(chr(10)))} green, by: ' + ' || '.join(red) if red else 'SURVIVED') + f' [{said}]'
with cf.ThreadPoolExecutor(4) as ex:
    out = list(ex.map(one, enumerate(B.items())))
print('\n'.join(out)); print(f'{len(out)} mutants, {sum("SURVIVED" in x for x in out)} left alive')
