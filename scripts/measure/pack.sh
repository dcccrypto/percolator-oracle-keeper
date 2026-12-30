#!/bin/bash
# pack.sh PART [N] : one part of the evidence for #661, each file printed after a line "@@FILE name"
P=src/lean/price; HEAD_SHA=332b61cef3077ad782160b6af331d374cc33393e; BASE=368c71dd; T="node --import tsx/esm"; M=scripts/measure
git diff --quiet $HEAD_SHA -- src scripts/halt-figures.ts || { echo "src is not that of $HEAD_SHA"; exit 1; }
rows() { grep -E '^(✔|✖|ℹ (tests|pass|fail))|AssertionError' | grep -v 'failing tests' | sed -E 's/ \([0-9.]+m?s\)$//; s/^✔/PASS/; s/^✖/FAIL/' | awk '!seen[$0]++'; }
hashes() { sha256sum $P/nodes.ts $P/index.ts $P/room.ts $P/halt.test.ts $P/quorum.test.ts $P/corpus/stops.ts $P/corpus/ways.ts $P/corpus/sim.ts; }
old() { for x in nodes index room; do git show $BASE:$P/$x.ts > $P/$x.ts; done; }
file() { echo "@@FILE $1"; cat "$1"; echo "@@END"; }
top() { echo "$1, head $HEAD_SHA, GitHub $GITHUB_RUN_ID"; hashes; }
case $1 in
  green)
    { top "the head's own files"; $T --test $P/halt.test.ts $P/quorum.test.ts $P/launch.test.ts $P/corpus/room.test.ts 2>&1 | rows; echo "GREEN when fail is 0"; } > green-head.log
    file green-head.log ;;
  red)
    old; { top "the rows of the head on nodes.ts, index.ts and room.ts of $BASE"; $T --test $P/halt.test.ts 2>&1 | rows; } > red-on-$BASE.log
    file red-on-$BASE.log ;;
  redold)
    git show 9a378397:$P/nodes.ts > $P/nodes.ts; { top "the rows of the head on nodes.ts of 9a378397 (council round 1)"; $T --test $P/halt.test.ts 2>&1 | rows; } > red-on-9a378397.log
    file red-on-9a378397.log ;;
  examples)
    $T scripts/halt-figures.ts > examples.md; file examples.md ;;
  ways)
    for i in 0 1 2 3; do $T $M/manyways.mts "$PWD" $(( i * 10000 + 1 )) $(( i * 10000 + 10000 )) > w$i.log & done; wait; { hashes | head -1; cat w0.log w1.log w2.log w3.log; } > ways.log; file ways.log ;;
  mutants)
    python3 $M/halt_mutants.py $(( $2 * 6 + 2 )) $(( $2 * 6 + 7 )) > m.log; { hashes; grep '^MUT' m.log | cut -c5-; } > mutants-$2.part
    file mutants-$2.part ;;
  drawn)
    for i in 0 1 2 3; do $T $M/many.mts "$PWD" $(( $2 * 120 + i * 30 + 1 )) $(( $2 * 120 + i * 30 + 30 )) > d$i.log & done; wait
    { hashes | head -1; cat d0.log d1.log d2.log d3.log; } > drawn-$2.part; file drawn-$2.part ;;
  stops)
    if [ "$2" = base ]; then old; fi
    for ms in 220 400 600; do $T scripts/halt-figures.ts stops $ms > s$ms.log & done; $T scripts/halt-figures.ts starts > t.log & wait; $T scripts/halt-figures.ts loss > l.log
    { top "$2"; cat l.log; echo; echo "2. The chain stands, SOL is 20 % up when it goes on and the pools hear of it 40 slots later. Seconds from its end to the first price of an order and of a robot (median of 5 seeds, and the longest), prices of before that were served after it, and what an order that was signed at the last price of before meets by the program's 20 s, when the chain's clock is right"; cat s220.log s400.log s600.log; echo; echo "3. The chain goes on all the time; ours is away for so many seconds and starts again. The longest time without a price for an order, the absence included (median of 5 seeds, and the longest)"; cat t.log; } > stops-$2.part
    file stops-$2.part ;;
  cost)
    if [ "$2" = base ]; then old; fi
    for i in 0 1 2 3; do $T scripts/halt-figures.ts cost $((i * 3 + 1)) $((i * 3 + 3)) > c$i.log & done; wait; { top "$2"; cat c0.log c1.log c2.log c3.log | grep ^COST; } > cost-$2.part; file cost-$2.part ;;
  phase)
    if [ "$2" = nobeat ]; then sed -i 's/BEAT_MS = 15_000/BEAT_MS = 1e12/' $P/index.ts; fi
    for t in 30 33 37 41; do $T $M/phase.mts "$PWD" $t > p$t.log & done; wait; { echo "$2"; cat p30.log p33.log p37.log p41.log; } > phase-$2.part; file phase-$2.part ;;
esac
