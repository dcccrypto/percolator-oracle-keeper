set +e
T() { echo "=== $1"; shift; timeout 1500 node --import tsx/esm --test --test-reporter=spec "$@" 2>&1 | grep -E "✔|✖|ℹ|Assertion|ROW|actual|expected|HANGS|alive" | cut -c1-300 | head -60; }
back() { git checkout -q HEAD -- src; }
sed -i 's/ && this.slot - (d.no ?? -Infinity) >= TURN//' src/lean/saver/saver.ts; git diff --stat -- src; T row1 src/lean/saver/tried-refused.test.ts; back
sed -i 's/rests = !far \&\& m.fundingCfg/rests = false \&\& m.fundingCfg/' src/lean/saver/work.ts; git diff --stat -- src; T row2 src/lean/saver/held.test.ts; T row3 --test-name-pattern="HELD|LATE_STAMP" src/lean/saver/e2e/cases.test.ts; back
git checkout -q d80fac0d -- src/lean/rewrite/main.ts; git diff --cached --stat -- src; T row4 src/lean/rewrite/service.test.ts; git checkout -q HEAD -- src
sed -i 's/return !!this.onward \&\& this.stuckMs > STUCK_MS;/return false;/' src/lean/saver/helper.ts; git diff --stat -- src; T row5 src/lean/saver/e2e/short-part.test.ts; back
F=src/cross-cluster/rpc-failover.test.ts
sed -i 's/^\(    assert.ok(lead <= allowed + 5, `lead \)/    console.log("ROW lead", lead, "allowed", allowed, "moved", (s.f.snapshot().floorSlot as number) - a0, "sim_s", (s.now() - start) \/ 1000);\n\1/' $F
T row6-now --test-name-pattern="devnet 4.2: a rogue" $F
sed -i 's/, sleep: async () => {} } });/ } });/' $F; git diff $F
T row6-before --test-name-pattern="devnet 4.2: a rogue" $F; back
