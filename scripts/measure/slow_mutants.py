# slow_mutants.py : each break of slow.py in a copy of its own, four at a time, on the two rows of #662. Only for measuring
import concurrent.futures as cf, os, re, shutil, subprocess
P = 'src/lean/price/'
LOOPS, THIRD, MIN = 'for (const i of [0, 1]) every(ROOM_MS, () => read(i));', 'every(THIRD_EVERY_MS, third);', 'every(ROOM_MS, () => rooms.minute([...markets.keys()]));'
B = {
 'third-waits-for-second': [(LOOPS, 'let r2: Promise<unknown> = Promise.resolve(); every(ROOM_MS, () => read(0)); every(ROOM_MS, () => (r2 = read(1)));'), (THIRD, 'every(THIRD_EVERY_MS, async () => { await r2; await third(); });')],
 'minute-waits-for-both': [(LOOPS + ' ' + MIN, 'every(ROOM_MS, async () => { await Promise.all([read(0), read(1)]); rooms.minute([...markets.keys()]); });')],
 'minute-waits-for-first': [(LOOPS + ' ' + MIN, 'every(ROOM_MS, () => read(1)); every(ROOM_MS, async () => { await read(0); rooms.minute([...markets.keys()]); });')],
 'third-only-when-gone': [('THIRD_AHEAD_MS = 15_000', 'THIRD_AHEAD_MS = 0')],
 'third-once-a-minute': [('THIRD_EVERY_MS = 5_000', 'THIRD_EVERY_MS = 60_000')],
 'third-never': [(THIRD, 'void third;')],
 'second-reads-once': [(LOOPS, 'every(ROOM_MS, () => read(0)); void read(1);')],
 'first-reads-once': [(LOOPS, 'every(ROOM_MS, () => read(1)); void read(0);')],
 'no-minute': [(MIN, '')],
}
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
