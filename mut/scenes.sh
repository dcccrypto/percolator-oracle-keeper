#!/bin/bash
# scenes.sh SHARD OF : lines "TREE script args" of mut/scenes.txt, four at a time, each in the tree with those files of the saver
export LEAN_REAL_PROGRAMS=1; root=$PWD
for t in $(ls mut/tree); do d=/tmp/t-$t; mkdir -p $d; cp -r src package.json tsconfig.json $d/; cp mut/tree/$t/*.ts $d/src/lean/saver/; cp mut/scenes/*.ts $d/src/lean/saver/e2e/; ln -s $root/node_modules $d/node_modules; done
awk -v s=$1 -v n=$2 'NF && NR % n == s' mut/scenes.txt | xargs -P 4 -I{} bash -c 'set -- {}; cd /tmp/t-$1; r=$(timeout 900 node --import tsx/esm src/lean/saver/e2e/$2.ts "${@:3}" 2>&1 | tail -1 | cut -c1-420); echo "@@ [$*] $r"'
