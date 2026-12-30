/** Which markets are ours, when the node shows the launcher's records late, in part or not at all: on the records and the config of the captured launch. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Ours, type Named, type Stack } from "./ours.ts";
import { account, keyOfAccount } from "../rewrite/fixtures/fixture.js";

const LAUNCHER = new PublicKey(account("record").owner), k = () => Keypair.generate().publicKey, LOOK = 3, tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ours-")), "records.json");
interface Made extends Named { dex: string; relay: string; data: Buffer; under: PublicKey; at: number }
/** two configs of our open exchange, one of a closed one, and one that is not ours */
function world() {
  const [a, b, c, foreign, dex, closed] = [k(), k(), k(), k(), k(), k()], none = k(), stack: Stack = { core: "", launcher: LAUNCHER, controller: none, relay: none, relayRoot: "", pushSet: "", exchanges: new Map([[dex.toBase58(), new Set([a.toBase58(), b.toBase58()])], [closed.toBase58(), new Set([c.toBase58()])]]) };
  const made: Made[] = [], launch = (under: PublicKey, at = 0) => {
    const data = Buffer.from(account("record").data), market = k(), relay = k(); for (const [was, is] of [["launcherCfg", under], ["market", market], ["relay", relay]] as const) { const i = data.indexOf(keyOfAccount(was).toBuffer()); assert.ok(i > 0); is.toBuffer().copy(data, i); }
    const m: Made = { market: market.toBase58(), marketId: data.readBigUInt64LE(104), relay: relay.toBase58(), dex: (under === c ? closed : dex).toBase58(), data, under, at }; made.push(m); return m;
  };
  /** what the node shows: the chain of `then`, and of that list what `lets` lets through */
  const node = { then: Infinity, refuses: false, lets: (_: Made, __: number) => true, config: LAUNCHER as PublicKey | null, lists: 0, reads: 0 }, no = () => { if (node.refuses) throw new Error("no"); };
  const count = (x: PublicKey) => made.filter((m) => m.under.equals(x) && m.at <= node.then).length;
  const read = { list: async (p: PublicKey, o: { filters: { dataSize: number }[] }) => { assert.ok(p.equals(LAUNCHER)); assert.deepEqual(o.filters, [{ dataSize: 272 }]); node.lists++; no(); return made.filter((m, i) => m.at <= node.then && node.lets(m, i)).map((m) => ({ account: { data: m.data } })); },
    accounts: async (keys: PublicKey[]) => { node.reads++; no(); return keys.map((x) => { const data = Buffer.from(account("launcherCfg").data); data.writeBigUInt64LE(BigInt(count(x)), 240); return node.config && { owner: node.config, data }; }); } };
  return { a, b, c, foreign, dex: dex.toBase58(), closed: closed.toBase58(), stack, made, launch, node, open: (file?: string) => new Ours(stack, read, file) };
}
const stranger = (): Named => ({ market: k().toBase58(), marketId: 1n });

