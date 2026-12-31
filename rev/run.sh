set -u
S=src/lean/saver/e2e; cp rev/h3.test.ts $S/
node --import tsx/esm --test $S/h3.test.ts 2>&1 | grep -E "^(# )?T [1-9]|not ok|^ok|^# (pass|fail)|rror|expected|actual" | cut -c1-900
exit 0
