set +e
F=src/lean/saver/c2.test.ts
sed -n '1,/^test(/p' src/lean/saver/held.test.ts | sed '$d' | sed 's/stamp: -13 \* i/stamp: -(o.apart ?? 13) * i/; s/least?: number; far?/least?: number; apart?: number; far?/' > $F
cat >> $F <<'T'
test("row 1", async () => {
  for (const apart of [0, 13]) for (const free of [1, 7]) { const a = await chain({ apart, free, slots: 7_876 }), b = await chain({ apart, held: 0, free: 1 + free, slots: 7_876 }); console.log("ROW apart", apart, "beside", free, "tx", a.txs, "landing", b.txs, "asked", a.asked.join(",")); }
  for (const least of [20_000, 80_000]) for (const [n, per] of [[4, 100], [8, 150]]) { const r = await chain({ held: 0, free: 1, least, far: (s) => s % per < n }); console.log("ROW needs", least, "far", n, "of", per, "tx", r.txs, "oldest", r.oldest); }
});
T
node --import tsx/esm --test $F 2>&1 | grep -E "ROW|✔|✖|Error"
