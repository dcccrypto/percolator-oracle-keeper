#!/bin/bash
# variant.sh NAME : puts one variant of the code in place
set -e; f=src/lean/price/index.ts
case $1 in
  now) ;;
  base) for x in nodes index room; do git show f60117b7:src/lean/price/$x.ts > src/lean/price/$x.ts; done ;;
  beatasbefore) for x in nodes index; do git show df3f3d3b:src/lean/price/$x.ts > src/lean/price/$x.ts; done ;;
  clock) sed -i 's/t < last\[0\] - 3_000/t < last[0]/' src/lean/price/nodes.ts; git diff --stat ;;
esac
