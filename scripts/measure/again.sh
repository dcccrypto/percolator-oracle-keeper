#!/bin/bash
# again.sh WHICH : the row on the real clock ten times, one after the other
case $1 in
  base-f60117b7) for x in index room; do git show f60117b7:src/lean/price/$x.ts > src/lean/price/$x.ts; done ;;
  *) python3 scripts/measure/slow.py "$1" ;;
esac
for i in 1 2 3 4 5 6 7 8 9 10; do node --import tsx/esm --test --test-name-pattern="read again only when the last" src/lean/price/price.test.ts 2>&1 | grep -oE "[0-9]+ waits at once, [0-9]+ readings in"; done
