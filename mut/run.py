"""One mutant after the other: python3 mut/run.py SHARD OF. A line per mutant: KILLED with the tests that fail, or ALIVE."""
import hashlib, json, os, re, subprocess, sys, time
i, n = int(sys.argv[1]), int(sys.argv[2]); B = 'src/lean/rewrite/'; P = B + 'e2e/programs/'
for f in sorted(os.listdir(P)):
    if f.endswith('.so'): print(hashlib.sha256(open(P + f, 'rb').read()).hexdigest(), f)
def run(files, env, limit):
    try: out = subprocess.run(['node', '--import', 'tsx/esm', '--test', '--test-reporter=spec', *files], env={**os.environ, 'TSX_DISABLE_CACHE': '1', **env}, capture_output=True, text=True, timeout=limit).stdout
    except subprocess.TimeoutExpired as e: out = (e.stdout or b'').decode() + f'\n✖ TIMEOUT after {limit} s (1ms)\n'
    passed = len(re.findall(r'^✔ ', out, re.M))
    return sorted({m[:90] for m in re.findall(r'^✖ (.*ms\))', out, re.M)}), passed
units = sorted(B + f for f in os.listdir(B) if f.endswith('.test.ts')); alive = 0
for m in json.load(open('mut/list.json'))[i::n]:
    f = os.path.normpath(B + m['file']); s = open(f).read(); assert s.count(m['old']) == 1, m['name']
    x = s.replace(m['old'], m['new'])
    for a, b in m.get('also', []): assert x.count(a) == 1, m['name']; x = x.replace(a, b)
    open(f, 'w').write(x); t = time.time(); c = m['cases']
    try:
        if c.startswith('@'): unit, real, ran = run([c[1:]], {}, 300)[0], [], 1
        else:
            unit = []; real, ran = [], 1
            if c != '-': file, case = c.split(':'); real, ran = run([B + f'e2e/{file}.test.ts'], {'LEAN_REAL_PROGRAMS': '1', **({} if case == 'ALL' else {'CASE': case})}, 1500); ran += len(real)
    finally: open(f, 'w').write(s)
    dead = unit or real; alive += not dead
    print(f"{m['name']}: {'KILLED' if dead else 'ALIVE' if ran else 'NO CASE RAN'} {f}:{m['line']} ({c}) unit{unit} real{real} {time.time() - t:.0f} s", flush=True)
print('alive', alive)
