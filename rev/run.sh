set -u
grep '"version"' node_modules/@solana/web3.js/package.json; cp rev/b.mjs ./rev-b.mjs; node rev-b.mjs
go() { cp rev/a.test.ts src/lean/price/zz.test.ts; node --import tsx/esm --test --test-reporter=spec src/lean/price/zz.test.ts 2>&1 | grep -E "D |✖|rror|^ℹ (pass|fail)" | cut -c1-300; }
export WHICH=head; go
git checkout -q 969ae3cf -- src/lean/price; export WHICH=base; go
