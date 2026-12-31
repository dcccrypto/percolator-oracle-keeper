set -u
S=src/lean/saver/e2e; cp rev/h1.test.ts rev/h2.test.ts rev/h3.test.ts $S/
go() { node --import tsx/esm --test --test-reporter=tap "$@" 2>&1 | grep -E "^(# )?T [1-9]|not ok|^ok|^# |rror:|expected|actual" | grep -vE "^# Subtest|Deprec" | cut -c1-1800; }
(go --test-name-pattern="^table 1" $S/h1.test.ts > /tmp/a) & (go $S/h2.test.ts > /tmp/b) & (go $S/h3.test.ts > /tmp/c) & wait
cat /tmp/a /tmp/b /tmp/c
exit 0
