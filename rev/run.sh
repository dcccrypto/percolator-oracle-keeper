set -u
S=src/lean/saver; put() { cp rev/c*.test.ts $S/e2e/; }
go() { node --import tsx/esm --test --test-concurrency=4 "$@" 2>&1 | grep -E "^(# )?T[1-4] |not ok|^# (pass|fail|tests)|rror" | cut -c1-900 | sed "s/^/[$WHICH] /"; }
export WHICH=head; put; go $S/e2e/c2.test.ts $S/e2e/c3.test.ts
rm -rf $S; git checkout -q d80fac0d -- $S src/lean/rewrite; export WHICH=base; put; go $S/e2e/c3.test.ts
