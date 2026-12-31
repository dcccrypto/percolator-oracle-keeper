/** Which markets are ours, whatever a node shows of the launcher's records: on the record of the captured launch. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { LOOKS, Ours, SELDOM, type Named, type Stack } from "./ours.ts";
import { account, keyOfAccount } from "../rewrite/fixtures/fixture.js";

const LAUNCHER = new PublicKey(account("record").owner), k = () => Keypair.generate().publicKey, tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ours-")), "ours.json");
interface Made extends Named { dex: string; relay: string; data: Buffer; under: PublicKey; at: number }
/** two configs of our open exchange, one of a closed one, and one that is not ours */
function world() {
  const [a, b, c, foreign, dex, closed] = [k(), k(), k(), k(), k(), k()], none = k(), stack: Stack = { core: "core", launcher: LAUNCHER, controller: none, relay: none, relayRoot: "", pushSet: "", exchanges: new Map([[dex.toBase58(), new Set([a.toBase58(), b.toBase58()])], [closed.toBase58(), new Set([c.toBase58()])]]) };
  const made: Made[] = [], logs: string[] = [], launch = (under: PublicKey, at = 0, same?: Made) => {
    const data = Buffer.from(account("record").data), market = same ? new PublicKey(same.market) : k(), relay = k(); if (!same) data.writeBigUInt64LE(BigInt(1_000 + made.length), 104); for (const [was, is] of [["launcherCfg", under], ["market", market], ["relay", relay]] as const) { const i = data.indexOf(keyOfAccount(was).toBuffer()); assert.ok(i > 0); is.toBuffer().copy(data, i); } if (same) data.writeBigUInt64LE(same.marketId, 104);
    const m: Made = { market: market.toBase58(), marketId: data.readBigUInt64LE(104), relay: relay.toBase58(), dex: (under === c ? closed : dex).toBase58(), data, under, at }; made.push(m); return m;
  };
  /** what the node shows of the chain: its state at `then`, and of that what `lets` lets through */
  const node = { then: Infinity, refuses: false, lets: (_: number) => true, lists: 0 }, shown = () => made.filter((m, i) => m.at <= node.then && node.lets(i));
  const list = async (p: PublicKey, o: { filters: { dataSize: number }[] }) => { assert.ok(p.equals(LAUNCHER)); assert.deepEqual(o.filters, [{ dataSize: 272 }]); node.lists++; if (node.refuses) throw new Error("no"); return [{ account: { data: Buffer.alloc(272) } }, ...shown().map((m) => ({ account: { data: m.data } }))]; };
  return { a, b, c, foreign, dex: dex.toBase58(), closed: closed.toBase58(), stack, made, logs, launch, node, shown, open: (file = tmp()) => new Ours(stack, list, (l) => logs.push(l), file) };
}
const stranger = (): Named => ({ market: k().toBase58(), marketId: 1n });

