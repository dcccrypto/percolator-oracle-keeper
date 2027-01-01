#!/bin/bash
set -e; mkdir /tmp/b; git archive "$BASE" src/lean/saver | tar -x -C /tmp/b; cp -r /tmp/b/src/lean/saver src/lean/saverbase
python3 - "$1" <<'P'
import json,sys
d=json.load(open(f"scenes/{sys.argv[1]}.json")); json.dump([x for x in d if x["saver"]!="gate"],open("scenes/now.json","w"))
P
sed -i 's/ThreadPoolExecutor(6)/ThreadPoolExecutor(4)/; s/timeout=400/timeout=900/' scenes/batch.py; python3 scenes/batch.py scenes/now.json $2.ts
