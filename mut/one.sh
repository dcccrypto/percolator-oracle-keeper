#!/bin/bash
# one.sh TREE SCRIPT ARGS.. : one scene; its last line, and how much the helper asked
cd ${TREES:-/tmp/t-}$1; r=$(timeout 5400 node --import tsx/esm src/lean/saver/e2e/$2.ts "${@:3}" 2>&1 | tail -2 | awk '/^@most/{m=$0;next}{r=$0}END{print substr(r,1,420) " " m}'); echo "@@ [$*] $r"
