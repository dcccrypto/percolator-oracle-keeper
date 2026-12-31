set -u
S=src/lean/saver; cp rev/a.test.ts rev/b.test.ts rev/c.test.ts $S/e2e/
sha256sum src/lean/rewrite/e2e/programs/{risk_controller,percolator,feed_relay}.so | cut -c1-90
for f in a b c; do node --import tsx/esm --test --test-reporter=spec $S/e2e/$f.test.ts 2>&1 | grep -vE "^ℹ (suites|cancelled|skipped|todo|duration)" | cut -c1-420; done
