set -u
S=src/lean/saver/e2e; cp rev/h1.test.ts rev/h2.test.ts $S/
go() { node --import tsx/esm --test --test-concurrency=4 "$@" 2>&1 | grep -E "^(# )?T [123]|not ok|^ok|^# |rror|expected|actual" | grep -vE "^# Subtest" | cut -c1-900; }
(go --test-name-pattern="^(table 1|row 3)" $S/h1.test.ts > /tmp/a) & (go --test-name-pattern="^row 2 [12]" $S/h1.test.ts > /tmp/b) & (go --test-name-pattern="^row 2 [34]" $S/h1.test.ts > /tmp/c) & (go $S/h2.test.ts > /tmp/d) & wait
cat /tmp/a /tmp/b /tmp/c /tmp/d
exit 0
