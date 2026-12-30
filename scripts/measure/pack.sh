#!/bin/bash
# pack.sh PART : one part of the evidence for #662, each file printed after a line "@@FILE name"
P=src/lean/price; HEAD_SHA=b73817d1fdb138256995db5d2cc4cb06557d252c; BASE=f60117b7; FIRST=14d75385
git diff --quiet $HEAD_SHA -- src || { echo "src is not that of $HEAD_SHA"; exit 1; }
rows() { grep -E '^(✔|✖|ℹ (tests|pass|fail))|AssertionError|minutes(,|:)' | grep -v 'failing tests' | sed -E 's/ \([0-9.]+m?s\)$//; s/^✔/PASS/; s/^✖/FAIL/' | awk '!seen[$0]++'; }
hashes() { sha256sum $P/index.ts $P/room.ts $P/price.test.ts; }
old() { for x in index room; do git show $1:$P/$x.ts > $P/$x.ts; done; }
file() { echo "@@FILE $1"; cat "$1"; echo "@@END"; }
two() { node --import tsx/esm --test --test-name-pattern="provider that refuses everything, 10 s" $P/price.test.ts 2>&1 | rows; }
case $1 in
  green) { echo "head $HEAD_SHA, GitHub $GITHUB_RUN_ID"; hashes; node --import tsx/esm --test $P/price.test.ts $P/quorum.test.ts $P/corpus/room.test.ts $P/corpus/load.test.ts 2>&1 | rows; echo "GREEN when fail is 0"; } > green-head.log; file green-head.log ;;
  red) for c in $BASE $FIRST; do old $c; { echo "the two rows of the head on index.ts and room.ts of $c, GitHub $GITHUB_RUN_ID"; hashes; two; } > red-on-$c.log; file red-on-$c.log; done ;;
  mutants) { hashes; python3 scripts/measure/slow_mutants.py; } > mutants.log; file mutants.log ;;
  now|base) if [ $1 = base ]; then old $BASE; fi; node --import tsx/esm scripts/measure/figures.mts "$PWD" calls > a.log & node --import tsx/esm scripts/measure/figures.mts "$PWD" rest > b.log & sleep 1; wait; { echo "$1, head $HEAD_SHA, GitHub $GITHUB_RUN_ID"; hashes; cat a.log b.log; } > figures-$1.part; file figures-$1.part ;;
esac
