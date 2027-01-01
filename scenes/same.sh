#!/bin/bash
# three whole runs of the base's ordinary scenes: the base, the base again, and the head. Every line that a saver wrote and every transaction that landed, one after the other
set -e; root=$PWD
for v in base again head; do d=/tmp/$v; mkdir $d; if [ $v = head ]; then git archive HEAD | tar -x -C $d; rm $d/src/lean/saver/e2e/*.test.ts; git archive "$BASE" src/lean/saver/e2e | tar -x -C $d; else git archive "$BASE" | tar -x -C $d; fi; ln -s $root/node_modules $d/node_modules
  python3 - $d/src/lean/saver/e2e/sim.ts <<'P'
import sys
p=sys.argv[1]; t=open(p).read(); a="for (let i = 0; i < 3; i++) this.dice(); }"; assert t.count(a)==1
t=t.replace(a,"for (let i = 0; i < 3; i++) this.dice(); sims.push(this); }")
t=t.replace("export class Sim {",'const sims: Sim[] = []; process.on("exit", () => { const file = `${process.env.OUT}/${process.argv[1].split("/").pop()}.json`; /* (a test that starts itself once more writes here too: the one with more worlds counts) */ if (fs0.existsSync(file) && JSON.parse(fs0.readFileSync(file, "utf8")).length >= sims.length) return; fs0.writeFileSync(file, JSON.stringify(sims.map((s) => ({ seed: s.seed, slot: s.w.slot, lines: s.lines, landed: s.w.landed.map((x: any) => `${x.slot ?? ""} ${x.sig} ${x.ok} ${x.ops}`) })))); });\nexport class Sim {',1)
open(p,"w").write('import * as fs0 from "node:fs";\n'+t)
P
done
for v in base again head; do mkdir -p /tmp/out-$v; ( cd /tmp/$v; OUT=/tmp/out-$v node --import tsx/esm --test --test-concurrency=2 --test-reporter=spec src/lean/saver/e2e/*.test.ts > /tmp/$v.txt 2>&1; echo "$v: $(grep -E '^ℹ (pass|fail)' /tmp/$v.txt | tr '\n' ' ')"; grep '^✖' /tmp/$v.txt | head -5 ) & done; wait
python3 scenes/same.py
sha256sum /tmp/base/src/lean/saver/*.ts /tmp/head/src/lean/saver/*.ts | grep -v test.ts
