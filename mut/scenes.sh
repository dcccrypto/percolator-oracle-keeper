#!/bin/bash
# scenes.sh SHARD OF : lines "TREE script args" of ${LIST:-$([ -e mut/now.txt ] && echo mut/now.txt || echo mut/frozen/list.txt)}, four at a time, each in the tree with those files of the saver
export LEAN_REAL_PROGRAMS=1; root=$PWD
for t in $(ls mut/tree); do d=/tmp/t-$t; mkdir -p $d; cp -r src package.json tsconfig.json $d/; cp mut/tree/$t/*.ts $d/src/lean/saver/; cp mut/scenes/*.ts $d/src/lean/saver/e2e/; [ -d mut/tree/$t/e2e ] && cp mut/tree/$t/e2e/*.ts $d/src/lean/saver/e2e/; ln -s $root/node_modules $d/node_modules; done
awk -v s=$1 -v n=$2 'NF && NR % n == s' ${LIST:-$([ -e mut/now.txt ] && echo mut/now.txt || echo mut/frozen/list.txt)} | ROOT=$root xargs -P 4 -I{} bash -c 'set -- {}; bash $ROOT/mut/one.sh "$@"'
