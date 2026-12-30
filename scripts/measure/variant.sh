#!/bin/bash
# variant.sh NAME : puts one variant of the code in place
set -e; f=src/lean/price/index.ts
case $1 in
  now) ;;
  base) for x in nodes index room; do git show f60117b7:src/lean/price/$x.ts > src/lean/price/$x.ts; done ;;
  nobeat) python3 - <<'P'
p="src/lean/price/index.ts"; s=open(p).read(); a="if (!naming[i] && t - node.heardAt >= BEAT_MS"; assert s.count(a)==1; open(p,"w").write(s.replace(a,"if (false && !naming[i] && t - node.heardAt >= BEAT_MS"))
P
  ;;
  ordersfirst) python3 - <<'P'
p="src/lean/price/index.ts"; s=open(p).read(); a="if (!naming[i] && t - node.heardAt >= BEAT_MS"; assert s.count(a)==1; open(p,"w").write(s.replace(a,"if (!naming[i] && !(node.limited && t - node.heardAt < 40_000 && [...open].some((q) => !q.look)) && t - node.heardAt >= BEAT_MS"))
P
  ;;
esac
