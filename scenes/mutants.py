"""one change taken out of the head at a time: which rows notice"""
import sys
M={
 "switch":("src/lean/saver/reader.ts","const last = past !== undefined && this.ruled;","const last = past !== undefined;"),
 "day":("src/lean/saver/reader.ts","const LAST_CALL = 86_400n;","const LAST_CALL = 0n;"),
 "cent":("src/lean/saver/helper.ts","? LAST_FEES : DOLLAR","? DOLLAR : DOLLAR"),
 "two-fee":("src/lean/saver/work.ts","[closeTwo(keys, { ...account, long: seatOf(a.s), short: seatOf(c.s) })])","[closeTwo(keys, { ...account, long: seatOf(a.s), short: seatOf(c.s) })], last ? { sure: false } : {})"),
 "waits":("src/lean/saver/work.ts","waits(s.p, m, price) && !last, then","waits(s.p, m, price), then"),
 "after":("src/lean/saver/work.ts","after: true, ...(tried","...(tried"),
 "late":("src/lean/saver/work.ts","after: true, ...(tried","...(tried >= 40 ? { after: true } : {}), ...(tried"),
 "first":("src/lean/saver/work.ts","size !== 0n && !first)","size !== 0n)"),
 "turn":("src/lean/saver/saver.ts","const TURNS = 4","const TURNS = 1"),
 "reads":("src/lean/saver/saver.ts","r.slot < (well.get(r.p.key) ?? -Infinity) + LANDS ? EXTRA : 0","well.has(r.p.key) ? 1 : 0"),
 "gap":("src/lean/saver/helper.ts","at - q.last <= APART","at - q.last <= QUIET"),
 "half":("src/lean/saver/work.ts","far = behind(m, price) && !last","far = behind(m, price)"),
}
if len(sys.argv)<2: print(*M)
elif sys.argv[1]!="none":
    f,a,b=M[sys.argv[1]]; t=open(f).read(); assert t.count(a)==1,(f,a,t.count(a)); open(f,"w").write(t.replace(a,b)); print("taken out:",sys.argv[1],f)
