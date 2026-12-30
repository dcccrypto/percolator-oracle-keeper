#!/bin/bash
# pack.sh PART : one part of the evidence for the council on #657, each file printed after a line "@@FILE name"
P=src/lean/price; HEAD_SHA=85667633fab9b63dfe1e4566ffb6e798bece3816; BASE=f60117b7; ROUND1=302818a4
rows() { grep -E '^(✔|✖|ℹ (tests|pass|fail))|AssertionError' | grep -v 'failing tests' | sed -E 's/ \([0-9.]+m?s\)$//; s/^✔/PASS/; s/^✖/FAIL/' | awk '!seen[$0]++'; }
hashes() { sha256sum $P/room.ts $P/pools.ts $P/room-volume.test.ts $P/pools.test.ts $P/golden.test.ts $P/golden.json $P/price.test.ts $P/corpus/room.test.ts $P/corpus/sim.ts; }
run() { node --import tsx/esm --test "$@" 2>&1 | rows; }
file() { echo "@@FILE $1"; cat "$1"; echo "@@END"; }
git diff --quiet $HEAD_SHA -- src scripts/room-figures.ts scripts/room-examples.md || { echo "src is not that of $HEAD_SHA"; exit 1; }
case $1 in
  rows)
    { echo "head $HEAD_SHA, GitHub $GITHUB_RUN_ID, $(date -u +%FT%TZ)"; hashes; run $P/room-volume.test.ts $P/pools.test.ts $P/golden.test.ts $P/price.test.ts $P/corpus/room.test.ts $P/corpus/price.test.ts $P/launch.test.ts; echo "GREEN when fail is 0"; } > green-head.log
    for c in $BASE $ROUND1; do
      for x in room pools; do git show $c:$P/$x.ts > $P/$x.ts; done
      { echo "the tests of $HEAD_SHA on room.ts and pools.ts of $c, GitHub $GITHUB_RUN_ID"; hashes; run $P/room-volume.test.ts $P/pools.test.ts; } > red-on-$c.log
      git checkout -q $HEAD_SHA -- $P/room.ts $P/pools.ts
    done
    file green-head.log; file red-on-$BASE.log; file red-on-$ROUND1.log ;;
  figures) { echo "head $HEAD_SHA, GitHub $GITHUB_RUN_ID"; sha256sum scripts/room-figures.ts $P/room.ts; node --import tsx/esm scripts/room-figures.ts scripts/measure/tokens.json; node --import tsx/esm scripts/measure/push.mts "$PWD"; } > grid.txt; file grid.txt ;;
  mutants) python3 scripts/measure/mutants.py mutants.tsv mutants.log; file mutants.tsv; file mutants.log ;;
  lives)
    many() { for i in 0 1 2 3; do node --import tsx/esm scripts/measure/lives.mts "$PWD" $((i * $1 + 1)) $(((i + 1) * $1)) $2 & done; wait; }
    { echo "head $HEAD_SHA, GitHub $GITHUB_RUN_ID"; hashes | head -2; many 250; many 250 devnet; } > lives-head.txt
    for x in room pools; do git show $BASE:$P/$x.ts > $P/$x.ts; done
    { echo "control: room.ts of $BASE"; hashes | head -2; many 25; many 25 devnet; } > lives-base.txt
    file lives-head.txt; file lives-base.txt ;;
esac