test("each config of the launcher counts its own markets, also two of one exchange and that of a closed one: one that shows more does not stand for one that shows less, and all are asked", async () => {
  const w = world(), ours = w.open(), m1 = w.launch(w.a), m2 = w.launch(w.b), m3 = w.launch(w.c), x = w.launch(w.foreign); w.launch(w.foreign);
  w.node.lets = (m) => m !== m2; await assert.rejects(ours.know([m1]), /1 records of the launcher were not shown/); assert.equal(ours.ready, false); assert.equal(ours.relayOf(m1, w.dex), m1.relay, "what was shown is known");
  w.node.lets = () => true; await ours.know([m2]); assert.equal(ours.ready, true); assert.equal(ours.relayOf(m2, w.dex), m2.relay); assert.equal(ours.relayOf(m3, w.closed), m3.relay); assert.equal(ours.relayOf(m3, w.dex), undefined, "another exchange"); for (const d of [w.dex, w.closed]) assert.equal(ours.relayOf(x, d), undefined, "another config"); assert.deepEqual([m1, m3, x].map((m) => ours.launched(m)), [m1.relay, m3.relay, undefined]); assert.equal(ours.relayOf({ ...m1, marketId: m1.marketId + 1n }, w.dex), undefined, "another number");
});
test("a stranger costs one small read a look and never the list; a config that is not shown, or is of another program, says nothing", async () => {
  const w = world(), ours = w.open(), m = w.launch(w.a); await ours.know([m]); assert.deepEqual([w.node.lists, w.node.reads], [1, 1]); await ours.know([m]); assert.deepEqual([w.node.lists, w.node.reads], [1, 1], "nobody is without a record");
  for (let i = 0; i < 50; i++) await ours.know([m, stranger()]); assert.deepEqual([w.node.lists, w.node.reads], [1, 51]); for (const x of [null, k()]) { w.node.config = x; await assert.rejects(ours.know([stranger()]), /a config of the launcher was not shown/); }
});
test("a node that is behind one that was asked before says nothing of who has no record", async () => {
  const w = world(), ours = w.open(); w.launch(w.a); await ours.know([stranger()]); const late = w.launch(w.a, 100); w.node.lets = (m) => m !== late; await assert.rejects(ours.know([late]), /1 records/);
  w.node.then = 50; await assert.rejects(ours.know([late]), /1 records/, "it counts one, and two were counted already"); w.node.then = 100; w.node.lets = () => true; await ours.know([late]); assert.equal(ours.relayOf(late, w.dex), late.relay);
});
test("a start begins with what was seen before; only a whole list is written, and a file of another launcher, of other configs or a broken one is not taken", async () => {
  const w = world(), file = tmp(), m = w.launch(w.a), ours = w.open(file); w.launch(w.b); w.node.lets = (x) => x === m; await assert.rejects(ours.know([m]), /1 records/); assert.ok(!fs.existsSync(file)); w.node.lets = () => true; await ours.know([stranger()]);
  w.node.refuses = true; const next = w.open(file); assert.equal(next.ready, true); await next.know(w.made); for (const x of w.made) assert.equal(next.relayOf(x, w.dex), x.relay); await assert.rejects(next.know([stranger()]), /no/);
  const good = JSON.parse(fs.readFileSync(file, "utf8")); for (const bad of ["", "{", "[]", JSON.stringify({ ...good, launcher: k().toBase58() }), JSON.stringify({ ...good, counted: good.counted.slice(1) }), JSON.stringify({ ...good, records: 5 })]) { fs.writeFileSync(file, bad); const o = w.open(file); assert.equal(o.ready, false, bad); assert.equal(o.relayOf(m, w.dex), undefined, bad); }
});
test("drawn: two hours of looks with starts, launches and strangers in between, while the node shows all, nothing, a part, an old state or refuses, in any order: nobody is ever called a stranger who was launched by the time that the node shows, and what was known stays known", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    let s = seed; const rnd = () => { s = (s * 1_103_515_245 + 12_345) % 2_147_483_648; return s / 2_147_483_648; }, w = world(), file = tmp(), known = new Set<Made>(); let ours = w.open(file), until = 0, whole = false, said = 0, waited = 0; for (let i = 0; i < 3; i++) w.launch([w.a, w.b, w.c][i]!);
    for (let t = 0; t <= 7_200; t += LOOK) {
      if (t >= until) { until = t + 3 + rnd() * 900; const how = Math.floor(rnd() * 5), cut = rnd(), now = t; Object.assign(w.node, { refuses: how === 1, lets: how === 2 ? () => false : how === 3 ? (_: Made, i: number) => (i * 0.37 + cut) % 1 < 0.6 : () => true, then: how === 4 ? now - rnd() * 600 : Infinity }); }
      if (rnd() < 0.01) w.launch([w.a, w.b, w.c, w.foreign][Math.floor(rnd() * 4)]!, t); if (rnd() < 0.01) { ours = w.open(file); if (!whole) known.clear(); }
      const asked = w.made.filter((m) => m.at <= Math.min(t, w.node.then)), x = { market: `stranger ${t}`, marketId: 1n }; let ok = true; try { await ours.know([...asked, x]); } catch { ok = false; waited++; }
      if (ok) { said++; whole = true; for (const m of asked) if (m.under !== w.foreign) { assert.equal(ours.relayOf(m, m.dex), m.relay, `seed ${seed}, ${t} s: a market of ours is called a stranger`); known.add(m); } }
      for (const m of known) assert.equal(ours.relayOf(m, m.dex), m.relay, `seed ${seed}, ${t} s: forgotten`); assert.equal(ours.relayOf(x, w.dex), undefined);
    }
    assert.ok(said > 100 && waited > 100, `seed ${seed}: ${said} answers, ${waited} without`); Object.assign(w.node, { refuses: false, lets: () => true, then: Infinity }); await ours.know(w.made); for (const m of w.made) if (m.under !== w.foreign) assert.equal(ours.relayOf(m, m.dex), m.relay);
  }
});
