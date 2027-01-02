# mutants.py for the sources after council round 3: one thing wrong at a time; without an argument the names
import os
import sys

H, E, O = "src/lean/saver/helper.ts", "src/lean/saver/ended.ts", "src/lean/saver/outsider.ts"
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "mutants.py")).read()
i, j = src.index("M={"), src.index("\n}\n") + 3
scope = {"H": H, "E": E, "O": O}
exec(src[i:j], scope)
M = scope["M"]
M.pop("gain")  # the round books nothing for ended pools any more
M["stays"] = [(H, "([...by].some(([k, z]) => z.open[rung.step]! > 0 && this.proved.has(k)) || this.slot - rung.slot > VAIN_SLOTS)", "false")]
M["proof"] = [(H, "if (n && n >= z.open[i]!) {", "if (n) {")]
M["turns"] = [(H, "if (this.ahead < [...this.owed]", "if (true || this.ahead < [...this.owed]")]
# V3: the question whether somebody waits
M["waits"] = [(H, ".catch((e) => { this.alone = this.now + 10_000;", ".catch((e) => { throw e;")]
M["minute"] = [(H, "this.alone = this.now + 10_000;", "this.alone = this.now + 60_000;")]
M["fifty"] = [(H, "(this.next = (this.next + 50) % ended.length)", "0")]
# N6 and N7: what is owed in ended pools
M["stake"] = [(H, "stake: [all, worth, HALF].reduce(", "stake: [worth, HALF].reduce(")]
M["kept"] = [(H, ": worth < HALF ? worth : HALF,", ": worth,")]
M["alike"] = [(H, "if (alike > 0) l.splice(alike);", "")]
M["standing"] = [(O, "ended < LAST_OVER && feed && feed.age <= PUSH_LIFE ? bad", "ended < LAST_OVER ? bad")]
M["backoff"] = [(H, "(b && vain >= VAIN && slot < b.slot + Math.min(VAIN_SLOTS, 80 * 2 ** (vain - VAIN)))", "vain >= VAIN")]
M["forgive"] = [(H, "b.n = b.vain = 0; this.works = good;", "{} this.works = good;")]
M["forgive-all"] = [(H, "b.n > 1 && b.since > this.works && b.slot < good", "b.n > 1 && b.slot < good")]
M["stuck"] = [(H, "if (is && x.n > VAIN) continue;", "")]
M["looks"] = [(H, "return Math.min(super.most, this.looks);", "return super.most;")]
M["over"] = [(O, " && ended < LAST_OVER", "")]
M["nothing-owed"] = [(H, "if (m.totalPosPnl < CENT) this.unmoved.delete(k); else if (", "if (m.totalPosPnl >= CENT && ")]
M["small-book"] = [(H, "stake: [all, worth, HALF].reduce(", "stake: [all, worth].reduce(")]
M["small-seat"] = [(H, "(worth > HALF ? worth : HALF) : worth < HALF", "worth : worth < HALF")]
M["landed"] = [(H, "fresh = !b || (seen && y?.entryK !== b.from)", "fresh = !b || (seen && loss < b.loss)")]
M["newest"] = [(H, "const l = x.seats.flatMap(({ p: { key } }) => { const row = this.rows.get(key), p = row?.p,", "const l = x.seats.flatMap(({ p }) => { const key = p.key, row = this.rows.get(key),")]
M["unmoved"] = [(H, "Math.floor(still / 3)", "0")]
M["teaches"] = [(H, "if (was.n > 3) this.rung =", "if (0) this.rung =")]
M["by-pool"] = [(H, "z.open[rung.step]! > 0 && this.proved.has(k)", "z.open[rung.step]! > 0")]
M["named"] = [(O, "if (old.length) said[0] +=", "if (old.length && !said.length) said[0] +=")]
M["named-halt"] = [(O, "if (ended >= LAST_OVER && this.rule.on) old.push", "if (ended >= LAST_OVER && this.rule.on && feed) old.push")]
# who asks in an ended pool
M["asked"] = [(H, "for (let i = 0; i < 6 && this.closeNext(true); i++);", "")]
M["asked-first"] = [(H, "from = ask.length ? ask : l", "from = l")]
M["closes"] = [(H, "private closeNext(only = false): boolean {", "private closeNext(only = false): boolean { if (1) return false;")]
M["price"] = [*M["price"][:2], (H, "const up = feed!.price > m.markPrice,", "const up = (feed?.price ?? 0n) > m.markPrice,")]
M["asked-late"] = [(H, "return this.marks.get(key)?.state === 1;", "const w = this.marks.get(key); return w?.state === 1 && BigInt(this.slot) <= w.since + PUSH_LIFE;")]
M["asked-pool"] = [(H, "this.asks(y.key)) ? 1e9 : 0)", "this.asks(y.key)) ? 1e9 : 1e9)")]
M["op16-too"] = [(H, " || (this.closes(x) && (this.ends.get(p.key)?.n ?? 0) < 3)) continue; const at", ") continue; const at")]
M["in-turn"] = [(H, ".sort(([a], [b]) => (this.turn.get(a) ?? -1) - (this.turn.get(b) ?? -1))", "")]
M["short-credit"] = [(H, "* 2 / BOOK)", "/ 4 / BOOK)")]
M["unknown-low"] = [(H, ": this.rung?.step ?? VAIN - 2,", ": this.rung?.step ?? 0,")]
# payouts
M["one-config"] = [(H, "if (line.every(([k]) => dark.has(under(k)))) break; continue;", "break;")]

if len(sys.argv) < 2:
    print(" ".join(M))
    sys.exit()
for f, a, b in M[sys.argv[1]]:
    t = open(f).read()
    assert t.count(a) == 1, (f, t.count(a), a)
    open(f, "w").write(t.replace(a, b))
