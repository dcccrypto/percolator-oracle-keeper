#!/bin/bash
# one.sh TREE SCRIPT ARGS.. : one scene; its last line, and how much the helper asked
case $2 in gem*) cd ${TREES:-/tmp/t-}$1; timeout 3000 node --import tsx/esm src/lean/saver/e2e/$2.ts 2>&1 | grep -E "CASE|Error" | cut -c1-420 | sed "s/^/@@ [$1 $2] /"; exit;; esac
case $2 in heldtrace) cd ${TREES:-/tmp/t-}$1; timeout 3000 node --import tsx/esm src/lean/saver/e2e/$2.ts "${@:3}" 2>&1 | cut -c1-600 | sed "s/^/@@ [$1 $3] /"; exit;; esac
cd ${TREES:-/tmp/t-}$1; r=$(timeout 5400 node --import tsx/esm src/lean/saver/e2e/$2.ts "${@:3}" 2>&1 | tail -2 | awk '/^@most/{m=$0;next}{r=$0}END{print substr(r,1,420) " " m}'); echo "@@ [$*] $r"