test("a record under a config of ours proves a market, on the exchange of that config and with its relay; the same key and number on two exchanges are two markets", async () => {
  const w = world(), ours = w.open(), one = w.launch(w.a), other = w.launch(w.b), third = w.launch(w.c), twin = w.launch(w.a, 0, third), foreign = w.launch(w.foreign), x = stranger(); assert.equal(await ours.ask([one, foreign, x]), true);
  for (const m of [one, other, third, twin]) assert.equal(ours.get(m, m.dex)?.relay, m.relay); assert.equal([...ours.all()].length, 4); for (const d of [w.dex, w.closed]) for (const m of [foreign, x, { ...one, marketId: one.marketId + 1n }]) assert.equal(ours.get(m, d), undefined); assert.equal(ours.get(one, w.closed), undefined);
});
test("one read a look answers for all that have no record; a name is asked for in its first ten looks and then in every twentieth, and named once; a refused look does not count, and who is gone is forgotten", async () => {
  const w = world(), ours = w.open(), many = Array.from({ length: 500 }, stranger); w.node.refuses = true; for (let i = 0; i < 15; i++) await assert.rejects(ours.ask(many), /no/); assert.equal(w.node.lists, 15); w.node.refuses = false; w.node.lists = 0;
  for (let i = 0; i < 10; i++) assert.equal(await ours.ask(many), false); assert.equal(w.node.lists, LOOKS); for (let i = 0; i < 10 * SELDOM; i++) await ours.ask(many); assert.equal(w.node.lists, LOOKS + 10); assert.equal(w.logs.filter((l) => /without a record/.test(l)).length, 1); assert.match(w.logs.join(), /and 495 more/);
  const real = w.launch(w.a); assert.equal(await ours.ask([...many, real]), true, "a new one is asked for at once"); await ours.ask([]); w.node.lists = 0; for (let i = 0; i < 30; i++) await ours.ask([]); assert.equal(w.node.lists, 0); await ours.ask(many); assert.equal(w.node.lists, 1);
});
test("a proof is in the file when `ask` returns, and a start begins with it and with what was seen of it; a file of another stack or a broken one is not taken, nor a market of an exchange that is not in the manifests any more", async () => {
  const w = world(), file = tmp(), ours = w.open(file), one = w.launch(w.a), hidden = w.launch(w.c); w.node.lets = (i) => i === 0; await ours.ask([one, hidden]); w.node.refuses = true; let next = w.open(file); assert.equal(next.get(one, w.dex)?.relay, one.relay, "a part is as good as all"); assert.equal(next.get(hidden, w.closed), undefined);
  next.get(one, w.dex)!.feed = "f"; next.get(one, w.dex)!.pools.push({ id: "p", lp: "l" }); next.save(); next = w.open(file); assert.deepEqual([...next.all()], [{ market: one.market, marketId: `${one.marketId}`, dex: w.dex, relay: one.relay, pools: [{ id: "p", lp: "l" }], feed: "f" }]); const at = fs.statSync(file).ino; next.save(); assert.equal(fs.statSync(file).ino, at, "nothing new, nothing written");
  const good = JSON.parse(fs.readFileSync(file, "utf8")); for (const bad of ["", "{", "[]", JSON.stringify({ ...good, launcher: k().toBase58() }), JSON.stringify({ ...good, core: "another" }), JSON.stringify({ ...good, mine: 5 }), JSON.stringify({ ...good, mine: [{ ...good.mine[0], dex: k().toBase58() }] })]) { fs.writeFileSync(file, bad); assert.equal([...w.open(file).all()].length, 0, bad); }
});
test("a proof whose record says another relay now (the launch before was on a fork that was dropped) starts anew", async () => {
  const w = world(), ours = w.open(), ghost = w.launch(w.a); await ours.ask([ghost]); ours.get(ghost, w.dex)!.pools.push({ id: "p", lp: "l" }); w.made.pop(); const real = w.launch(w.a, 0, ghost); await ours.ask([real]); assert.deepEqual([...ours.all()], [{ market: real.market, marketId: `${real.marketId}`, dex: w.dex, relay: real.relay, pools: [] }]);
});
test("drawn: two hours of looks with starts, launches, the same key on both exchanges, dropped forks and strangers, while the node shows all, nothing, a part, an old state or refuses, in any order: what was proven stays proven, a stranger never is, and a launch is proven by the first answer to a question for it that shows its record", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    let s = seed; const rnd = () => { s = (s * 1_103_515_245 + 12_345) % 2_147_483_648; return s / 2_147_483_648; }, w = world(), file = tmp(), proven = new Set<Made>(), unshown = new Map<Made, number>(); let ours = w.open(file), until = 0, asked = 0, twins = 0, ghosts = 0, starts = 0, outages = 0; for (let i = 0; i < 3; i++) w.launch([w.a, w.b, w.c][i]!);
    for (let t = 0; t <= 7_200; t += 3) {
      if (t >= until) { until = t + 3 + rnd() * 900; const how = Math.floor(rnd() * 5), cut = rnd(); if (how) outages++; Object.assign(w.node, { refuses: how === 1, lets: how === 2 ? () => false : how === 3 ? (i: number) => (i * 0.37 + cut) % 1 < 0.6 : () => true, then: how === 4 ? t - rnd() * 600 : Infinity }); }
      if (rnd() < 0.01) w.launch([w.a, w.b, w.c, w.foreign][Math.floor(rnd() * 4)]!, t); if (rnd() < 0.004) { const m = w.made.find((x) => x.under === w.c && !w.made.some((y) => y !== x && y.market === x.market)); if (m) { w.launch(w.a, t, m); twins++; } }
      if (rnd() < 0.004) { const g = w.made.at(-1)!; if (!w.made.some((y) => y !== g && y.market === g.market)) { w.made.pop(); proven.delete(g); unshown.delete(g); ghosts++; } } if (rnd() < 0.01) { ours = w.open(file); unshown.clear(); starts++; }
      const real = w.made.filter((m) => m.under !== w.foreign), x = { market: `stranger ${Math.floor(t / 60)}`, marketId: 1n }, before = w.node.lists, without = [...w.made.filter((m) => !ours.get(m, m.dex)), x]; await ours.ask(without).catch(() => {}); asked += w.node.lists - before; assert.ok(w.node.lists - before <= 1, "one read a look");
      const now = new Set(w.shown()); for (const m of real) { if (ours.get(m, m.dex)?.relay === m.relay) { proven.add(m); unshown.delete(m); } else { assert.ok(!proven.has(m), `seed ${seed}, ${t} s: a proof is gone`); if (!w.node.refuses && now.has(m)) unshown.set(m, (unshown.get(m) ?? 0) + 1); assert.ok((unshown.get(m) ?? 0) < SELDOM, `seed ${seed}, ${t} s: shown for a minute and not proven`); } }
      assert.equal(ours.get(x, w.dex), undefined); for (const m of w.made) if (m.under === w.foreign) assert.equal(ours.get(m, w.dex), undefined);
    }
    assert.ok(starts && outages > 3 && asked > 100, `seed ${seed}: ${starts} starts, ${outages} outages, ${asked} reads`); if (seed === 40) assert.ok(twins && ghosts);
  }
});
test("a file that can not be written stops no proof: it is said once, every call tries again, and it is said again after the next time", async () => {
  const w = world(), file = tmp(), ours = w.open(file), one = w.launch(w.a), said = () => w.logs.filter((l) => l.includes("can not be written (EISDIR)")).length; fs.mkdirSync(`${file}.new`);
  assert.equal(await ours.ask([one]), true); assert.equal(ours.get(one, w.dex)?.relay, one.relay); ours.save(); ours.save(); assert.equal(said(), 1); assert.ok(!fs.existsSync(file));
  fs.rmdirSync(`${file}.new`); ours.save(); assert.deepEqual([...w.open(file).all()], [...ours.all()]);
  fs.mkdirSync(`${file}.new`); const two = w.launch(w.a); await ours.ask([two]); assert.equal(said(), 2); assert.equal([...w.open(file).all()].length, 1, "what was written stays");
});
